// Bluetooth FTMS protocol: encoding and parsing. Pure functions, ported from bridge/ftms.py.

export const UUID = {
  service: 0x1826,
  feature: 0x2acc,
  treadmillData: 0x2acd,
  speedRange: 0x2ad4,
  inclineRange: 0x2ad5,
  trainingStatus: 0x2ad3,
  controlPoint: 0x2ad9,
  status: 0x2ada,
};

export const OP = { requestControl: 0x00, reset: 0x01, setSpeed: 0x02, setIncline: 0x03, start: 0x07, stop: 0x08, response: 0x80 };

export const RESULT_TEXT = {
  0x01: "success",
  0x02: "op code not supported",
  0x03: "invalid parameter",
  0x04: "operation failed",
  0x05: "control not permitted",
};

export class TreadmillError extends Error {}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const encode = {
  requestControl: () => Uint8Array.of(OP.requestControl),
  reset: () => Uint8Array.of(OP.reset),
  start: () => Uint8Array.of(OP.start),
  stop: () => Uint8Array.of(OP.stop, 0x01),
  pause: () => Uint8Array.of(OP.stop, 0x02),
  // target speed: uint16, 0.01 km/h
  setSpeed(kmh) {
    const v = clamp(Math.round(kmh * 100), 0, 65535);
    return Uint8Array.of(OP.setSpeed, v & 0xff, v >> 8);
  },
  // target inclination: sint16, 0.1 %
  setIncline(pct) {
    const v = clamp(Math.round(pct * 10), -32768, 32767);
    const b = new Uint8Array(3);
    b[0] = OP.setIncline;
    new DataView(b.buffer).setInt16(1, v, true);
    return b;
  },
};

const view = (d) => (d instanceof DataView ? d : new DataView(d.buffer, d.byteOffset, d.byteLength));

export function parseResponse(data) {
  const v = view(data);
  if (v.byteLength < 3 || v.getUint8(0) !== OP.response) {
    throw new TreadmillError("unexpected control point reply");
  }
  return { op: v.getUint8(1), result: v.getUint8(2) };
}

export function parseSpeedRange(data) {
  const v = view(data);
  return { min: v.getUint16(0, true) / 100, max: v.getUint16(2, true) / 100, step: v.getUint16(4, true) / 100 };
}

export function parseInclineRange(data) {
  const v = view(data);
  return { min: v.getInt16(0, true) / 10, max: v.getInt16(2, true) / 10, step: v.getUint16(4, true) / 10 };
}

// Treadmill Data notification. Returns only the fields we use; stops cleanly on a short packet.
export function parseTreadmillData(data) {
  const v = view(data);
  const out = {};
  if (v.byteLength < 2) return out;
  const flags = v.getUint16(0, true);
  let i = 2;
  const have = (n) => i + n <= v.byteLength;
  if (!(flags & 0x0001)) {
    if (!have(2)) return out;
    out.speed_kmh = v.getUint16(i, true) / 100;
    i += 2;
  }
  if (flags & 0x0002) i += 2; // average speed
  if (flags & 0x0004) {
    if (!have(3)) return out;
    out.distance_m = v.getUint8(i) | (v.getUint8(i + 1) << 8) | (v.getUint8(i + 2) << 16);
    i += 3;
  }
  if (flags & 0x0008) {
    if (!have(4)) return out;
    const incl = v.getInt16(i, true);
    if (incl !== 0x7fff) out.incline_pct = incl / 10;
    i += 4;
  }
  if (flags & 0x0010) i += 4; // elevation gain
  if (flags & 0x0020) i += 1; // instantaneous pace
  if (flags & 0x0040) i += 1; // average pace
  if (flags & 0x0080) i += 5; // energy
  if (flags & 0x0100) {
    if (!have(1)) return out;
    const hr = v.getUint8(i);
    if (hr) out.heart_rate = hr;
    i += 1;
  }
  if (flags & 0x0200) i += 1; // metabolic equivalent
  if (flags & 0x0400) {
    if (!have(2)) return out;
    out.elapsed_s = v.getUint16(i, true);
  }
  return out;
}

const STATUS_TEXT = {
  0x01: "reset",
  0x02: "stopped or paused by user",
  0x03: "stopped by safety key",
  0x04: "started or resumed by user",
  0x05: "target speed changed",
  0x06: "target incline changed",
  0xff: "control permission lost",
};

export function describeStatus(data) {
  const v = view(data);
  if (!v.byteLength) return "empty";
  const op = v.getUint8(0);
  let text = STATUS_TEXT[op] ?? `status 0x${op.toString(16)}`;
  if (op === 0x02 && v.byteLength > 1) text += { 1: " (stop)", 2: " (pause)" }[v.getUint8(1)] ?? "";
  if (op === 0x05 && v.byteLength >= 3) text += ` to ${(v.getUint16(1, true) / 100).toFixed(2)} km/h`;
  if (op === 0x06 && v.byteLength >= 3) text += ` to ${(v.getInt16(1, true) / 10).toFixed(1)} %`;
  return text;
}
