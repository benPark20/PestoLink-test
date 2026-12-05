// Unit tests for protocol.js. Run with:  npm test
// Uses Node's built-in test runner (no extra packages).
//
// "Round trip" = encode an object to bytes, decode the bytes, and check we get the
// same object back. If both directions agree with each other AND with the exact
// example bytes in PROTOCOL.md §8, the C++ side can be checked against the same bytes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROTOCOL_VERSION, UUID, MsgOut, MsgIn, Kind, ValueType, Flag, HelloFlag, Status, ValuesSource,
  ROBOT_ENTRY_ID, Limits, ProtocolError,
  encodeValue, decodeValue, fnv1a32, toBytes,
  encodeSchemaBody, decodeSchemaBody, encodeSchemaEntryParts, schemaHash, encodeDataMessages,
  encodeOut, decodeOut, encodeIn, decodeIn, kindHasValue, kindIsTunable,
} from './protocol.js';

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ').toUpperCase();
const fromHex = (s) => Uint8Array.from(s.trim().split(/\s+/), (h) => parseInt(h, 16));

// A counter that hands out seq numbers 0, 1, 2, ...
function seqCounter(start = 0) {
  let s = start;
  return () => {
    const v = s;
    s = (s + 1) & 0xff;
    return v;
  };
}

// Entries used across tests: one of every kind.
const ENTRIES = [
  { kind: Kind.GRAPH, valueType: ValueType.F32, rateHz: 20, name: 'Shooter RPM', units: 'rpm', group: 'Shooter', graph: 'Shooter' },
  { kind: Kind.READOUT, valueType: ValueType.F32, rateHz: 0.5, name: 'Battery', units: 'V' },
  { kind: Kind.INDICATOR, valueType: ValueType.BOOL, rateHz: 10, name: 'Note loaded' },
  {
    kind: Kind.TUNE_NUMBER, valueType: ValueType.F32, flags: Flag.HAS_VAR_NAME,
    min: 0, max: 1, step: 0.001, default: 0.42, name: 'Shooter kP', group: 'Shooter', varName: 'Config::shooterKp',
  },
  {
    kind: Kind.CHOICE, valueType: ValueType.I32, flags: Flag.DISABLED_ONLY | Flag.HAS_VAR_NAME,
    min: 0, max: 2, step: 1, default: 2, name: 'Auto', group: 'Auto', varName: 'Config::autoMode',
    options: ['None', '2 Piece', 'Center'],
  },
  { kind: Kind.TOGGLE, valueType: ValueType.BOOL, default: true, name: 'Field centric', varName: 'Config::fieldCentric', flags: Flag.HAS_VAR_NAME },
  { kind: Kind.BUTTON, valueType: ValueType.BOOL, name: 'Zero gyro', flags: Flag.DISABLED_ONLY },
];

// What decodeSchemaBody should return for an entry: all optional fields filled in.
function normalized(e) {
  const zero = e.valueType === ValueType.BOOL ? false : 0;
  const f32 = (v) => (e.valueType === ValueType.F32 ? Math.fround(v) : v);
  return {
    kind: e.kind,
    valueType: e.valueType,
    flags: e.flags ?? 0,
    rateHz: e.rateHz ?? 0,
    min: f32(e.min ?? zero),
    max: f32(e.max ?? zero),
    step: f32(e.step ?? zero),
    default: f32(e.default ?? zero),
    name: e.name ?? '',
    units: e.units ?? '',
    group: e.group ?? '',
    graph: e.graph ?? '',
    varName: e.varName ?? '',
    options: e.options ?? [],
  };
}

// The worst-case entry from PROTOCOL.md §5.2: every string at its limit, 8 options.
const WORST_CASE = {
  kind: Kind.CHOICE, valueType: ValueType.I32, flags: Flag.HAS_VAR_NAME, min: 0, max: 7, step: 1, default: 0,
  name: 'N'.repeat(Limits.NAME), units: 'U'.repeat(Limits.UNITS), group: 'G'.repeat(Limits.GROUP),
  graph: 'g'.repeat(Limits.GRAPH), varName: 'V'.repeat(Limits.VAR_NAME),
  options: Array.from({ length: Limits.MAX_OPTIONS }, (_, i) => String(i).repeat(Limits.OPTION)),
};

// ---------------------------------------------------------------------------

