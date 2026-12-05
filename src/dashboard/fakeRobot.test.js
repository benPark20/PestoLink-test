// Tests for fakeRobot.js. They run on a simulated clock: `sim.advance(1000)` runs one
// second of robot loop (a tick every 10 ms) and delivers Bluetooth messages at the right
// simulated times, so nothing here waits in real time.
//
// The website side of each test is a tiny client built only on protocol.js, which is a
// preview of what dashClient.js (task 1.2) will do.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeRobot } from './fakeRobot.js';
import { Sim } from './testing/sim.js';
import {
  MsgOut, MsgIn, Kind, ValueType, Status, ValuesSource, ROBOT_ENTRY_ID, Limits,
  decodeOut, decodeSchemaBody, encodeIn, schemaHash,
} from './protocol.js';

// ---- A minimal website-side client ----------------------------------------------

class Client {
  constructor(robot) {
    this.robot = robot;
    this.raw = [];          // every notification, as bytes
    this.msgs = [];         // every notification, decoded (with arrival time)
    this.parts = new Map(); // entry id -> body parts
    this.entries = [];      // decoded schema entries by id
    this.bodies = [];
    this.seqOut = 0;
    this.req = 0;
    robot.onNotify = (bytes) => {
      this.raw.push(bytes);
      const m = decodeOut(bytes, (id) => this.entries[id]?.valueType);
      m.at = robot.now();
      this.msgs.push(m);
      if (m.type === MsgOut.SCHEMA_ENTRY) {
        const list = this.parts.get(m.entryId) ?? [];
        list[m.partIndex] = m.body;
        this.parts.set(m.entryId, list);
        if (list.filter(Boolean).length === m.partCount) {
          const body = Uint8Array.from(list.flatMap((p) => [...p]));
          this.bodies[m.entryId] = body;
          this.entries[m.entryId] = decodeSchemaBody(body);
        }
      }
    };
  }
  id(name) {
    const i = this.entries.findIndex((e) => e?.name === name);
    assert.ok(i >= 0, `no entry named ${name}`);
    return i;
  }
  send(msg, opts) {
    return this.robot.write(encodeIn({ seq: this.seqOut++ & 0xff, ...msg }), opts);
  }
  of(type) {
    return this.msgs.filter((m) => m.type === type);
  }
  // Latest value of an entry from DATA messages.
  value(name) {
    const id = this.id(name);
    const items = this.of(MsgOut.DATA).flatMap((m) => m.items).filter((it) => it.id === id);
    return items.at(-1)?.value;
  }
  lastStatus() {
    return this.of(MsgOut.STATUS).at(-1);
  }
  acks() {
    return this.of(MsgOut.ACK);
  }
  // Starts a heartbeat that keeps the robot enabled (or disabled) while advancing.
  async runWithHeartbeat(sim, robot, ms, enable = true) {
    for (let t = 0; t < ms; t += 100) {
      const p = this.send({ type: MsgIn.CONTROL, enable, counter: (t / 100) & 0xff }, { withResponse: false });
      await sim.advance(100, robot);
      await p;
    }
  }
  // Sends a command that expects an ACK and returns that ACK.
  async command(sim, robot, msg) {
    const requestId = this.req++ & 0xff;
    const before = this.acks().length;
    const p = this.send({ ...msg, requestId });
    await sim.advance(100, robot);
    await p;
    const ack = this.acks().slice(before).find((a) => a.requestId === requestId);
    return ack;
  }
}

async function setup(opts = {}) {
  const sim = new Sim();
  const robot = new FakeRobot({ now: sim.now, schedule: sim.schedule, random: () => 0.5, ...opts });
  const client = new Client(robot);
  robot.connect();
  return { sim, robot, client };
}

// Asks for the schema and runs until SCHEMA_END arrives (plus a moment for STATUS/DATA).
async function handshake(opts) {
  const s = await setup(opts);
  const p = s.client.send({ type: MsgIn.REQUEST_SCHEMA, version: 1 });
  for (let t = 0; !s.client.of(MsgOut.SCHEMA_END).length; t += 100) {
    assert.ok(t < 60000, 'schema never finished');
    await s.sim.advance(100, s.robot);
  }
  await p;
  await s.sim.advance(300, s.robot);
  return s;
}

// ---- Tests --------------------------------------------------------------------

test('sends nothing on Dash Out until REQUEST_SCHEMA', async () => {
  const { sim, robot, client } = await setup();
  await sim.advance(2000, robot);
  assert.equal(client.msgs.length, 0);
});

