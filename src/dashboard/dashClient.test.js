// Tests for bleWriteQueue.js and dashClient.js, using the fake robot on a simulated clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sim } from './testing/sim.js';
import { FakeRobot } from './fakeRobot.js';
import { BleWriteQueue } from './bleWriteQueue.js';
import { DashClient, DashState, EnableState } from './dashClient.js';
import { MsgOut, Kind, Limits, encodeOut, encodeIn, MsgIn } from './protocol.js';

// ---- BleWriteQueue ------------------------------------------------------------

// A fake characteristic: each write takes `ms`, and overlapping writes fail like Chrome.
function fakeWriter(sim, ms = 30) {
  const log = [];
  let busy = false;
  const write = (label) => () => {
    if (busy) return Promise.reject(new Error('GATT operation already in progress.'));
    busy = true;
    log.push({ label, at: sim.t });
    return new Promise((res) => sim.schedule(() => { busy = false; res(); }, ms));
  };
  return { log, write };
}

test('queue: one write at a time, gamepad first, newest gamepad replaces an unsent one', async () => {
  const sim = new Sim();
  const q = new BleWriteQueue();
  const w = fakeWriter(sim, 30);
  const results = [];
  q.command(w.write('cmd1')).then(() => results.push('cmd1'));
  q.command(w.write('cmd2')).then(() => results.push('cmd2'));
  q.gamepad(w.write('pad1')).then((sent) => results.push(`pad1:${sent}`));
  q.gamepad(w.write('pad2')).then((sent) => results.push(`pad2:${sent}`));   // replaces pad1
  await sim.advance(200);
  // cmd1 was already in flight; then the newest gamepad, then the rest in order.
  assert.deepEqual(w.log.map((l) => l.label), ['cmd1', 'pad2', 'cmd2']);
  assert.ok(results.includes('pad1:false') && results.includes('pad2:true'));
  assert.equal(q.stats.gamepadReplaced, 1);
  assert.equal(q.stats.failures, 0, 'never overlapped');
});

test('queue: a failed write rejects only its own promise; close() rejects what is waiting', async () => {
  const sim = new Sim();
  const q = new BleWriteQueue();
  const w = fakeWriter(sim, 30);
  const bad = q.command(() => Promise.reject(new Error('boom')));
  const waiting = q.command(w.write('later'));
  await assert.rejects(bad, /boom/);
  const blocked = q.command(w.write('blocked'));
  q.close();
  await assert.rejects(blocked, /closed/);
  await sim.advance(100);
  await waiting.catch(() => {});
  await assert.rejects(q.gamepad(w.write('x')), /closed/);
});

// ---- DashClient with the fake robot ------------------------------------------------

// Wires a FakeRobot to a DashClient through the shared write queue, like the real page.
function setup({ robotOpts = {}, clientOpts = {}, filter } = {}) {
  const sim = new Sim();
  const robot = new FakeRobot({ now: sim.now, schedule: sim.schedule, random: () => 0.5, ...robotOpts });
  const queue = new BleWriteQueue();
  const client = new DashClient({
    now: sim.now,
    write: (bytes, { withResponse, lane }) =>
      (lane === 'control' ? queue.control.bind(queue) : queue.command.bind(queue))(() => robot.write(bytes, { withResponse })),
    ...clientOpts,
  });
  robot.onNotify = (bytes) => { if (!filter || filter(bytes)) client.handle(bytes); };
  sim.onStep = () => client.tick();
  robot.connect();
  return { sim, robot, queue, client };
}

async function runUntil(sim, robot, cond, maxMs = 30000) {
  for (let t = 0; t < maxMs; t += 50) {
    if (cond()) return t;
    await sim.advance(50, robot);
  }
  assert.fail('condition never became true');
}