test('constants match PROTOCOL.md', () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(UUID.SERVICE, '27df26c5-83f4-4964-bae0-d7b7cb0a1f54');
  assert.equal(UUID.DASH_OUT, '0e020055-381a-4427-804b-1922fd8f3811');
  assert.equal(UUID.DASH_IN, '0acd8020-a612-4f70-85dd-52ad30abb75a');
  // Direction ranges: Dash Out 0x01-0x7F, Dash In 0x80-0xFF (§2).
  for (const t of Object.values(MsgOut)) assert.ok(t >= 0x01 && t <= 0x7f);
  for (const t of Object.values(MsgIn)) assert.ok(t >= 0x80 && t <= 0xff);
});

test('values: round trip for every value type', () => {
  for (const v of [0, 0.42, -1.5, 1e6, Math.PI]) {
    assert.equal(decodeValue(ValueType.F32, encodeValue(ValueType.F32, v)), Math.fround(v));
  }
  for (const v of [0, 1, -1, 2147483647, -2147483648]) {
    assert.equal(decodeValue(ValueType.I32, encodeValue(ValueType.I32, v)), v);
  }
  for (const v of [true, false]) {
    assert.equal(decodeValue(ValueType.BOOL, encodeValue(ValueType.BOOL, v)), v);
  }
  assert.equal(hex(encodeValue(ValueType.F32, 0.42)), '3D 0A D7 3E'); // little-endian float
  assert.equal(hex(encodeValue(ValueType.I32, -2)), 'FE FF FF FF');
  assert.equal(hex(encodeValue(ValueType.BOOL, true)), '01 00 00 00');
});

test('values: bad inputs are refused', () => {
  assert.throws(() => encodeValue(ValueType.I32, 1.5), RangeError);
  assert.throws(() => encodeValue(ValueType.I32, 2 ** 31), RangeError);
  assert.throws(() => encodeValue(ValueType.BOOL, 1), RangeError);
  assert.throws(() => encodeValue(ValueType.F32, '1'), RangeError);
  assert.throws(() => encodeValue(9, 0), RangeError);
  assert.throws(() => decodeValue(ValueType.F32, new Uint8Array(3)), ProtocolError);
});

test('fnv1a32 matches the published test vectors', () => {
  const s = (x) => new TextEncoder().encode(x);
  assert.equal(fnv1a32(s('')), 0x811c9dc5);
  assert.equal(fnv1a32(s('a')), 0xe40c292c);
  assert.equal(fnv1a32(s('foobar')), 0xbf9cf968);
  // Hashing in pieces gives the same result as hashing everything at once.
  assert.equal(fnv1a32(s('bar'), fnv1a32(s('foo'))), fnv1a32(s('foobar')));
});

test('schema body: round trip for one entry of every kind', () => {
  for (const e of ENTRIES) {
    assert.deepEqual(decodeSchemaBody(encodeSchemaBody(e)), normalized(e), e.name);
  }
});

test('schema body: UTF-8 names and size limits', () => {
  const e = { kind: Kind.READOUT, valueType: ValueType.F32, name: 'Température °C' };
  assert.equal(decodeSchemaBody(encodeSchemaBody(e)).name, 'Température °C');
  // Limits are in bytes, not characters: "é" is 2 bytes.
  assert.throws(() => encodeSchemaBody({ ...e, name: 'é'.repeat(13) }), RangeError);
  assert.doesNotThrow(() => encodeSchemaBody({ ...e, name: 'é'.repeat(12) }));
  assert.throws(() => encodeSchemaBody({ ...e, units: 'x'.repeat(Limits.UNITS + 1) }), RangeError);
  assert.throws(() => encodeSchemaBody({ ...e, options: ['a'] }), RangeError, 'only CHOICE has options');
  // Readout labels: whole-number readouts may carry options (shown as text).
  const state = { kind: Kind.READOUT, valueType: ValueType.I32, name: 'Robot state', options: ['Teleop', 'Auto'] };
  assert.deepEqual(decodeSchemaBody(encodeSchemaBody(state)).options, ['Teleop', 'Auto']);
  assert.throws(() => encodeSchemaBody({ ...state, kind: Kind.GRAPH }), RangeError, 'graphs have no labels');
  assert.throws(() => encodeSchemaBody({ ...state, kind: Kind.TUNE_NUMBER }), RangeError, 'tunables have no labels');
  assert.throws(
    () => encodeSchemaBody({ ...WORST_CASE, options: [...WORST_CASE.options, 'x'] }),
    RangeError,
    'at most 8 options',
  );
});