test('handshake: HELLO, every schema entry, SCHEMA_END with matching hash, STATUS, all values', async () => {
  const { robot, client } = await handshake();
  const types = client.msgs.map((m) => m.type);
  assert.equal(types[0], MsgOut.HELLO);
  const hello = client.msgs[0];
  assert.equal(hello.version, 1);
  assert.equal(hello.entryCount, robot.entries.length);
  const endIdx = types.indexOf(MsgOut.SCHEMA_END);
  assert.ok(types.slice(1, endIdx).every((t) => t === MsgOut.SCHEMA_ENTRY), 'only schema entries between HELLO and END');
  assert.equal(client.entries.filter(Boolean).length, hello.entryCount);
  assert.equal(schemaHash(client.bodies), hello.schemaHash, 'website-computed hash matches HELLO');
  assert.equal(client.msgs[endIdx].schemaHash, hello.schemaHash);
  assert.ok(client.lastStatus(), 'STATUS sent');
  // Every entry that has a value showed up in DATA; buttons never do.
  const seen = new Set(client.of(MsgOut.DATA).flatMap((m) => m.items.map((it) => it.id)));
  client.entries.forEach((e, id) => assert.equal(seen.has(id), e.kind !== Kind.BUTTON, e.name));
  // Code defaults reported correctly.
  assert.equal(client.value('Shooter kP'), Math.fround(0.42));
  assert.equal(client.value('Field centric'), true);
  assert.equal(client.entries[client.id('Auto')].options.length, 3);
});

test('at the 20-byte minimum payload everything still fits and the schema still assembles', async () => {
  const { robot, client } = await handshake({ maxPayload: Limits.MIN_PAYLOAD });
  assert.ok(client.raw.every((b) => b.length <= Limits.MIN_PAYLOAD), 'no message over 20 bytes');
  assert.equal(client.entries.filter(Boolean).length, robot.entries.length);
  assert.ok(client.of(MsgOut.SCHEMA_ENTRY).length > robot.entries.length, 'some entries needed several parts');
});

test('seq numbers count up by one with no gaps', async () => {
  const { sim, robot, client } = await handshake({ maxPayload: Limits.MIN_PAYLOAD });
  await client.runWithHeartbeat(sim, robot, 10000);
  assert.ok(client.msgs.length > 256, 'enough messages to wrap past 255');
  client.msgs.forEach((m, i) => assert.equal(m.seq, i & 0xff));
});

test('values are sent at their own rate, only when changed, with a ~1 s keep-alive', async () => {
  const { sim, robot, client } = await handshake();
  const start = client.msgs.length;
  await client.runWithHeartbeat(sim, robot, 4000);
  const items = client.msgs.slice(start).filter((m) => m.type === MsgOut.DATA).flatMap((m) => m.items);
  const count = (name) => items.filter((it) => it.id === client.id(name)).length;
  // 20 Hz sine for 4 s ≈ 80, 2 Hz battery ≈ 8, unchanged toggle only by keep-alive ≈ 4.
  assert.ok(Math.abs(count('Sine 1 Hz') - 80) <= 3, `sine ${count('Sine 1 Hz')}`);
  assert.ok(Math.abs(count('Battery') - 8) <= 1, `battery ${count('Battery')}`);
  assert.ok(count('Field centric') >= 3 && count('Field centric') <= 5, `toggle ${count('Field centric')}`);
});

test('enable needs heartbeats: enabled while they arrive, disabled ≤500 ms after they stop', async () => {
  const { sim, robot, client } = await handshake();
  assert.equal(robot.enabled, false, 'starts disabled');
  await client.runWithHeartbeat(sim, robot, 1000, true);
  assert.equal(robot.enabled, true);
  assert.equal(client.lastStatus().enabled, true);
  assert.ok(client.value('Shooter RPM') > 0, 'flywheel spins up when enabled');
  const lastBeat = robot._control.atMs;
  while (robot.enabled) await sim.advance(10, robot);
  assert.ok(sim.t - lastBeat <= 510, `disabled ${sim.t - lastBeat} ms after the last heartbeat`);
  await sim.advance(100, robot);
  assert.equal(client.lastStatus().enabled, false, 'STATUS reports the disable');
  // Heartbeat with enable=0 keeps it disabled.
  await client.runWithHeartbeat(sim, robot, 500, false);
  assert.equal(robot.enabled, false);
});

