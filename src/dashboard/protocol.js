// PestoLink Dash protocol: turns messages into bytes and bytes back into messages.
//
// This file must match PROTOCOL.md in the PestoLink-Receive repo exactly. Section
// numbers like "§5.2" in the comments point at that file.
//
// Nothing here touches Bluetooth or the page. It only converts between plain JavaScript
// objects and Uint8Array byte arrays, which is why it can be unit-tested in Node.
//
// Quick vocabulary:
//   - "Dash Out" = messages the robot sends to the website.
//   - "Dash In"  = messages the website sends to the robot.
//   - Every message starts with [type][seq]: what kind of message it is, and a counter.
//   - Numbers are little-endian (low byte first). DataView does this when we pass `true`.

export const PROTOCOL_VERSION = 1;

// Bluetooth ids (§1). The service is PestoLink's existing one.
export const UUID = Object.freeze({
  SERVICE: '27df26c5-83f4-4964-bae0-d7b7cb0a1f54',
  DASH_OUT: '0e020055-381a-4427-804b-1922fd8f3811',
  DASH_IN: '0acd8020-a612-4f70-85dd-52ad30abb75a',
});

// Message types, robot -> website (§5).
export const MsgOut = Object.freeze({
  HELLO: 0x01,
  SCHEMA_ENTRY: 0x02,
  SCHEMA_END: 0x03,
  DATA: 0x04,
  ACK: 0x05,
  STATUS: 0x06,
});

// Message types, website -> robot (§6).
export const MsgIn = Object.freeze({
  REQUEST_SCHEMA: 0x81,
  SET: 0x82,
  PRESS: 0x83,
  CONTROL: 0x84,
  SAVE: 0x85,
  CLEAR_SAVED: 0x86,
  REQUEST_VALUES: 0x87,
});

// What kind of widget an entry is (§5.2.1).
export const Kind = Object.freeze({
  READOUT: 0,
  GRAPH: 1,
  INDICATOR: 2,
  TUNE_NUMBER: 3,
  CHOICE: 4,
  TOGGLE: 5,
  BUTTON: 6,
});

// How the 4 value bytes are read (§2).
export const ValueType = Object.freeze({ F32: 0, I32: 1, BOOL: 2 });

// Entry flag bits (§5.2.2).
export const Flag = Object.freeze({ DISABLED_ONLY: 0x01, HAS_VAR_NAME: 0x02 });

// HELLO flag bits (§5.1).
export const HelloFlag = Object.freeze({ SAVE_SUPPORTED: 0x01 });

// ACK status codes (§5.5.1).
export const Status = Object.freeze({
  OK: 0,
  CLAMPED: 1,
  REJECTED_ENABLED: 2,
  REJECTED_INVALID: 3,
  FAILED: 4,
});

// STATUS "values source" (§5.6).
export const ValuesSource = Object.freeze({ CODE: 0, SAVED: 1 });

// Entry id meaning "the whole robot" (SAVE / CLEAR_SAVED ACKs).
export const ROBOT_ENTRY_ID = 0xff;

// Size limits (§2, §5.2, §6).
export const Limits = Object.freeze({
  NAME: 24,
  UNITS: 8,
  GROUP: 16,
  GRAPH: 24,
  VAR_NAME: 40,
  OPTION: 16,
  MAX_OPTIONS: 8,
  MIN_PAYLOAD: 20,     // smallest possible notification payload (MTU 23 - 3)
  DASH_IN_MAX: 20,     // every website -> robot message fits in this
  SCHEMA_PART_HEADER: 6,
  DATA_HEADER: 7,
  DATA_ITEM: 5,
});

// Thrown when bytes don't form a valid message (too short, unknown type, ...).
export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProtocolError';
  }
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

// ---------------------------------------------------------------------------
// Small building blocks: a byte writer and a byte reader.
// ---------------------------------------------------------------------------