test('schema body: worst case is 275 bytes (PROTOCOL.md §5.2)', () => {
  const body = encodeSchemaBody(WORST_CASE);
  assert.equal(body.length, 275);
  assert.deepEqual(decodeSchemaBody(body), normalized(WORST_CASE));
});

test('schema parts: worst case at the 20-byte minimum payload needs 20 parts', () => {
  const body = encodeSchemaBody(WORST_CASE);
  const parts = encodeSchemaEntryParts(7, body, Limits.MIN_PAYLOAD, seqCounter(10));
  assert.equal(parts.length, 20);
  const joined = [];
  parts.forEach((p, i) => {
    assert.ok(p.length <= Limits.MIN_PAYLOAD, `part ${i} is ${p.length} bytes`);
    const m = decodeOut(p);
    assert.equal(m.type, MsgOut.SCHEMA_ENTRY);
    assert.equal(m.seq, 10 + i);
    assert.equal(m.entryId, 7);
    assert.equal(m.partIndex, i);
    assert.equal(m.partCount, 20);
    joined.push(...m.body);
  });
  assert.deepEqual(Uint8Array.from(joined), body);
});

test('schema parts: a typical entry fits in one part at a large payload', () => {
  const body = encodeSchemaBody(ENTRIES[3]);
  const parts = encodeSchemaEntryParts(3, body, 244, seqCounter());
  assert.equal(parts.length, 1);
  assert.deepEqual(decodeOut(parts[0]).body, body);
});

test('schema hash covers every body in id order', () => {
  const bodies = ENTRIES.map(encodeSchemaBody);
  const h = schemaHash(bodies);
  assert.equal(h, fnv1a32(Uint8Array.from(bodies.flatMap((b) => [...b]))));
  assert.notEqual(schemaHash([...bodies].reverse()), h, 'order matters');
});

test('Dash Out: every message type round trips', () => {
  const vtOf = (id) => ENTRIES[id]?.valueType;
  const cases = [
    { type: MsgOut.HELLO, seq: 0, version: 1, entryCount: 7, schemaHash: 0xdeadbeef, maxPayload: 244, flags: HelloFlag.SAVE_SUPPORTED },
    { type: MsgOut.SCHEMA_ENTRY, seq: 1, entryId: 3, partIndex: 0, partCount: 1, body: encodeSchemaBody(ENTRIES[3]) },
    { type: MsgOut.SCHEMA_END, seq: 2, schemaHash: 0xdeadbeef },
    {
      type: MsgOut.DATA, seq: 3, robotTimeMs: 123456,
      items: [
        { id: 0, valueType: ValueType.F32, value: 3150.5 },
        { id: 2, valueType: ValueType.BOOL, value: true },
        { id: 4, valueType: ValueType.I32, value: 2 },
      ],
    },
    { type: MsgOut.ACK, seq: 4, requestId: 7, entryId: 3, status: Status.CLAMPED, valueType: ValueType.F32, value: 0.4 },
    {
      type: MsgOut.STATUS, seq: 255, enabled: true, valuesSource: ValuesSource.SAVED,
      savedTime: 1796500000, lastHeartbeat: 42, dropped: 3, updateRate: 980,
    },
  ];
  for (const c of cases) {
    const bytes = encodeOut(c);
    const m = decodeOut(bytes, vtOf);
    assert.equal(m.type, c.type);
    assert.equal(m.seq, c.seq);
    switch (c.type) {
      case MsgOut.DATA:
        assert.equal(m.robotTimeMs, c.robotTimeMs);
        assert.deepEqual(m.items.map(({ id, value }) => ({ id, value })), c.items.map(({ id, value }) => ({ id, value })));
        assert.equal(bytes.length, Limits.DATA_HEADER + Limits.DATA_ITEM * c.items.length);
        break;
      case MsgOut.ACK:
        assert.equal(m.value, Math.fround(c.value));
        assert.equal(bytes.length, 9);
        break;
      default: {
        const { type, seq, ...rest } = c;
        for (const [k, v] of Object.entries(rest)) assert.deepEqual(m[k], v, k);
      }
    }
  }
  // Sizes from PROTOCOL.md §5.
  assert.equal(encodeOut(cases[0]).length, 11);
  assert.equal(encodeOut(cases[2]).length, 6);
  assert.equal(encodeOut(cases[5]).length, 13);
});

