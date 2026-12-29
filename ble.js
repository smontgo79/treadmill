// Web Bluetooth driver for an FTMS treadmill. Works in Chrome (Android, desktop) and Bluefy (iPhone).
//
// Replies on the control point are not reliable through Bluefy: the console carries out a command but the
// confirmation never arrives. So when a reply is missing, we check the belt data the console streams
// (speed, incline, status messages) before calling it a failure.
import {
  UUID, OP, RESULT_TEXT, TreadmillError, encode, parseResponse, parseSpeedRange,
  parseInclineRange, parseTreadmillData, describeStatus,
} from "./ftms.js";

const full = (n) => `0000${n.toString(16).padStart(4, "0")}-0000-1000-8000-00805f9b34fb`;
const hex2 = (n) => `0x${n.toString(16).padStart(2, "0")}`;
const hexBytes = (dv) => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)).map((b) => b.toString(16).padStart(2, "0")).join(" ");
const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class WebBluetoothTreadmill {
  constructor({ resetOnConnect = true, cmdTimeoutMs = 5000, onStatus = null } = {}) {
    this.resetOnConnect = resetOnConnect;
    this.cmdTimeoutMs = cmdTimeoutMs;
    this.onStatus = onStatus; // (text) => void, treadmill's own status messages
    this.onTelemetry = null;
    this.onDisconnect = null;
    this.onNote = null; // (text) => void, shown to the user
    this.speedRange = { min: 1, max: 20 };
    this.inclineRange = { min: 0, max: 15 };
    this.device = null;
    this.server = null;
    this.cp = null;
    this.pending = new Map();
    this.chain = Promise.resolve();
    this.last = { t: 0 };           // latest belt data and when it arrived
    this.status = { op: null, t: 0 }; // latest status message from the console
    this.unconfirmed = new Set();
    this.log = [];
    this.t0 = now();
  }

  static supported() {
    return typeof navigator !== "undefined" && !!navigator.bluetooth;
  }

  get name() {
    return this.device?.name || "treadmill";
  }

  _log(dir, text) {
    if (this.log.length < 4000) this.log.push(`${((now() - this.t0) / 1000).toFixed(2)} ${dir} ${text}`);
  }

  logText() {
    return this.log.join("\n");
  }

  async connect() {
    // Must run from a tap: browsers only show the device picker after a user gesture.
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [full(UUID.service)] }] });
    this.device.addEventListener("gattserverdisconnected", () => this._disconnected());
    this.server = await this.device.gatt.connect();
    this._log("--", `connected to ${this.name}`);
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
    data.addEventListener("characteristicvaluechanged", (ev) => this._onData(ev.target.value));
    await data.startNotifications();

    try {
      const st = await svc.getCharacteristic(full(UUID.status));
      st.addEventListener("characteristicvaluechanged", (ev) => this._onStatus(ev.target.value));
      await st.startNotifications();
    } catch (_) { /* optional */ }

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
    this._log("--", "disconnected");
    for (const p of this.pending.values()) p.reject(new TreadmillError("treadmill disconnected"));
    this.pending.clear();
    if (this.onDisconnect) this.onDisconnect();
  }

  _onData(dv) {
    const d = parseTreadmillData(dv);
    this.last = { ...this.last, ...d, t: now() };
    this._log("data", `${hexBytes(dv)} => ${JSON.stringify(d)}`);
    if (this.onTelemetry) this.onTelemetry(d);
  }

  _onStatus(dv) {
    this.status = { op: new DataView(dv.buffer, dv.byteOffset, dv.byteLength).getUint8(0), t: now() };
    const text = describeStatus(dv);
    this._log("status", `${hexBytes(dv)} => ${text}`);
    if (this.onStatus) this.onStatus(text);
  }

  _onCp(dv) {
    this._log("reply", hexBytes(dv));
    let reply;
    try {
      reply = parseResponse(dv);
    } catch (_) {
      return;
    }
    this.pending.get(reply.op)?.resolve(reply.result);
  }

  _cmd(payload, verify = null) {
    const job = this.chain.then(() => this._send(payload, verify));
    this.chain = job.catch(() => {});
    return job;
  }

  // Send; if no reply arrives, ask `verify` whether the belt data shows the command took effect.
  async _send(payload, verify) {
    const sentAt = now();
    try {
      await this._cmdNow(payload);
    } catch (e) {
      if (!verify || !String(e.message).startsWith("no reply")) throw e;
      if (!(await verify(sentAt))) throw e;
      const op = payload[0];
      this._log("--", `no reply to ${hex2(op)}, but belt data confirms it worked`);
      if (!this.unconfirmed.has(op)) {
        this.unconfirmed.add(op);
        if (this.onNote) this.onNote(`Console did not reply to opcode ${hex2(op)}, but its data shows the command worked. Continuing.`);
      }
    }
  }

  async _waitFor(pred, ms) {
    const end = now() + ms;
    while (now() < end) {
      if (pred()) return true;
      await sleep(100);
    }
    return pred();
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
      this._log("write", Array.from(payload).map((b) => b.toString(16).padStart(2, "0")).join(" "));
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
      await this._cmd(encode.start(), (t) => this._waitFor(() => this.last.t > t && (this.last.speed_kmh || 0) > 0, 8000));
    } catch (e) {
      if (!String(e.message).includes("operation failed")) throw e;
      await this.reset(); // stale state from a previous session: reset and retry once
      await this._cmd(encode.start());
    }
  }

  // Belt stopped: fresh data shows speed near 0, or the console announced a stop.
  _stopped(t) {
    return () => (this.last.t > t && (this.last.speed_kmh ?? 99) < 0.1) || (this.status.t > t && [0x02, 0x03].includes(this.status.op));
  }

  stop() { return this._cmd(encode.stop(), (t) => this._waitFor(this._stopped(t), 8000)); }
  pause() { return this._cmd(encode.pause(), (t) => this._waitFor(this._stopped(t), 8000)); }

  async _retry(payload, verify) {
    try {
      await this._cmd(payload, verify);
    } catch (e) {
      if (!String(e.message).startsWith("no reply")) throw e;
      await this._cmd(payload, verify); // one more try; setting a target twice is harmless
    }
  }

  setSpeed(kmh) {
    return this._retry(encode.setSpeed(kmh), (t) => this._waitFor(
      () => (this.status.t > t && this.status.op === 0x05) || (this.last.t > t && Math.abs((this.last.speed_kmh ?? -99) - kmh) < 0.15), 4000));
  }

  setIncline(pct) {
    return this._retry(encode.setIncline(pct), (t) => this._waitFor(
      () => (this.status.t > t && this.status.op === 0x06) || (this.last.t > t && Math.abs((this.last.incline_pct ?? -99) - pct) < 0.15), 8000));
  }
}