test('enable heartbeat is handled on arrival: works and times out even while Dash.update() is stalled', async () => {
  const { sim, robot, client } = await handshake();
  robot.updateStalled = true;
  await client.runWithHeartbeat(sim, robot, 500, true);
  assert.equal(robot.enabled, true, 'enabled without Dash.update()');
  const lastBeat = robot._control.atMs;
  while (robot.enabled) await sim.advance(10, robot);
  assert.ok(sim.t - lastBeat <= 510, `disabled ${sim.t - lastBeat} ms after the last heartbeat`);
  robot.updateStalled = false;
});

test('only enable byte 1 enables; other values count as disabled', async () => {
  const { sim, robot, client } = await handshake();
  await client.runWithHeartbeat(sim, robot, 300, true);
  assert.equal(robot.enabled, true);
  // A raw CONTROL with enable byte 2: not a valid "enable", so the robot disables.
  const p = robot.write(Uint8Array.of(MsgIn.CONTROL, 0, 2, 77), { withResponse: false });
  await sim.advance(50, robot);
  await p;
  assert.equal(robot.enabled, false);
  assert.equal(robot._control.counter, 77);
});

test('STATUS echoes the latest heartbeat counter', async () => {
  const { sim, robot, client } = await handshake();
  await client.runWithHeartbeat(sim, robot, 1000, false);
  await sim.advance(600, robot);
  assert.equal(client.lastStatus().lastHeartbeat, robot._control.counter);
  assert.ok(robot._control.counter > 0);
});

test('SET: applied only by Dash.update(), clamped on the robot, ACK carries the applied value', async () => {
  const { sim, robot, client } = await handshake();
  const kp = client.id('Shooter kP');
  // Robot code not calling Dash.update(): no ACK, value unchanged.
  robot.updateStalled = true;
  const p = client.send({ type: MsgIn.SET, requestId: 50, entryId: kp, valueType: ValueType.F32, value: 0.25 });
  await sim.advance(300, robot);
  await p;
  assert.equal(client.acks().length, 0);
  assert.equal(robot.state.shooterKp, Math.fround(0.42));
  // Dash.update() runs again: change applied, then ACK.
  robot.updateStalled = false;
  await sim.advance(100, robot);
  assert.deepEqual(
    (({ requestId, entryId, status, value }) => ({ requestId, entryId, status, value }))(client.acks()[0]),
    { requestId: 50, entryId: kp, status: Status.OK, value: Math.fround(0.25) },
  );
  // Out of range: clamped to max 1.
  const ack = await client.command(sim, robot, { type: MsgIn.SET, entryId: kp, valueType: ValueType.F32, value: 1.5 });
  assert.equal(ack.status, Status.CLAMPED);
  assert.equal(ack.value, 1);
  assert.equal(robot.state.shooterKp, 1);
});

test('SET / PRESS on disabledOnly entries are rejected while enabled, accepted while disabled', async () => {
  const { sim, robot, client } = await handshake();
  const scale = client.id('Drive scale');
  const swap = client.id('Swap battery');
  for (let t = 0; t < 300; t += 100) {
    client.send({ type: MsgIn.CONTROL, enable: true, counter: t / 100 }, { withResponse: false });
    await sim.advance(100, robot);
  }
  assert.equal(robot.enabled, true);
  // Keep the heartbeat going between commands by sending CONTROL right before each one.
  client.send({ type: MsgIn.CONTROL, enable: true, counter: 9 }, { withResponse: false });
  await sim.advance(50, robot);
  let ack = await client.command(sim, robot, { type: MsgIn.SET, entryId: scale, valueType: ValueType.F32, value: 0.5 });
  assert.equal(ack.status, Status.REJECTED_ENABLED);
  assert.equal(ack.value, Math.fround(0.8), 'ACK reports the value actually still in place');
  client.send({ type: MsgIn.CONTROL, enable: true, counter: 10 }, { withResponse: false });
  await sim.advance(50, robot);
  ack = await client.command(sim, robot, { type: MsgIn.PRESS, entryId: swap });
  assert.equal(ack.status, Status.REJECTED_ENABLED);
  // Let the heartbeat lapse -> disabled -> accepted.
  await sim.advance(600, robot);
  assert.equal(robot.enabled, false);
  ack = await client.command(sim, robot, { type: MsgIn.SET, entryId: scale, valueType: ValueType.F32, value: 0.5 });
  assert.equal(ack.status, Status.OK);
  ack = await client.command(sim, robot, { type: MsgIn.PRESS, entryId: swap });
  assert.equal(ack.status, Status.OK);
});