test('Dash Out: values stay raw when the value type is unknown', () => {
  const bytes = encodeOut({ type: MsgOut.DATA, seq: 0, robotTimeMs: 1, items: [{ id: 9, valueType: ValueType.F32, value: 1 }] });
  const m = decodeOut(bytes);
  assert.equal(m.items[0].value, undefined);
  assert.equal(hex(m.items[0].raw), '00 00 80 3F');
});

test('Dash Out: SAVE / CLEAR ACKs use the whole-robot entry id', () => {
  const bytes = encodeOut({ type: MsgOut.ACK, seq: 0, requestId: 1, entryId: ROBOT_ENTRY_ID, status: Status.FAILED });
  const m = decodeOut(bytes, () => ValueType.F32);
  assert.equal(m.entryId, 0xff);
  assert.equal(m.status, Status.FAILED);
  assert.equal(m.value, undefined, 'no entry, so no value to decode');
});

test('DATA packing: as many values per message as fit', () => {
  const items = Array.from({ length: 50 }, (_, id) => ({ id, valueType: ValueType.F32, value: id * 1.5 }));
  // 20-byte payload: (20 - 7) / 5 = 2 values per message.
  const small = encodeDataMessages(1000, items, 20, seqCounter());
  assert.equal(small.length, 25);
  small.forEach((m) => assert.ok(m.length <= 20));
  // 244-byte payload: (244 - 7) / 5 = 47 values per message.
  const big = encodeDataMessages(1000, items, 244, seqCounter());
  assert.equal(big.length, 2);
  assert.equal(decodeOut(big[0]).items.length, 47);
  // Nothing lost or reordered.
  const ids = big.flatMap((m) => decodeOut(m).items.map((it) => it.id));
  assert.deepEqual(ids, items.map((it) => it.id));
});

test('Dash In: every message type round trips and fits in 20 bytes', () => {
  const vtOf = (id) => ENTRIES[id]?.valueType;
  const cases = [
    [{ type: MsgIn.REQUEST_SCHEMA, seq: 0, version: 1 }, 3],
    [{ type: MsgIn.SET, seq: 1, requestId: 9, entryId: 3, valueType: ValueType.F32, value: 0.25 }, 8],
    [{ type: MsgIn.SET, seq: 2, requestId: 10, entryId: 4, valueType: ValueType.I32, value: 1 }, 8],
    [{ type: MsgIn.SET, seq: 3, requestId: 11, entryId: 5, valueType: ValueType.BOOL, value: false }, 8],
    [{ type: MsgIn.PRESS, seq: 4, requestId: 12, entryId: 6 }, 4],
    [{ type: MsgIn.CONTROL, seq: 5, enable: true, counter: 200 }, 4],
    [{ type: MsgIn.SAVE, seq: 6, requestId: 13, unixTime: 1796500000 }, 7],
    [{ type: MsgIn.CLEAR_SAVED, seq: 7, requestId: 14 }, 3],
    [{ type: MsgIn.REQUEST_VALUES, seq: 8 }, 2],
  ];
  for (const [c, size] of cases) {
    const bytes = encodeIn(c);
    assert.equal(bytes.length, size, `size of 0x${c.type.toString(16)}`);
    assert.ok(bytes.length <= Limits.DASH_IN_MAX);
    const m = decodeIn(bytes, vtOf);
    const { valueType, ...expected } = c;
    for (const [k, v] of Object.entries(expected)) assert.deepEqual(m[k], v, k);
  }
});

test('PROTOCOL.md §8 example bytes', () => {
  // SET entry 3 (F32) to 0.42 with request id 7, seq 5.
  const set = encodeIn({ type: MsgIn.SET, seq: 5, requestId: 7, entryId: 3, valueType: ValueType.F32, value: 0.42 });
  assert.equal(hex(set), '82 05 07 03 3D 0A D7 3E');
  // The robot clamps to 0.4 and replies: ACK, seq 42, req 7, entry 3, CLAMPED, applied 0.4f.
  const ack = fromHex('05 2A 07 03 01 CD CC CC 3E');
  assert.deepEqual(
    (({ type, seq, requestId, entryId, status, value }) => ({ type, seq, requestId, entryId, status, value }))(
      decodeOut(ack, () => ValueType.F32),
    ),
    { type: MsgOut.ACK, seq: 42, requestId: 7, entryId: 3, status: Status.CLAMPED, value: Math.fround(0.4) },
  );
  assert.equal(
    hex(encodeOut({ type: MsgOut.ACK, seq: 42, requestId: 7, entryId: 3, status: Status.CLAMPED, valueType: ValueType.F32, value: 0.4 })),
    '05 2A 07 03 01 CD CC CC 3E',
  );
});