test('client: loads the schema, then values and graph history flow', async () => {
  const { sim, robot, client } = setup();
  const states = [];
  client.onChange((c) => states.push(c.state));
  client.start();
  await runUntil(sim, robot, () => client.state === DashState.READY);
  assert.deepEqual(states.slice(0, 2), [DashState.LOADING, DashState.READY]);
  assert.equal(client.entries.length, robot.entries.length);
  await sim.advance(3000, robot);
  assert.ok(client.isLive);
  const sine = client.entries.findIndex((e) => e.name === 'Sine 1 Hz');
  const v = client.values.get(sine);
  assert.ok(v.history.t.length >= 55, `sine history ${v.history.t.length}`);
  assert.ok(Math.abs(client.robotTime - 3) < 0.6, `robot time ${client.robotTime}`);
  assert.ok(client.status, 'STATUS received');
  assert.equal(client.link.payload, 244);
  assert.equal(client.link.gaps, 0);
  assert.ok(client.link.msgsPerSec > 0);
  // Buttons have no value; everything else does.
  client.entries.forEach((e, id) => assert.equal(client.values.has(id), e.kind !== Kind.BUTTON, e.name));
});

test('client: works at the 20-byte minimum payload', async () => {
  const { sim, robot, client } = setup({ robotOpts: { maxPayload: Limits.MIN_PAYLOAD } });
  client.start();
  await runUntil(sim, robot, () => client.state === DashState.READY);
  assert.equal(client.entries.length, robot.entries.length);
});

test('client: a lost schema part is noticed and the schema is requested again', async () => {
  let dropped = 0;
  const { sim, robot, client } = setup({
    filter: (b) => {
      if (b[0] === MsgOut.SCHEMA_ENTRY && b[2] === 4 && dropped === 0) { dropped++; return false; }
      return true;
    },
  });
  client.start();
  await runUntil(sim, robot, () => client.state === DashState.READY);
  assert.equal(dropped, 1);
  assert.equal(client.entries.filter(Boolean).length, robot.entries.length, 'no holes in the list');
  assert.ok(client.link.gaps >= 1, 'the drop shows up as a gap');
});

test('client: a corrupted schema entry fails the hash check and is fetched again', async () => {
  // Flip one byte inside entry 3's name, once. Every part still arrives, so only the
  // schema hash can notice.
  let corrupted = 0;
  const sim = new Sim();
  const robot = new FakeRobot({ now: sim.now, schedule: sim.schedule, random: () => 0.5 });
  const queue = new BleWriteQueue();
  const client = new DashClient({ now: sim.now, write: (bytes, o) => queue.command(() => robot.write(bytes, o)) });
  robot.onNotify = (bytes) => {
    if (bytes[0] === MsgOut.SCHEMA_ENTRY && bytes[2] === 3 && !corrupted) {
      corrupted++;
      bytes = Uint8Array.from(bytes);
      bytes[6 + 22] ^= 0x01; // body offset 22 = first byte of the name
    }
    client.handle(bytes);
  };
  sim.onStep = () => client.tick();
  robot.connect();
  const states = [];
  client.onChange((c) => states.push(c.state));
  client.start();
  await runUntil(sim, robot, () => client.state === DashState.READY);
  assert.equal(corrupted, 1);
  assert.equal(client.entries[3].name, robot.entries[3].name, 'the good copy was used');
  assert.equal(states.filter((s) => s === DashState.READY).length, 1, 'never READY with the bad copy');
});

test('client: a lost SCHEMA_END is recovered by the stall timeout', async () => {
  let dropped = false;
  const { sim, robot, client } = setup({
    filter: (b) => (b[0] === MsgOut.SCHEMA_END && !dropped ? ((dropped = true), false) : true),
  });
  client.start();
  const ms = await runUntil(sim, robot, () => client.state === DashState.READY);
  assert.ok(ms >= 3000, 'waited for the stall timeout');
});

test('client: robot that never answers -> NO_REPLY with a helpful message; recovers later', async () => {
  const { sim, robot, client } = setup();
  robot.updateStalled = true;
  client.start();
  await runUntil(sim, robot, () => client.state === DashState.NO_REPLY);
  assert.match(client.message, /Dash\.update\(\)/);
  robot.updateStalled = false;
  await runUntil(sim, robot, () => client.state === DashState.READY);
});

