// Tests for tunables.js (PRD §6.2 confirm states) through the real DashClient and the fake robot.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sim } from './testing/sim.js';
import { FakeRobot } from './fakeRobot.js';
import { BleWriteQueue } from './bleWriteQueue.js';
import { DashClient, DashState } from './dashClient.js';
import { MsgIn, MsgOut, Status, ValueType, ValuesSource, encodeOut } from './protocol.js';
import { TuneState, ButtonState, parseNumber, ActionModel, SAVE_FAIL_TEXT } from './tunables.js';

async function ready(robotOpts = {}) {
  const sim = new Sim();
  const robot = new FakeRobot({ now: sim.now, schedule: sim.schedule, random: () => 0.5, ...robotOpts });
  const queue = new BleWriteQueue();
  const sets = [];   // every SET that actually reached the robot
  const client = new DashClient({
    now: sim.now,
    wallClock: () => 1796500000123 + sim.now(),
    write: (bytes, { withResponse, lane }) => {
      if (bytes[0] === MsgIn.SET) sets.push(Uint8Array.from(bytes));
      const run = () => robot.write(bytes, { withResponse });
      return lane === 'control' ? queue.control(run) : queue.command(run);
    },
  });
  robot.onNotify = (b) => client.handle(b);
  sim.onStep = () => client.tick();
  robot.connect();
  client.start();
  for (let t = 0; client.state !== DashState.READY; t += 50) {
    assert.ok(t < 30000, 'schema never loaded');
    await sim.advance(50, robot);
  }
  await sim.advance(600, robot);   // first DATA for every entry
  const model = (name) => client.controls.get(client.entries.findIndex((e) => e.name === name));
  const until = async (cond, maxMs = 3000) => {
    for (let t = 0; t <= maxMs; t += 10) {
      if (cond()) return t;
      await sim.advance(10, robot);
    }
    assert.fail('condition never became true');
  };
  return { sim, robot, client, sets, model, until };
}

test('nothing is sent until confirm; ✓ (SYNCED) only after the robot ACKs', async () => {
  const { sim, robot, client, sets, model, until } = await ready();
  const kp = model('Shooter kP');
  assert.equal(kp.state, TuneState.SYNCED);
  assert.equal(kp.confirmed, Math.fround(0.42));
  kp.edit(0.5);
  assert.equal(kp.state, TuneState.EDITED);
  assert.equal(client.unsentCount, 1);
  await sim.advance(1000, robot);
  assert.equal(sets.length, 0, 'editing alone sends nothing');
  assert.equal(robot.state.shooterKp, Math.fround(0.42));
  assert.equal(kp.confirm(), true);
  assert.equal(kp.state, TuneState.SENDING, 'not ✓ yet');
  assert.equal(client.unsentCount, 0);
  await until(() => kp.state !== TuneState.SENDING);
  assert.equal(kp.state, TuneState.SYNCED);
  assert.equal(sets.length, 1);
  assert.equal(robot.state.shooterKp, Math.fround(0.5));
  assert.equal(kp.confirmed, Math.fround(0.5));
});

test('out of range: robot clamps, field shows CLAMPED with the applied value', async () => {
  const { model, until } = await ready();
  const kp = model('Shooter kP');
  kp.edit(1.5);
  kp.confirm();
  await until(() => kp.state !== TuneState.SENDING);
  assert.equal(kp.state, TuneState.CLAMPED);
  assert.equal(kp.confirmed, 1);
  assert.equal(kp.draft, 1, 'input shows what the robot applied');
  assert.match(kp.message, /clamped to 1/);
});

test('disabledOnly: locked while enabled; a change that races the enable is REJECTED, typing kept', async () => {
  const { sim, robot, client, model, until } = await ready();
  const scale = model('Drive scale');
  client.setEnabled(true);
  await until(() => client.robotEnabled);
  assert.equal(scale.locked, true);
  scale.edit(0.5);
  assert.equal(scale.confirm(), false, 'locked: nothing sent');
  // Race: sent while disabled, but the robot is enabled by the time Dash.update() applies it.
  client.setEnabled(false);
  await until(() => !client.robotEnabled);
  robot.updateStalled = true;
  assert.equal(scale.confirm(), true);
  client.setEnabled(true);        // the fake (like the C++ library) records CONTROL on arrival
  await sim.advance(100, robot);
  robot.updateStalled = false;
  await until(() => scale.state !== TuneState.SENDING);
  assert.equal(scale.state, TuneState.REJECTED);
  assert.equal(scale.message, 'disable robot first');
  assert.equal(scale.draft, 0.5, 'typed value kept');
  assert.equal(robot.state.driveScale, Math.fround(0.8), 'robot unchanged');
  assert.equal(scale.unsent, true);
});