test('invalid SET / PRESS get REJECTED_INVALID', async () => {
  const { sim, robot, client } = await handshake();
  const cases = [
    { type: MsgIn.SET, entryId: client.id('Shooter RPM'), valueType: ValueType.F32, value: 1 },   // not tunable
    { type: MsgIn.SET, entryId: client.id('Auto'), valueType: ValueType.I32, value: 5 },          // bad option index
    { type: MsgIn.SET, entryId: client.id('Shooter kP'), valueType: ValueType.F32, value: NaN },  // NaN
    { type: MsgIn.SET, entryId: 200, valueType: ValueType.F32, value: 1 },                        // unknown id
    { type: MsgIn.PRESS, entryId: client.id('Shooter kP') },                                      // not a button
  ];
  for (const c of cases) {
    const ack = await client.command(sim, robot, c);
    assert.equal(ack?.status, Status.REJECTED_INVALID, JSON.stringify(c));
  }
  assert.equal(robot.state.autoMode, 0);
  assert.equal(robot.state.shooterKp, Math.fround(0.42));
});

test('buttons run their callback; robot-side changes to tunables reach the website', async () => {
  const { sim, robot, client } = await handshake();
  await client.runWithHeartbeat(sim, robot, 1000);
  assert.ok(robot.state.heading > 0);
  // Disabled now (no heartbeat), so heading stays put after zeroing.
  await sim.advance(600, robot);
  let ack = await client.command(sim, robot, { type: MsgIn.PRESS, entryId: client.id('Zero gyro') });
  assert.equal(ack.status, Status.OK);
  assert.equal(robot.state.heading, 0);
  await sim.advance(1100, robot);
  assert.equal(client.value('Heading'), 0);
  // "Robot bumps target" changes a tunable from robot code; DATA must carry it.
  ack = await client.command(sim, robot, { type: MsgIn.PRESS, entryId: client.id('Robot bumps target +100') });
  assert.equal(ack.status, Status.OK);
  await sim.advance(300, robot);
  assert.equal(client.value('Shooter target'), 3100);
});

test('SAVE survives reboot; a new upload goes back to code values; CLEAR erases', async () => {
  const flash = {};
  let s = await handshake({ flash });
  let ack = await s.client.command(s.sim, s.robot, { type: MsgIn.SET, entryId: s.client.id('Shooter kP'), valueType: ValueType.F32, value: 0.3 });
  assert.equal(ack.status, Status.OK);
  ack = await s.client.command(s.sim, s.robot, { type: MsgIn.SAVE, unixTime: 1796500000 });
  assert.equal(ack.status, Status.OK);
  assert.equal(ack.entryId, ROBOT_ENTRY_ID);
  await s.sim.advance(100, s.robot);
  assert.equal(s.client.lastStatus().valuesSource, ValuesSource.SAVED);
  assert.equal(s.client.lastStatus().savedTime, 1796500000);

  // Same program, reboot: saved value is running.
  s.robot.reboot();
  assert.equal(s.robot.state.shooterKp, Math.fround(0.3));
  assert.equal(s.robot.valuesSource, ValuesSource.SAVED);

  // New upload: code value runs and the saved values are erased.
  s.robot.reboot({ newUpload: true });
  assert.equal(s.robot.state.shooterKp, Math.fround(0.42));
  assert.equal(s.robot.valuesSource, ValuesSource.CODE);
  assert.equal(flash.pestodash, undefined);

  // Save again, then CLEAR: next reboot uses code values.
  s = await handshake({ flash, programId: s.robot.programId });
  await s.client.command(s.sim, s.robot, { type: MsgIn.SET, entryId: s.client.id('Shooter kP'), valueType: ValueType.F32, value: 0.1 });
  await s.client.command(s.sim, s.robot, { type: MsgIn.SAVE, unixTime: 1 });
  ack = await s.client.command(s.sim, s.robot, { type: MsgIn.CLEAR_SAVED });
  assert.equal(ack.status, Status.OK);
  await s.sim.advance(100, s.robot);
  assert.equal(s.client.lastStatus().valuesSource, ValuesSource.CODE);
  s.robot.reboot();
  assert.equal(s.robot.state.shooterKp, Math.fround(0.42));
});