// Collects bytes for one message. Grows as needed; finish() returns a Uint8Array.
class Writer {
  constructor() {
    this.bytes = [];
  }
  u8(v) {
    checkInt(v, 0, 0xff, 'u8');
    this.bytes.push(v);
    return this;
  }
  u16(v) {
    checkInt(v, 0, 0xffff, 'u16');
    this.bytes.push(v & 0xff, v >>> 8);
    return this;
  }
  u32(v) {
    checkInt(v, 0, 0xffffffff, 'u32');
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24);
    return this;
  }
  raw(arr) {
    for (const b of arr) this.bytes.push(b);
    return this;
  }
  value(valueType, v) {
    return this.raw(encodeValue(valueType, v));
  }
  str(s, maxLen, what) {
    const b = utf8Encoder.encode(s ?? '');
    if (b.length > maxLen) {
      throw new RangeError(`${what} "${s}" is ${b.length} bytes; the limit is ${maxLen}`);
    }
    this.u8(b.length);
    return this.raw(b);
  }
  finish() {
    return Uint8Array.from(this.bytes);
  }
}

// Reads a message front to back. Every read checks there are enough bytes left.
class Reader {
  constructor(bytes, what) {
    this.bytes = toBytes(bytes);
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    this.pos = 0;
    this.what = what;
  }
  need(n) {
    if (this.pos + n > this.bytes.length) {
      throw new ProtocolError(`${this.what}: message too short (needed ${this.pos + n} bytes, got ${this.bytes.length})`);
    }
  }
  u8() {
    this.need(1);
    return this.bytes[this.pos++];
  }
  u16() {
    this.need(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  raw(n) {
    this.need(n);
    const out = this.bytes.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  value(valueType) {
    return decodeValue(valueType, this.raw(4));
  }
  str() {
    const len = this.u8();
    try {
      return utf8Decoder.decode(this.raw(len));
    } catch (e) {
      if (e instanceof ProtocolError) throw e;
      throw new ProtocolError(`${this.what}: string is not valid UTF-8`);
    }
  }
  // Call at the end: leftover bytes mean the message wasn't what we thought.
  end() {
    if (this.pos !== this.bytes.length) {
      throw new ProtocolError(`${this.what}: ${this.bytes.length - this.pos} unexpected extra byte(s)`);
    }
  }
}

function checkInt(v, min, max, what) {
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new RangeError(`${what} must be an integer from ${min} to ${max}, got ${v}`);
  }
}

// Accepts Uint8Array, DataView (what Web Bluetooth gives us) or ArrayBuffer.
export function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof DataView) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError('expected Uint8Array, DataView or ArrayBuffer');
}

// ---------------------------------------------------------------------------
// Values: always 4 bytes, read according to the entry's value type (§2).
// ---------------------------------------------------------------------------

export function encodeValue(valueType, v) {
  const out = new Uint8Array(4);
  const view = new DataView(out.buffer);
  switch (valueType) {
    case ValueType.F32:
      if (typeof v !== 'number') throw new RangeError(`F32 value must be a number, got ${v}`);
      view.setFloat32(0, v, true);
      break;
    case ValueType.I32:
      checkInt(v, -0x80000000, 0x7fffffff, 'I32 value');
      view.setInt32(0, v, true);
      break;
    case ValueType.BOOL:
      if (typeof v !== 'boolean') throw new RangeError(`BOOL value must be true/false, got ${v}`);
      out[0] = v ? 1 : 0;
      break;
    default:
      throw new RangeError(`unknown value type ${valueType}`);
  }
  return out;
}

export function decodeValue(valueType, bytes) {
  const b = toBytes(bytes);
  if (b.length !== 4) throw new ProtocolError(`a value must be 4 bytes, got ${b.length}`);
  const view = new DataView(b.buffer, b.byteOffset, 4);
  switch (valueType) {
    case ValueType.F32:
      return view.getFloat32(0, true);
    case ValueType.I32:
      return view.getInt32(0, true);
    case ValueType.BOOL:
      return b[0] !== 0;
    default:
      throw new ProtocolError(`unknown value type ${valueType}`);
  }
}