test('no ACK within ~1 s -> NO_REPLY; a late ACK still settles it', async () => {
  const { robot, model, until } = await ready();
  const kp = model('Shooter kP');
  robot.updateStalled = true;
  kp.edit(0.3);
  kp.confirm();
  const ms = await until(() => kp.state === TuneState.NO_REPLY);
  assert.ok(ms >= 950 && ms <= 1200, `no reply after ${ms} ms`);
  assert.match(kp.message, /No reply/);
  assert.equal(kp.canConfirm, true, 'click = retry');
  robot.updateStalled = false;     // Dash.update() runs again and applies the queued SET
  await until(() => kp.state === TuneState.SYNCED);
  assert.equal(robot.state.shooterKp, Math.fround(0.3));
});

test('Esc puts back the robot value; edits back to the same value are not "unsent"', async () => {
  const { client, model } = await ready();
  const kp = model('Shooter kP');
  kp.edit(0.9);
  kp.revert();
  assert.equal(kp.state, TuneState.SYNCED);
  assert.equal(kp.draft, kp.confirmed);
  kp.edit(0.42);
  assert.equal(kp.state, TuneState.SYNCED, 'same as the robot value');
  assert.equal(client.unsentCount, 0);
  kp.edit(null);   // text that isn't a number
  assert.equal(kp.state, TuneState.EDITED);
  assert.equal(kp.canConfirm, false);
});

test('robot changes a value: follows it when idle, shows "robot: X" (and keeps typing) while editing', async () => {
  const { sim, robot, model, until } = await ready();
  const target = model('Shooter target');
  const bump = model('Robot bumps target +100');
  // Idle: the field just follows.
  bump.press();
  await until(() => target.confirmed === 3100);
  assert.equal(target.draft, 3100);
  assert.equal(target.state, TuneState.SYNCED);
  // Editing: typing is never overwritten.
  target.edit(2500);
  bump.press();
  await until(() => target.confirmed === 3200);
  assert.equal(target.draft, 2500);
  assert.equal(target.state, TuneState.EDITED);
  assert.equal(target.robotNote, 3200);
  target.revert();
  assert.equal(target.draft, 3200, 'Esc goes to the robot\'s newest value');
  assert.equal(target.robotNote, null);
  await sim.advance(100, robot);
});

test('changed-from-code dot and ↺: reset goes through the confirm flow', async () => {
  const { sets, model, until } = await ready();
  const kp = model('Shooter kP');
  assert.equal(kp.changedFromCode, false);
  kp.edit(0.7);
  kp.confirm();
  await until(() => kp.state === TuneState.SYNCED);
  assert.equal(kp.changedFromCode, true);
  const before = sets.length;
  kp.resetToCode();
  assert.equal(kp.state, TuneState.EDITED, 'reset is only an edit');
  assert.equal(sets.length, before);
  kp.confirm();
  await until(() => kp.state === TuneState.SYNCED);
  assert.equal(kp.changedFromCode, false);
});

test('choice and toggle: valid values apply; a bad dropdown index is REJECTED as invalid', async () => {
  const { robot, model, until } = await ready();
  const auto = model('Auto');
  auto.edit(2);
  auto.confirm();
  await until(() => auto.state === TuneState.SYNCED);
  assert.equal(robot.state.autoMode, 2);
  auto.edit(7);
  auto.confirm();
  await until(() => auto.state !== TuneState.SENDING);
  assert.equal(auto.state, TuneState.REJECTED);
  assert.equal(auto.message, 'invalid');
  assert.equal(robot.state.autoMode, 2);
  const fc = model('Field centric');
  fc.edit(false);
  fc.confirm();
  await until(() => fc.state === TuneState.SYNCED);
  assert.equal(robot.state.fieldCentric, false);
});