test('saved values are clamped to the current limits on boot', async () => {
  const flash = { pestodash: { programId: 'program-1', savedTime: 5, values: { 'Config::shooterKp': { valueType: ValueType.F32, value: 7 } } } };
  const robot = new FakeRobot({ flash, now: () => 0, schedule: () => {} });
  assert.equal(robot.state.shooterKp, 1);
});

test('on boot, saved values that no longer fit are skipped (like the C++ decideLoad)', async () => {
  const flash = {
    pestodash: {
      programId: 'program-1', savedTime: 5, values: {
        'Config::shooterKp': { valueType: ValueType.I32, value: 1 },          // type changed since saving
        'Config::autoMode': { valueType: ValueType.I32, value: 5 },           // option no longer exists
        'Config::shooterTarget': { valueType: ValueType.F32, value: NaN },
        'Config::fieldCentric': { valueType: ValueType.BOOL, value: false },  // fine
        'Config::removedThing': { valueType: ValueType.F32, value: 1 },
      },
    },
  };
  const robot = new FakeRobot({ flash, now: () => 0, schedule: () => {} });
  assert.equal(robot.state.shooterKp, Math.fround(0.42));
  assert.equal(robot.state.autoMode, 0);
  assert.equal(robot.state.shooterTarget, 3000);
  assert.equal(robot.state.fieldCentric, false);
  assert.equal(robot.valuesSource, ValuesSource.SAVED);
});

test('failed saves report FAILED', async () => {
  const { sim, robot, client } = await handshake();
  robot.failSaves = true;
  const ack = await client.command(sim, robot, { type: MsgIn.SAVE, unixTime: 1 });
  assert.equal(ack.status, Status.FAILED);
});

test('overlapping writes fail like Chrome ("GATT operation already in progress")', async () => {
  const { sim, robot, client } = await handshake();
  const first = client.send({ type: MsgIn.REQUEST_VALUES });
  await assert.rejects(client.send({ type: MsgIn.REQUEST_VALUES }), /already in progress/);
  await sim.advance(100, robot);
  await first;
  await assert.doesNotReject(async () => {
    const p = client.send({ type: MsgIn.REQUEST_VALUES });
    await sim.advance(100, robot);
    await p;
  });
});

test('bandwidth cap: DATA is dropped and counted, ACKs and STATUS still get through', async () => {
  // A slow link: 5 messages/s at the smallest payload. The schema alone takes ~20 s.
  const { sim, robot, client } = await handshake({ maxMsgsPerSec: 5, maxPayload: Limits.MIN_PAYLOAD });
  await client.runWithHeartbeat(sim, robot, 2000);
  assert.ok(robot._dropped > 0, 'something was dropped');
  // The ACK must still get through quickly: only one STATUS can be queued ahead of it.
  const requestId = 77;
  const p = client.send({ type: MsgIn.SET, requestId, entryId: client.id('Shooter kP'), valueType: ValueType.F32, value: 0.5 });
  let waited = 0;
  while (!client.acks().some((a) => a.requestId === requestId)) {
    assert.ok(waited < 1000, 'ACK took over 1 s on a 5 msg/s link');
    await sim.advance(10, robot);
    waited += 10;
  }
  await p;
  await sim.advance(1000, robot);
  assert.ok(client.lastStatus().dropped > 0, 'STATUS reports drops');
});

test('REQUEST_VALUES resends every value right away', async () => {
  const { sim, robot, client } = await handshake();
  await sim.advance(200, robot);
  const before = client.msgs.length;
  const p = client.send({ type: MsgIn.REQUEST_VALUES });
  await sim.advance(60, robot);
  await p;
  const ids = new Set(client.msgs.slice(before).filter((m) => m.type === MsgOut.DATA).flatMap((m) => m.items.map((it) => it.id)));
  const withValues = client.entries.filter((e) => e.kind !== Kind.BUTTON).length;
  assert.equal(ids.size, withValues);
});

test('disconnect: robot disables and stops sending; writes fail', async () => {
  const { sim, robot, client } = await handshake();
  await client.runWithHeartbeat(sim, robot, 300);
  assert.equal(robot.enabled, true);
  robot.disconnect();
  assert.equal(robot.enabled, false);
  const before = client.msgs.length;
  await sim.advance(1000, robot);
  assert.equal(client.msgs.length, before);
  await assert.rejects(client.send({ type: MsgIn.REQUEST_VALUES }), /disconnected/);
});

test('oversized writes are refused', async () => {
  const { robot } = await setup();
  await assert.rejects(robot.write(new Uint8Array(21)), /exceeds/);
});