test('decoders accept DataView and ArrayBuffer (what Web Bluetooth gives)', () => {
  const bytes = encodeOut({ type: MsgOut.SCHEMA_END, seq: 1, schemaHash: 5 });
  // Put the message in the middle of a bigger buffer, like a reused notification buffer.
  const buf = new Uint8Array(bytes.length + 4);
  buf.set(bytes, 2);
  const view = new DataView(buf.buffer, 2, bytes.length);
  assert.equal(decodeOut(view).schemaHash, 5);
  assert.equal(decodeOut(bytes.slice().buffer).schemaHash, 5);
  assert.throws(() => toBytes([1, 2]), TypeError);
});

test('malformed messages throw ProtocolError, never return garbage', () => {
  const good = encodeOut({ type: MsgOut.STATUS, seq: 0, enabled: false, valuesSource: 0, savedTime: 0, lastHeartbeat: 0, dropped: 0, updateRate: 0 });
  // Every truncation of a valid message is rejected.
  for (let n = 0; n < good.length; n++) {
    assert.throws(() => decodeOut(good.subarray(0, n)), ProtocolError, `truncated to ${n}`);
  }
  assert.throws(() => decodeOut(Uint8Array.from([...good, 0])), ProtocolError, 'extra byte');
  assert.throws(() => decodeOut(fromHex('7F 00')), ProtocolError, 'unknown Dash Out type');
  assert.throws(() => decodeOut(fromHex('82 00')), ProtocolError, 'Dash In type on Dash Out');
  assert.throws(() => decodeIn(fromHex('01 00')), ProtocolError, 'Dash Out type on Dash In');
  assert.throws(() => decodeOut(fromHex('02 00 01 02 02 00')), ProtocolError, 'part index >= count');
  assert.throws(() => decodeOut(fromHex('02 00 01 00 00 00')), ProtocolError, 'zero parts');
  // DATA claiming 3 values but carrying 1.
  assert.throws(() => decodeOut(fromHex('04 00 00 00 00 00 03 01 00 00 00 00')), ProtocolError);
  // Schema body with an unknown kind, and with invalid UTF-8 in a string.
  const body = encodeSchemaBody(ENTRIES[1]);
  assert.throws(() => decodeSchemaBody(Uint8Array.from([99, ...body.subarray(1)])), ProtocolError);
  const badUtf8 = Uint8Array.from(body);
  badUtf8[22] = 0xff; // first byte of the name "Battery"
  assert.throws(() => decodeSchemaBody(badUtf8), ProtocolError);
});

test('encoders refuse out-of-range fields', () => {
  assert.throws(() => encodeIn({ type: MsgIn.CONTROL, seq: 256, enable: true, counter: 0 }), RangeError);
  // Only exactly 1 means enable, matching the robot (fail safe on garbage).
  assert.equal(decodeIn(Uint8Array.of(MsgIn.CONTROL, 0, 2, 0)).enable, false);
  assert.equal(decodeIn(Uint8Array.of(MsgIn.CONTROL, 0, 1, 0)).enable, true);
  assert.throws(() => encodeIn({ type: MsgIn.PRESS, seq: 0, requestId: -1, entryId: 0 }), RangeError);
  assert.throws(() => encodeIn({ type: MsgOut.HELLO, seq: 0 }), RangeError, 'Dash Out type via encodeIn');
  assert.throws(() => encodeOut({ type: MsgIn.SET, seq: 0 }), RangeError, 'Dash In type via encodeOut');
  assert.throws(() => encodeSchemaBody({ kind: Kind.GRAPH, valueType: ValueType.F32, rateHz: 7000 }), RangeError, 'rate over u16');
});

test('kind helpers', () => {
  assert.equal(kindHasValue(Kind.BUTTON), false);
  for (const k of [Kind.READOUT, Kind.GRAPH, Kind.INDICATOR, Kind.TUNE_NUMBER, Kind.CHOICE, Kind.TOGGLE]) {
    assert.equal(kindHasValue(k), true);
  }
  assert.deepEqual(
    Object.values(Kind).filter(kindIsTunable),
    [Kind.TUNE_NUMBER, Kind.CHOICE, Kind.TOGGLE],
  );
});