// FNV-1a 32-bit hash, used for the schema hash (§5.1). Simple and identical in C++.
export function fnv1a32(bytes, hash = 0x811c9dc5) {
  for (const b of toBytes(bytes)) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

// ---------------------------------------------------------------------------
// Schema entries (§5.2). An entry is described by a "body"; long bodies are
// split into parts so each part fits in one notification.
// ---------------------------------------------------------------------------

const VALUE_KINDS = new Set([Kind.READOUT, Kind.GRAPH, Kind.INDICATOR, Kind.TUNE_NUMBER, Kind.CHOICE, Kind.TOGGLE]);

// entry = { kind, valueType, flags, rateHz, min, max, step, default, name, units,
//           group, graph, varName, options: [] }
// Missing optional fields default to 0 / '' / []. Returns the body bytes.
export function encodeSchemaBody(entry) {
  const vt = entry.valueType ?? ValueType.F32;
  const options = entry.options ?? [];
  if (options.length > Limits.MAX_OPTIONS) {
    throw new RangeError(`at most ${Limits.MAX_OPTIONS} options, got ${options.length}`);
  }
  const labelled = entry.kind === Kind.READOUT && entry.valueType === ValueType.I32;
  if (options.length > 0 && entry.kind !== Kind.CHOICE && !labelled) {
    throw new RangeError('only CHOICE entries and whole-number READOUTs (labels) can have options');
  }
  // Unused numbers are 0 in the entry's type (false for BOOL).
  const zero = vt === ValueType.BOOL ? false : 0;
  const w = new Writer()
    .u8(entry.kind)
    .u8(vt)
    .u8(entry.flags ?? 0)
    .u16(Math.round((entry.rateHz ?? 0) * 10)) // stored as Hz x 10 so 0.5 Hz fits
    .value(vt, entry.min ?? zero)
    .value(vt, entry.max ?? zero)
    .value(vt, entry.step ?? zero)
    .value(vt, entry.default ?? zero)
    .str(entry.name, Limits.NAME, 'name')
    .str(entry.units, Limits.UNITS, 'units')
    .str(entry.group, Limits.GROUP, 'group')
    .str(entry.graph, Limits.GRAPH, 'graph name')
    .str(entry.varName, Limits.VAR_NAME, 'var name')
    .u8(options.length);
  for (const o of options) w.str(o, Limits.OPTION, 'option');
  return w.finish();
}

export function decodeSchemaBody(body) {
  const r = new Reader(body, 'SCHEMA_ENTRY body');
  const kind = r.u8();
  const valueType = r.u8();
  if (kind > Kind.BUTTON) throw new ProtocolError(`unknown kind ${kind}`);
  if (valueType > ValueType.BOOL) throw new ProtocolError(`unknown value type ${valueType}`);
  const entry = {
    kind,
    valueType,
    flags: r.u8(),
    rateHz: r.u16() / 10,
    min: r.value(valueType),
    max: r.value(valueType),
    step: r.value(valueType),
    default: r.value(valueType),
    name: r.str(),
    units: r.str(),
    group: r.str(),
    graph: r.str(),
    varName: r.str(),
    options: [],
  };
  const count = r.u8();
  for (let i = 0; i < count; i++) entry.options.push(r.str());
  r.end();
  return entry;
}

// Splits one entry's body into SCHEMA_ENTRY messages that each fit `maxPayload`
// bytes. `nextSeq()` supplies the seq for each message. Used by the fake robot
// (the real robot does the same thing in C++).
export function encodeSchemaEntryParts(entryId, body, maxPayload, nextSeq) {
  const perPart = maxPayload - Limits.SCHEMA_PART_HEADER;
  if (perPart < 1) throw new RangeError(`payload ${maxPayload} is too small for a schema part`);
  const count = Math.max(1, Math.ceil(body.length / perPart));
  if (count > 255) throw new RangeError(`entry needs ${count} parts; the limit is 255`);
  const parts = [];
  for (let i = 0; i < count; i++) {
    const chunk = body.subarray(i * perPart, (i + 1) * perPart);
    parts.push(
      new Writer().u8(MsgOut.SCHEMA_ENTRY).u8(nextSeq()).u8(entryId).u8(i).u8(count).u8(chunk.length).raw(chunk).finish(),
    );
  }
  return parts;
}

// Hash over all entry bodies in id order (§5.1). `bodies` is an array indexed by id.
export function schemaHash(bodies) {
  let h = 0x811c9dc5;
  for (const b of bodies) h = fnv1a32(b, h);
  return h;
}

// Packs values into as few DATA messages as fit in `maxPayload` (§5.4).
// items = [{ id, valueType, value }]
export function encodeDataMessages(robotTimeMs, items, maxPayload, nextSeq) {
  const perMsg = Math.floor((maxPayload - Limits.DATA_HEADER) / Limits.DATA_ITEM);
  if (perMsg < 1) throw new RangeError(`payload ${maxPayload} is too small for a DATA message`);
  const msgs = [];
  for (let i = 0; i < items.length; i += perMsg) {
    const batch = items.slice(i, i + perMsg);
    msgs.push(encodeOut({ type: MsgOut.DATA, seq: nextSeq(), robotTimeMs, items: batch }));
  }
  return msgs;
}

// ---------------------------------------------------------------------------
// Dash Out: robot -> website (§5).
// ---------------------------------------------------------------------------

// Builds one Dash Out message from an object. The website never sends these; the
// fake robot and the tests do. Shapes match what decodeOut returns.
export function encodeOut(msg) {
  const w = new Writer().u8(msg.type).u8(msg.seq);
  switch (msg.type) {
    case MsgOut.HELLO:
      return w.u8(msg.version).u8(msg.entryCount).u32(msg.schemaHash).u16(msg.maxPayload).u8(msg.flags ?? 0).finish();
    case MsgOut.SCHEMA_ENTRY: {
      const body = toBytes(msg.body);
      return w.u8(msg.entryId).u8(msg.partIndex).u8(msg.partCount).u8(body.length).raw(body).finish();
    }
    case MsgOut.SCHEMA_END:
      return w.u32(msg.schemaHash).finish();
    case MsgOut.DATA:
      w.u32(msg.robotTimeMs).u8(msg.items.length);
      for (const it of msg.items) w.u8(it.id).value(it.valueType, it.value);
      return w.finish();
    case MsgOut.ACK:
      return w
        .u8(msg.requestId)
        .u8(msg.entryId)
        .u8(msg.status)
        .value(msg.valueType ?? ValueType.I32, msg.value ?? 0)
        .finish();
    case MsgOut.STATUS:
      return w
        .u8(msg.enabled ? 1 : 0)
        .u8(msg.valuesSource)
        .u32(msg.savedTime)
        .u8(msg.lastHeartbeat)
        .u16(msg.dropped)
        .u16(msg.updateRate)
        .finish();
    default:
      throw new RangeError(`not a Dash Out message type: ${msg.type}`);
  }
}

// Reads one Dash Out notification. DATA values and the ACK value need to know each
// entry's value type: pass `valueTypeOf(entryId)` (from the schema). Without it,
// those values come back as raw 4-byte arrays in `raw` and `value` is undefined.
export function decodeOut(data, valueTypeOf) {
  const r = new Reader(data, 'Dash Out');
  const type = r.u8();
  const seq = r.u8();
  let msg;
  switch (type) {
    case MsgOut.HELLO:
      msg = { version: r.u8(), entryCount: r.u8(), schemaHash: r.u32(), maxPayload: r.u16(), flags: r.u8() };
      break;
    case MsgOut.SCHEMA_ENTRY: {
      const entryId = r.u8();
      const partIndex = r.u8();
      const partCount = r.u8();
      const len = r.u8();
      if (partCount === 0 || partIndex >= partCount) {
        throw new ProtocolError(`SCHEMA_ENTRY: bad part ${partIndex} of ${partCount}`);
      }
      msg = { entryId, partIndex, partCount, body: r.raw(len) };
      break;
    }
    case MsgOut.SCHEMA_END:
      msg = { schemaHash: r.u32() };
      break;
    case MsgOut.DATA: {
      const robotTimeMs = r.u32();
      const count = r.u8();
      const items = [];
      for (let i = 0; i < count; i++) {
        const id = r.u8();
        const raw = r.raw(4);
        const vt = valueTypeOf?.(id);
        items.push({ id, raw, value: vt === undefined ? undefined : decodeValue(vt, raw) });
      }
      msg = { robotTimeMs, items };
      break;
    }
    case MsgOut.ACK: {
      const requestId = r.u8();
      const entryId = r.u8();
      const status = r.u8();
      const raw = r.raw(4);
      const vt = entryId === ROBOT_ENTRY_ID ? undefined : valueTypeOf?.(entryId);
      msg = { requestId, entryId, status, raw, value: vt === undefined ? undefined : decodeValue(vt, raw) };
      break;
    }
    case MsgOut.STATUS:
      msg = {
        enabled: r.u8() !== 0,
        valuesSource: r.u8(),
        savedTime: r.u32(),
        lastHeartbeat: r.u8(),
        dropped: r.u16(),
        updateRate: r.u16(),
      };
      break;
    default:
      throw new ProtocolError(`unknown Dash Out message type 0x${type.toString(16)}`);
  }
  r.end();
  return { type, seq, ...msg };
}

// ---------------------------------------------------------------------------
// Dash In: website -> robot (§6). Each is at most 20 bytes.
// ---------------------------------------------------------------------------

// Builds one Dash In message. SET needs `valueType` to know how to write `value`.
export function encodeIn(msg) {
  const w = new Writer().u8(msg.type).u8(msg.seq);
  switch (msg.type) {
    case MsgIn.REQUEST_SCHEMA:
      w.u8(msg.version ?? PROTOCOL_VERSION);
      break;
    case MsgIn.SET:
      w.u8(msg.requestId).u8(msg.entryId).value(msg.valueType, msg.value);
      break;
    case MsgIn.PRESS:
      w.u8(msg.requestId).u8(msg.entryId);
      break;
    case MsgIn.CONTROL:
      w.u8(msg.enable ? 1 : 0).u8(msg.counter);
      break;
    case MsgIn.SAVE:
      w.u8(msg.requestId).u32(msg.unixTime);
      break;
    case MsgIn.CLEAR_SAVED:
      w.u8(msg.requestId);
      break;
    case MsgIn.REQUEST_VALUES:
      break;
    default:
      throw new RangeError(`not a Dash In message type: ${msg.type}`);
  }
  return w.finish();
}

// Reads one Dash In write (the fake robot uses this). SET values come back raw
// unless `valueTypeOf(entryId)` is given, the same as decodeOut.
export function decodeIn(data, valueTypeOf) {
  const r = new Reader(data, 'Dash In');
  const type = r.u8();
  const seq = r.u8();
  let msg;
  switch (type) {
    case MsgIn.REQUEST_SCHEMA:
      msg = { version: r.u8() };
      break;
    case MsgIn.SET: {
      const requestId = r.u8();
      const entryId = r.u8();
      const raw = r.raw(4);
      const vt = valueTypeOf?.(entryId);
      msg = { requestId, entryId, raw, value: vt === undefined ? undefined : decodeValue(vt, raw) };
      break;
    }
    case MsgIn.PRESS:
      msg = { requestId: r.u8(), entryId: r.u8() };
      break;
    case MsgIn.CONTROL:
      msg = { enable: r.u8() === 1, counter: r.u8() };   // only exactly 1 enables (fail safe)
      break;
    case MsgIn.SAVE:
      msg = { requestId: r.u8(), unixTime: r.u32() };
      break;
    case MsgIn.CLEAR_SAVED:
      msg = { requestId: r.u8() };
      break;
    case MsgIn.REQUEST_VALUES:
      msg = {};
      break;
    default:
      throw new ProtocolError(`unknown Dash In message type 0x${type.toString(16)}`);
  }
  r.end();
  return { type, seq, ...msg };
}

// Does this kind of entry carry a value in DATA messages? (Buttons don't.)
export function kindHasValue(kind) {
  return VALUE_KINDS.has(kind);
}

// Can the website change this kind of entry with SET?
export function kindIsTunable(kind) {
  return kind === Kind.TUNE_NUMBER || kind === Kind.CHOICE || kind === Kind.TOGGLE;
}