test('client: robot with a newer protocol -> TOO_NEW, nothing else processed', async () => {
  const sim = new Sim();
  const client = new DashClient({ now: sim.now, write: () => Promise.resolve() });
  client.start();
  client.handle(encodeOut({ type: MsgOut.HELLO, seq: 0, version: 2, entryCount: 1, schemaHash: 1, maxPayload: 100, flags: 0 }));
  assert.equal(client.state, DashState.TOO_NEW);
  assert.match(client.message, /newer/);
  client.handle(encodeOut({ type: MsgOut.SCHEMA_END, seq: 1, schemaHash: 1 }));
  assert.equal(client.state, DashState.TOO_NEW);
});

test('client: disconnect keeps values but marks them stale; silence also means not live', async () => {
  const { sim, robot, client } = setup();
  client.start();
  await runUntil(sim, robot, () => client.state === DashState.READY);
  await sim.advance(1000, robot);
  assert.ok(client.isLive);
  // Robot goes quiet without a disconnect event (e.g. out of range).
  robot.stop();
  robot.disconnect();
  await sim.advance(2000);
  assert.equal(client.isLive, false, 'silent for 2 s');
  client.stop();
  assert.equal(client.state, DashState.STALE);
  assert.ok(client.values.size > 0, 'old values kept for display');
});

test('client: graph history is trimmed to the window', async () => {
  const { sim, robot, client } = setup({ clientOpts: { historySeconds: 5 } });
  client.start();
  await runUntil(sim, robot, () => client.state === DashState.READY);
  await sim.advance(12000, robot);
  const sine = client.entries.findIndex((e) => e.name === 'Sine 1 Hz');
  const h = client.values.get(sine).history;
  assert.ok(h.t.at(-1) - h.t[0] <= 5.01, `span ${h.t.at(-1) - h.t[0]}`);
  assert.ok(h.t.length <= 5 * 20 + 2);
});

test('client + queue: gamepad every 100 ms alongside the dashboard never overlaps a write', async () => {
  const { sim, robot, queue, client } = setup({ robotOpts: { latencyMs: 30, jitterMs: 20 } });
  client.start();
  let pads = 0;
  const failures = [];
  for (let t = 0; t < 5000; t += 100) {
    queue.gamepad(() => robot.write(encodeIn({ type: MsgIn.REQUEST_VALUES, seq: 0 }), { withResponse: false }))
      .then(() => pads++, (e) => failures.push(e.message));
    await sim.advance(100, robot);
  }
  assert.equal(client.state, DashState.READY);
  assert.deepEqual(failures, [], 'no "GATT operation already in progress"');
  assert.equal(queue.stats.failures, 0);
  assert.ok(pads >= 45, `gamepad packets sent: ${pads}`);
});

// ---- Enable / Disable (PRD §7, task 2.2) ---------------------------------------------

async function ready(opts) {
  const s = setup(opts);
  s.client.start();
  await runUntil(s.sim, s.robot, () => s.client.state === DashState.READY);
  await s.sim.advance(600, s.robot);
  return s;
}

test('enable: starts disabled; heartbeat flows while attached; enable is confirmed by the robot', async () => {
  const { sim, robot, client } = await ready();
  assert.equal(client.enableState, EnableState.DISABLED);
  assert.equal(robot.enabled, false);
  // Heartbeat runs (disabled) as soon as the dashboard is attached: ~10/s.
  const before = robot._control.counter;
  await sim.advance(1000, robot);
  assert.ok(((robot._control.counter - before) & 0xff) >= 9, 'about 10 heartbeats per second');
  assert.equal(client.setEnabled(true), true);
  assert.equal(client.enableState, EnableState.ENABLING, 'not ENABLED until the robot says so');
  await runUntil(sim, robot, () => client.enableState === EnableState.ENABLED, 1000);
  assert.equal(robot.enabled, true);
  // Stays enabled while the page keeps ticking.
  await sim.advance(3000, robot);
  assert.equal(client.enableState, EnableState.ENABLED);
  assert.equal(robot.enabled, true);
});