test('buttons: press -> robot runs it -> DONE, then back to idle; disabledOnly locks while enabled', async () => {
  const { sim, robot, client, model, until } = await ready();
  const zero = model('Zero gyro');
  robot.state.heading = 123;
  assert.equal(zero.press(), true);
  assert.equal(zero.state, ButtonState.PRESSING);
  assert.equal(zero.press(), false, 'one press at a time');
  await until(() => zero.state === ButtonState.DONE);
  assert.ok(robot.state.heading < 1);
  await sim.advance(1500, robot);
  assert.equal(zero.state, ButtonState.IDLE);
  const swap = model('Swap battery');
  client.setEnabled(true);
  await until(() => client.robotEnabled);
  assert.equal(swap.locked, true);
  assert.equal(swap.press(), false);
});

test('no flicker back to the old value after an ACK, even with DATA queued behind it', async () => {
  const { sim, robot, model, until } = await ready({ latencyMs: 40, jitterMs: 30, maxMsgsPerSec: 30 });
  const target = model('Shooter target');
  for (const v of [1000, 2000, 1500, 4000]) {
    const old = target.confirmed;
    target.edit(v);
    target.confirm();
    await until(() => target.state === TuneState.SYNCED);
    let flicker = false;
    for (let t = 0; t < 1000; t += 10) {
      await sim.advance(10, robot);
      if (target.confirmed === old) flicker = true;
    }
    assert.equal(flicker, false, `flicked back to ${old} after setting ${v}`);
    assert.equal(target.confirmed, v);
  }
});

test('parseNumber: floats and ints', () => {
  const f = { valueType: 0 }, i = { valueType: 1 };
  assert.equal(parseNumber(f, ' .5 '), 0.5);
  assert.equal(parseNumber(f, '-1e-3'), -0.001);
  assert.equal(parseNumber(f, 'abc'), null);
  assert.equal(parseNumber(f, ''), null);
  assert.equal(parseNumber(f, '1.2.3'), null);
  assert.equal(parseNumber(i, '7'), 7);
  assert.equal(parseNumber(i, '1.5'), null);
  assert.equal(parseNumber(i, '-3'), -3);
});

test('ACK statuses map to the right state', async () => {
  // A unit check without the robot, for statuses the fake rarely produces.
  const { model } = await ready();
  const kp = model('Shooter kP');
  kp.edit(0.1);
  kp.confirm();
  kp._onResult(kp._pendingReq, { ack: { status: Status.REJECTED_INVALID, value: 0.42 } });
  assert.equal(kp.state, TuneState.REJECTED);
  assert.equal(kp.message, 'invalid');
});

// ---- Exact message orderings, injected by hand (the fake robot rarely produces them) ----

// Feeds the client a message as if the robot had sent it.
function inject(client, msg) {
  client.handle(encodeOut({ seq: 0, ...msg }));
}
const data = (id, value, valueType = ValueType.F32) =>
  ({ type: MsgOut.DATA, robotTimeMs: 1, items: [{ id, valueType, value }] });
const ack = (requestId, entryId, value, status = Status.OK) =>
  ({ type: MsgOut.ACK, requestId, entryId, status, valueType: ValueType.F32, value });

test('stale DATA from before the change, arriving right after the ACK, is ignored', async () => {
  const { sim, robot, client, model } = await ready();
  const kp = model('Shooter kP');
  robot.updateStalled = true;              // only hand-made messages matter here
  kp.edit(0.5);
  kp.confirm();
  inject(client, ack(kp._pendingReq, kp.id, 0.5));
  inject(client, data(kp.id, 0.42));       // built by the robot before it applied the SET
  assert.equal(kp.confirmed, Math.fround(0.5), 'no flicker back to 0.42');
  assert.equal(kp.state, TuneState.SYNCED);
  // Later, a real robot-side change is shown as usual.
  await sim.advance(400);
  inject(client, data(kp.id, 0.3));
  assert.equal(kp.confirmed, Math.fround(0.3));
});

test('a robot-side value while waiting for the ACK does not show ✓ early', async () => {
  const { robot, client, model } = await ready();
  const kp = model('Shooter kP');
  robot.updateStalled = true;
  kp.edit(0.5);
  kp.confirm();
  inject(client, data(kp.id, 0.33));
  assert.equal(kp.state, TuneState.SENDING);
  inject(client, ack(kp._pendingReq, kp.id, 0.5));
  assert.equal(kp.state, TuneState.SYNCED);
  assert.equal(kp.confirmed, Math.fround(0.5));
});

