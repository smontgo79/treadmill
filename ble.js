// Web Bluetooth driver for an FTMS treadmill. Works in Chrome (Android, desktop) and Bluefy (iPhone).
import {
  UUID, OP, RESULT_TEXT, TreadmillError, encode, parseResponse, parseSpeedRange,
  parseInclineRange, parseTreadmillData, describeStatus,
} from "./ftms.js";

const full = (n) => `0000${n.toString(16).padStart(4, "0")}-0000-1000-8000-00805f9b34fb`;
const hex2 = (n) => `0x${n.toString(16).padStart(2, "0")}`;

export class WebBluetoothTreadmill {
  constructor({ resetOnConnect = true, cmdTimeoutMs = 5000, onStatus = null } = {}) {
    this.resetOnConnect = resetOnConnect;
    this.cmdTimeoutMs = cmdTimeoutMs;
    this.onStatus = onStatus; // (text) => void, treadmill's own status messages
    this.onTelemetry = null;
    this.onDisconnect = null;
    this.speedRange = { min: 1, max: 20 };
    this.inclineRange = { min: 0, max: 15 };
    this.device = null;
    this.server = null;
    this.cp = null;
    this.pending = new Map();
    this.chain = Promise.resolve();
  }

  static supported() {
    return typeof navigator !== "undefined" && !!navigator.bluetooth;
  }

  get name() {
    return this.device?.name || "treadmill";
  }

  async connect() {
    // Must run from a tap: browsers only show the device picker after a user gesture.
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [full(UUID.service)] }] });
    this.device.addEventListener("gattserverdisconnected", () => this._disconnected());
    this.server = await this.device.gatt.connect();
    try {
      await this._setup();
    } catch (e) {
      await this.disconnect();
      throw e;
    }
  }

  async _setup() {
    const svc = await this.server.getPrimaryService(full(UUID.service));
    this.cp = await svc.getCharacteristic(full(UUID.controlPoint));
    this.cp.addEventListener("characteristicvaluechanged", (ev) => this._onCp(ev.target.value));
    await this.cp.startNotifications();

    const data = await svc.getCharacteristic(full(UUID.treadmillData));
    data.addEventListener("characteristicvaluechanged", (ev) => {
      if (this.onTelemetry) this.onTelemetry(parseTreadmillData(ev.target.value));
    });
    await data.startNotifications();

    if (this.onStatus) {
      try {
        const st = await svc.getCharacteristic(full(UUID.status));
        st.addEventListener("characteristicvaluechanged", (ev) => this.onStatus(describeStatus(ev.target.value)));
        await st.startNotifications();
      } catch (_) { /* optional */ }
    }
    try {
      this.speedRange = parseSpeedRange(await (await svc.getCharacteristic(full(UUID.speedRange))).readValue());
    } catch (_) { /* keep defaults */ }
    try {
      this.inclineRange = parseInclineRange(await (await svc.getCharacteristic(full(UUID.inclineRange))).readValue());
    } catch (_) { /* keep defaults */ }

    await this._cmd(encode.requestControl());
    if (this.resetOnConnect) await this.reset();
  }

  async disconnect() {
    try {
      if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    } catch (_) { /* already gone */ }
  }

  _disconnected() {
    for (const p of this.pending.values()) p.reject(new TreadmillError("treadmill disconnected"));
    this.pending.clear();
    if (this.onDisconnect) this.onDisconnect();
  }

  _onCp(dv) {
    let reply;
    try {
      reply = parseResponse(dv);
    } catch (_) {
      return;
    }
    this.pending.get(reply.op)?.resolve(reply.result);
  }

  _cmd(payload) {
    const job = this.chain.then(() => this._cmdNow(payload));
    this.chain = job.catch(() => {});
    return job;
  }

  async _cmdNow(payload) {
    if (!this.server?.connected) throw new TreadmillError("not connected");
    const op = payload[0];
    let entry;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(op);
        reject(new TreadmillError(
          `no reply to opcode ${hex2(op)} within ${this.cmdTimeoutMs / 1000}s (console busy, frozen, or not ready)`));
      }, this.cmdTimeoutMs);
      entry = {
        resolve: (r) => { clearTimeout(timer); this.pending.delete(op); resolve(r); },
        reject: (e) => { clearTimeout(timer); this.pending.delete(op); reject(e); },
      };
      this.pending.set(op, entry);
    });
    reply.catch(() => {}); // avoid an unhandled rejection if the write fails first
    try {
      const write = this.cp.writeValueWithResponse ? "writeValueWithResponse" : "writeValue";
      await this.cp[write](payload);
    } catch (e) {
      entry.reject(new TreadmillError(`write failed: ${e.message || e}`));
      throw new TreadmillError(`write failed: ${e.message || e}`);
    }
    const result = await reply;
    if (result !== 0x01) {
      throw new TreadmillError(`opcode ${hex2(op)} rejected: ${RESULT_TEXT[result] ?? hex2(result)}`);
    }
  }

  async reset() {
    await this._cmd(encode.reset());
    await this._cmd(encode.requestControl()); // reset drops control, so ask again
  }

  async start() {
    try {
      await this._cmd(encode.start());
    } catch (e) {
      if (!String(e.message).includes("operation failed")) throw e;
      await this.reset(); // stale state from a previous session: reset and retry once
      await this._cmd(encode.start());
    }
  }

  stop() { return this._cmd(encode.stop()); }
  pause() { return this._cmd(encode.pause()); }
  setSpeed(kmh) { return this._cmd(encode.setSpeed(kmh)); }
  setIncline(pct) { return this._cmd(encode.setIncline(pct)); }
}