test('enable: disabling reaches the robot right away, and the banner follows the robot', async () => {
  const { sim, robot, client } = await ready();
  client.setEnabled(true);
  await runUntil(sim, robot, () => client.enableState === EnableState.ENABLED, 1000);
  // Press "disable" just after a regular heartbeat went out, so waiting for the next one
  // would take ~100 ms. One-way delay is ~20 ms (fake robot defaults).
  while (client._lastHbAt !== sim.t) await sim.advance(10, robot);
  client.setEnabled(false, 'Spacebar');
  assert.equal(client.disableReason, 'Spacebar');
  assert.equal(client.enableState, EnableState.DISABLING, 'robot still says enabled until STATUS');
  let ms = 0;
  while (robot.enabled && ms < 1000) { await sim.advance(10, robot); ms += 10; }
  assert.ok(ms <= 40, `robot disabled after ${ms} ms (sent immediately, not on the next heartbeat)`);
  await runUntil(sim, robot, () => client.enableState === EnableState.DISABLED, 1000);
});

test('enable: refused before the dashboard is live', async () => {
  const { client } = setup();
  assert.equal(client.setEnabled(true), false);
  client.start();
  assert.equal(client.setEnabled(true), false, 'still loading');
  assert.equal(client.enableWanted, false);
});

test('enable: a paused page (no ticks) is disabled on the robot and does NOT re-enable when it wakes', async () => {
  const { sim, robot, client } = await ready();
  client.setEnabled(true);
  await runUntil(sim, robot, () => robot.enabled, 1000);
  // Hidden tab: requestAnimationFrame stops, so the page stops calling tick().
  sim.onStep = null;
  await sim.advance(1500, robot);
  assert.equal(robot.enabled, false, 'robot timed out on its own');
  // Page comes back.
  sim.onStep = () => client.tick();
  await sim.advance(1000, robot);
  assert.equal(client.enableWanted, false);
  assert.match(client.disableReason, /paused/);
  assert.equal(robot.enabled, false, 'no surprise re-enable');
});

test('enable: disconnect drops enable; a new connection starts disabled', async () => {
  const { sim, robot, client } = await ready();
  client.setEnabled(true);
  await runUntil(sim, robot, () => robot.enabled, 1000);
  client.stop();
  assert.equal(client.enableWanted, false);
  client.start();
  await runUntil(sim, robot, () => client.state === DashState.READY);
  await sim.advance(1000, robot);
  assert.equal(client.enableState, EnableState.DISABLED);
  assert.equal(robot.enabled, false);
});

test('enable: robot data stopping drops enable', async () => {
  const { sim, robot, client } = await ready();
  client.setEnabled(true);
  await runUntil(sim, robot, () => robot.enabled, 1000);
  robot.stop();                     // robot goes silent (e.g. out of range), no disconnect event
  await sim.advance(2000);
  assert.equal(client.enableWanted, false);
  assert.match(client.disableReason, /No data/);
});

test('enable: gives up if the robot never confirms', async () => {
  // Every CONTROL is lost on the way, so the robot never enables.
  const { sim, robot, client } = await ready();
  const realWrite = robot.write.bind(robot);
  robot.write = (bytes, o) => (bytes[0] === MsgIn.CONTROL ? Promise.resolve() : realWrite(bytes, o));
  client.setEnabled(true);
  await sim.advance(1000, robot);
  assert.equal(client.enableWanted, true, 'still waiting within the grace time');
  await sim.advance(1000, robot);
  assert.equal(client.enableWanted, false);
  assert.match(client.disableReason, /didn't stay enabled/);
});

test('enable: round-trip delay is measured from the STATUS heartbeat echo', async () => {
  const { sim, robot, client } = await ready({ robotOpts: { latencyMs: 40, jitterMs: 0 } });
  await sim.advance(3000, robot);
  // 40 ms each way, plus up to one robot loop / client tick of slack.
  assert.ok(client.link.rttMs >= 75 && client.link.rttMs <= 120, `rtt ${client.link.rttMs}`);
});