test('a late ACK for an older request is ignored once a newer one is pending', async () => {
  const { robot, client, model, until } = await ready();
  const kp = model('Shooter kP');
  robot.updateStalled = true;
  kp.edit(0.3);
  kp.confirm();
  const first = kp._pendingReq;
  await until(() => kp.state === TuneState.NO_REPLY);
  kp.edit(0.6);
  kp.confirm();
  assert.notEqual(kp._pendingReq, first);
  inject(client, ack(first, kp.id, 0.3));
  assert.equal(kp.state, TuneState.SENDING, 'still waiting for the newer request');
  assert.equal(kp.draft, 0.6);
});

// ---- Save to robot / Clear saved (PRD §8) ----

const saveOf = (client) => new ActionModel(client, (cb) => client.saveToRobot(cb), SAVE_FAIL_TEXT);
const clearOf = (client) => new ActionModel(client, (cb) => client.clearSaved(cb), SAVE_FAIL_TEXT);

test('save: robot stores its confirmed values with the date; badge source follows STATUS', async () => {
  const { robot, client, model, until } = await ready();
  assert.equal(client.saveSupported, true);
  assert.equal(client.canSave, true);
  assert.equal(client.valuesSource, ValuesSource.CODE);
  const kp = model('Shooter kP');
  kp.edit(0.7);
  kp.confirm();
  await until(() => kp.state === TuneState.SYNCED);
  assert.equal(client.changedFromCodeCount, 1);
  kp.edit(0.9);                     // typed but never sent: not saved
  const save = saveOf(client);
  save.run();
  assert.equal(save.busy, true);
  await until(() => save.state === ButtonState.DONE);
  await until(() => client.valuesSource === ValuesSource.SAVED);
  const sentAt = robot.flash.pestodash.savedTime;
  assert.ok(Math.abs(sentAt - 1796500000) < 120, `saved time ${sentAt}`);
  assert.equal(client.savedTime, sentAt);
  assert.equal(robot.flash.pestodash.values['Config::shooterKp'].value, Math.fround(0.7));
  robot.reboot();
  assert.equal(robot.state.shooterKp, Math.fround(0.7));
});

test('clear: saved values erased, running values unchanged, source back to code', async () => {
  const { robot, client, model, until } = await ready();
  const kp = model('Shooter kP');
  kp.edit(0.7);
  kp.confirm();
  await until(() => kp.state === TuneState.SYNCED);
  const save = saveOf(client);
  save.run();
  await until(() => client.valuesSource === ValuesSource.SAVED);
  const clear = clearOf(client);
  clear.run();
  await until(() => clear.state === ButtonState.DONE);
  await until(() => client.valuesSource === ValuesSource.CODE);
  assert.equal(client.savedTime, 0);
  assert.equal(robot.state.shooterKp, Math.fround(0.7), 'still running');
  assert.equal(client.changedFromCodeCount, 1, 'badge can say "1 changed, not saved"');
  assert.equal(robot.flash.pestodash, undefined);
});

test('save failures and no reply are reported', async () => {
  const { robot, client, until } = await ready();
  robot.failSaves = true;
  const save = saveOf(client);
  save.run();
  await until(() => save.state === ButtonState.REJECTED);
  assert.equal(save.message, "robot couldn't write its flash");
  assert.equal(client.valuesSource, ValuesSource.CODE);
  robot.failSaves = false;
  robot.updateStalled = true;
  save.run();
  await until(() => save.state === ButtonState.NO_REPLY);
  robot.updateStalled = false;
  await until(() => save.state === ButtonState.DONE);   // late ACK still lands
});

test('a robot with an older library: save not offered; if sent anyway, refused clearly', async () => {
  const { client, until } = await ready({ saveSupported: false });
  assert.equal(client.saveSupported, false);
  assert.equal(client.canSave, false);
  const save = saveOf(client);
  save.run();
  await until(() => save.state === ButtonState.REJECTED);
  assert.equal(save.message, "this robot's library can't save");
});
