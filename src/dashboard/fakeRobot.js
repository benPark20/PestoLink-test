// Fake robot: pretends to be a NoU3 running PestoLink with a dashboard, so the website's
// dashboard can be built and tested without hardware (PRD W12, opened with ?fakerobot=1).
//
// It follows the same rules as the real robot library (PROTOCOL.md §4–§7):
//   - Sends nothing on Dash Out until the website sends REQUEST_SCHEMA.
//   - Incoming writes are only *queued*; they are applied on the next tick(), which plays
//     the role of the robot's loop() calling Dash.update(). ACKs come after applying.
//   - Values are clamped on the "robot", disabledOnly is enforced, enable needs a CONTROL
//     heartbeat within the last 500 ms. CONTROL is the one exception to "only queued": like
//     the real library, it's recorded the moment it arrives, so enable works and times out
//     on time even if Dash.update() is stalled.
//   - Saved values survive reboot() but are erased by reboot({ newUpload: true }).
//   - Like Chrome's Web Bluetooth, only one write may be in flight at a time.
//
// It talks through the same small "transport" shape the dashboard client will use for
// real Bluetooth:
//   transport.write(bytes, { withResponse }) -> Promise   (website -> robot, Dash In)
//   transport.onNotify = (bytes) => { ... }                (robot -> website, Dash Out)
//
// Time is injectable so tests can run a simulated clock instead of waiting in real time.

import {
  PROTOCOL_VERSION, MsgOut, MsgIn, Kind, ValueType, Flag, HelloFlag, Status, ValuesSource, ROBOT_ENTRY_ID,
  Limits, encodeValue, encodeSchemaBody, encodeSchemaEntryParts, schemaHash, encodeOut, decodeIn,
  kindHasValue, kindIsTunable, ProtocolError,
} from './protocol.js';

const HEARTBEAT_TIMEOUT_MS = 500;   // PRD §7
const KEEPALIVE_MS = 1000;          // unchanged values are re-sent about once a second (§5.4)
const TUNABLE_CHECK_HZ = 5;         // tunables are checked for robot-side changes at 5 Hz
const STATUS_PERIOD_MS = 500;       // STATUS twice a second (§5.6)
const DATA_QUEUE_MAX = 16;          // DATA messages waiting to send; more are dropped (§7)

// The simulated robot's dashboard, written the way robot code would register it.
// `get`/`set` stand in for the C++ variable pointers.
function buildEntries(sim) {
  const s = sim.state;
  return [
    // --- Shooter tab: a flywheel that follows its setpoint at a speed set by kP.
    { kind: Kind.GRAPH, valueType: ValueType.F32, rateHz: 20, name: 'Shooter RPM', units: 'rpm', group: 'Shooter', graph: 'Shooter', get: () => s.rpm },
    { kind: Kind.GRAPH, valueType: ValueType.F32, rateHz: 20, name: 'Shooter setpoint', units: 'rpm', group: 'Shooter', graph: 'Shooter', get: () => (sim.enabled ? s.shooterTarget : 0) },
    { kind: Kind.INDICATOR, valueType: ValueType.BOOL, rateHz: 10, name: 'At speed', group: 'Shooter', get: () => sim.enabled && Math.abs(s.rpm - s.shooterTarget) < 100 },
    { kind: Kind.INDICATOR, valueType: ValueType.BOOL, rateHz: 10, name: 'Note loaded', group: 'Shooter', get: () => s.noteLoaded },
    { kind: Kind.TUNE_NUMBER, valueType: ValueType.F32, flags: Flag.HAS_VAR_NAME, min: 0, max: 1, step: 0.001, default: 0.42, name: 'Shooter kP', group: 'Shooter', varName: 'Config::shooterKp', get: () => s.shooterKp, set: (v) => { s.shooterKp = v; } },
    { kind: Kind.TUNE_NUMBER, valueType: ValueType.F32, flags: Flag.HAS_VAR_NAME, min: 0, max: 5000, step: 50, default: 3000, name: 'Shooter target', units: 'rpm', group: 'Shooter', varName: 'Config::shooterTarget', get: () => s.shooterTarget, set: (v) => { s.shooterTarget = v; } },
    // The robot code itself changes a tunable here, to exercise the "robot: X" note (PRD §6.2).
    { kind: Kind.BUTTON, valueType: ValueType.BOOL, name: 'Robot bumps target +100', group: 'Shooter', press: () => { s.shooterTarget = Math.min(5000, s.shooterTarget + 100); } },

    // --- Drive tab.
    { kind: Kind.READOUT, valueType: ValueType.F32, rateHz: 10, name: 'Heading', units: 'deg', group: 'Drive', get: () => s.heading },
    { kind: Kind.TUNE_NUMBER, valueType: ValueType.F32, flags: Flag.HAS_VAR_NAME | Flag.DISABLED_ONLY, min: 0, max: 1, step: 0.05, default: 0.8, name: 'Drive scale', group: 'Drive', varName: 'Config::driveScale', get: () => s.driveScale, set: (v) => { s.driveScale = v; } },
    { kind: Kind.TOGGLE, valueType: ValueType.BOOL, flags: Flag.HAS_VAR_NAME, default: true, name: 'Field centric', group: 'Drive', varName: 'Config::fieldCentric', get: () => s.fieldCentric, set: (v) => { s.fieldCentric = v; } },
    { kind: Kind.BUTTON, valueType: ValueType.BOOL, name: 'Zero gyro', group: 'Drive', press: () => { s.heading = 0; } },

    // --- Auto tab.
    { kind: Kind.CHOICE, valueType: ValueType.I32, flags: Flag.HAS_VAR_NAME | Flag.DISABLED_ONLY, min: 0, max: 2, step: 1, default: 0, name: 'Auto', group: 'Auto', varName: 'Config::autoMode', options: ['None', '2 Piece', 'Center'], get: () => s.autoMode, set: (v) => { s.autoMode = v; } },

    // --- Other tab (no group): plain test signals.
    { kind: Kind.GRAPH, valueType: ValueType.F32, rateHz: 2, name: 'Battery', units: 'V', get: () => s.battery },
    { kind: Kind.GRAPH, valueType: ValueType.F32, rateHz: 20, name: 'Sine 1 Hz', get: () => Math.sin(2 * Math.PI * sim.now() / 1000) },
    // No graph name on 'Sine 1 Hz', so this joins its plot by using its entry name.
    { kind: Kind.GRAPH, valueType: ValueType.F32, rateHz: 10, name: 'Cosine 0.5 Hz', graph: 'Sine 1 Hz', get: () => Math.cos(Math.PI * sim.now() / 1000) },
    { kind: Kind.READOUT, valueType: ValueType.I32, rateHz: 5, name: 'Loop count', get: () => s.loops | 0 },
    { kind: Kind.READOUT, valueType: ValueType.I32, rateHz: 5, name: 'Robot state', options: ['Disabled', 'Enabled'], get: () => (sim.enabled ? 1 : 0) },
    { kind: Kind.INDICATOR, valueType: ValueType.BOOL, rateHz: 10, name: 'Enabled (robot view)', get: () => sim.enabled },
    { kind: Kind.TUNE_NUMBER, valueType: ValueType.I32, min: -10, max: 10, step: 1, default: 0, name: 'Untracked int', get: () => s.untracked, set: (v) => { s.untracked = v; } },
    { kind: Kind.BUTTON, valueType: ValueType.BOOL, flags: Flag.DISABLED_ONLY, name: 'Swap battery', press: () => { s.battery = 8.2; } },
  ];
}

export class FakeRobot {
  /**
   * @param {object} [opts]
   * @param {string} [opts.name]        robot name (what the website would show)
   * @param {number} [opts.maxPayload]  notification payload limit, MTU - 3 (default 244)
   * @param {number} [opts.latencyMs]   one-way Bluetooth delay (default 15)
   * @param {number} [opts.jitterMs]    random extra delay (default 10)
   * @param {number} [opts.maxMsgsPerSec] Dash Out bandwidth cap in messages/s (default 100)
   * @param {() => number} [opts.now]   clock in ms (default performance.now)
   * @param {(fn, ms) => void} [opts.schedule] delayed call (default setTimeout)
   * @param {() => number} [opts.random] 0..1 random source (default Math.random)
   * @param {object} [opts.flash]      object used as persistent storage across reboots
   */
  constructor(opts = {}) {
    this.name = opts.name ?? 'FakeRobot';
    this.maxPayload = opts.maxPayload ?? 244;
    this.latencyMs = opts.latencyMs ?? 15;
    this.jitterMs = opts.jitterMs ?? 10;
    this.maxMsgsPerSec = opts.maxMsgsPerSec ?? 100;
    this.now = opts.now ?? (() => performance.now());
    this.schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.random = opts.random ?? Math.random;
    this.flash = opts.flash ?? {};      // survives reboot(), like the ESP32's NVS
    this.programId = opts.programId ?? 'program-1';

    // Failure switches for testing the website's error handling.
    this.updateStalled = false;  // true = robot code stopped calling Dash.update()
    this.failSaves = false;      // true = SAVE / CLEAR_SAVED answer FAILED
    // false = act like an older library without save-to-flash (HELLO flag 0, SAVE refused)
    this.saveSupported = opts.saveSupported ?? true;

    this.onNotify = null;        // set by whoever plays the website
    this._timer = null;
    this.boot();
  }

  // ---- Lifecycle ---------------------------------------------------------

  // Power-on: code values, then saved values if they belong to this same program (PRD §8).
  boot() {
    this.state = {
      rpm: 0, heading: 0, battery: 8.2, noteLoaded: false, loops: 0,
      shooterKp: 0, shooterTarget: 0, driveScale: 0, fieldCentric: false, autoMode: 0, untracked: 0,
    };
    this.entries = buildEntries(this);
    // A C++ float can't hold 0.42 exactly; store what the robot really would (0.41999998).
    for (const e of this.entries) if (e.set) e.set(e.valueType === ValueType.F32 ? Math.fround(e.default) : e.default);
    this.bodies = this.entries.map((e) => encodeSchemaBody(e));
    this.hash = schemaHash(this.bodies);

    this.valuesSource = ValuesSource.CODE;
    this.savedTime = 0;
    if (this.flash.pestodash) {
      if (this.flash.pestodash.programId === this.programId) {
        // Same checks as the C++ library (PestoDashApply::decideLoad): matched by name, same
        // value type, clamped to the current min/max; NaN or a dropdown index that no longer
        // exists is skipped (the code value stays).
        for (const e of this.entries) {
          const saved = this.flash.pestodash.values[e.varName || e.name];
          if (!e.set || !kindIsTunable(e.kind) || !saved || saved.valueType !== e.valueType) continue;
          const v = saved.value;
          if (e.valueType === ValueType.F32 && !Number.isFinite(v)) continue;
          if (e.kind === Kind.CHOICE && (v < 0 || v >= e.options.length)) continue;
          e.set(this._clamp(e, v).value);
        }
        this.valuesSource = ValuesSource.SAVED;
        this.savedTime = this.flash.pestodash.savedTime;
      } else {
        delete this.flash.pestodash;    // new upload: code values win, saved ones are erased
      }
    }
    this.connected = false;
    this._resetLink();
    this._lastTickMs = this.now();
    this._noteToggleMs = this.now();
  }

  // Simulate pressing reset (same program) or uploading new code.
  reboot({ newUpload = false } = {}) {
    if (newUpload) this.programId = `program-${Date.now()}-${Math.floor(this.random() * 1e9)}`;
    this.boot();
  }

  // The website connected over Bluetooth. Nothing is sent until REQUEST_SCHEMA.
  connect() {
    this._resetLink();
    this.connected = true;
  }

  disconnect() {
    this.connected = false;
    this._resetLink();
  }

  // In the browser: run the robot loop on a timer. Tests call tick() directly instead.
  start(periodMs = 10) {
    this.stop();
    this._timer = setInterval(() => this.tick(), periodMs);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  get enabled() {
    return this.connected && this._control.enable && this.now() - this._control.atMs <= HEARTBEAT_TIMEOUT_MS;
  }

  _resetLink() {
    this._seq = 0;
    this._dashActive = false;               // becomes true on REQUEST_SCHEMA
    this._inbox = [];                       // Dash In messages waiting for Dash.update()
    this._priority = [];                    // HELLO/SCHEMA/ACK/STATUS: never dropped
    this._dataQueue = [];                   // DATA: dropped when full
    this._dropped = 0;
    this._tokens = 0;
    this._control = { enable: false, counter: 0, atMs: -Infinity };
    this._lastSent = new Map();             // entry id -> { atMs, raw }
    this._lastStatus = null;
    this._lastStatusMs = -Infinity;
    this._updateTimes = [];
    this._writeInFlight = false;
    this._lastDeliveryAt = 0;
    this._outbox = [];
  }

  // ---- Transport: the website side calls this --------------------------------

  // Website -> robot write. Resolves when Bluetooth would report the write done.
  write(bytes, { withResponse = true } = {}) {
    if (!this.connected) return Promise.reject(new Error('GATT Server is disconnected.'));
    if (this._writeInFlight) {
      // Exactly the failure Chrome gives when two writes overlap (see PROTOCOL.md §6.1).
      return Promise.reject(new Error('GATT operation already in progress.'));
    }
    const copy = Uint8Array.from(bytes);
    if (copy.length > Limits.DASH_IN_MAX) {
      return Promise.reject(new Error(`write of ${copy.length} bytes exceeds the Dash In size (${Limits.DASH_IN_MAX})`));
    }
    this._writeInFlight = true;
    const delay = withResponse ? 2 * this._delay() : this._delay();
    return new Promise((resolve) => {
      this.schedule(() => {
        this._writeInFlight = false;
        // The robot's Bluetooth task only copies the bytes; Dash.update() handles them.
        // Except CONTROL (the enable heartbeat), which it records on arrival (PROTOCOL §7).
        if (this.connected && !this._recordHeartbeat(copy)) this._inbox.push(copy);
        resolve();
      }, delay);
    });
  }

  // ---- The robot loop: one call = one pass of loop() with Dash.update() ---------

  tick() {
    const now = this.now();
    const dt = Math.min(0.1, Math.max(0, (now - this._lastTickMs) / 1000));
    this._lastTickMs = now;
    this._simulate(dt, now);
    if (!this.updateStalled) this._dashUpdate(now);
    this._sendFromQueues(dt);
  }

  // Robot physics: what the "robot code" does each loop.
  _simulate(dt, now) {
    const s = this.state;
    s.loops++;
    if (this.enabled) {
      // First-order response toward the setpoint; kP sets how fast. Plus a little ripple.
      s.rpm += (s.shooterTarget - s.rpm) * Math.min(1, s.shooterKp * 10 * dt);
      s.rpm += 15 * Math.sin(2 * Math.PI * 7 * now / 1000);
      s.heading = (s.heading + 45 * s.driveScale * dt) % 360;
      s.battery -= 0.02 * dt;
    } else {
      s.rpm *= Math.max(0, 1 - 2 * dt);          // coasts down while disabled
      s.battery -= 0.002 * dt;
    }
    if (s.battery < 6.8) s.battery = 8.2;
    if (now - this._noteToggleMs >= 3000) {
      s.noteLoaded = !s.noteLoaded;
      this._noteToggleMs = now;
    }
  }

  _dashUpdate(now) {
    this._updateTimes.push(now);
    while (this._updateTimes.length && now - this._updateTimes[0] > 1000) this._updateTimes.shift();
    if (!this.connected) return;

    // 1. Apply everything the website sent since last time, in order.
    const inbox = this._inbox;
    this._inbox = [];
    for (const bytes of inbox) this._handle(bytes, now);
    if (!this._dashActive) return;

    // 2. Queue values that are due (by rate) and changed, or due for keep-alive.
    const due = [];
    this.entries.forEach((e, id) => {
      if (!kindHasValue(e.kind)) return;
      const hz = kindIsTunable(e.kind) ? TUNABLE_CHECK_HZ : e.rateHz;
      const last = this._lastSent.get(id);
      if (last && now - last.atMs < 1000 / hz) return;
      const raw = encodeValue(e.valueType, this._read(e));
      const changed = !last || raw.some((b, i) => b !== last.raw[i]);
      if (changed || now - last.atMs >= KEEPALIVE_MS) {
        due.push({ id, valueType: e.valueType, value: this._read(e) });
        this._lastSent.set(id, { atMs: now, raw });
      }
    });
    this._queueData(now, due);

    // 3. STATUS when something important changed, otherwise twice a second.
    const status = this._statusFields();
    const key = `${status.enabled}|${status.valuesSource}|${status.savedTime}`;
    if (key !== this._lastStatus || now - this._lastStatusMs >= STATUS_PERIOD_MS) {
      this._lastStatus = key;
      this._lastStatusMs = now;
      this._queueStatus(encodeOut({ type: MsgOut.STATUS, seq: 0, ...status }));
    }
  }

  // Reads a variable the way the C++ library would: through the registered "pointer".
  _read(e) {
    const v = e.get();
    if (e.valueType === ValueType.BOOL) return !!v;
    if (e.valueType === ValueType.I32) return v | 0;
    return v;
  }

  _statusFields() {
    return {
      enabled: this.enabled,
      valuesSource: this.valuesSource,
      savedTime: this.savedTime,
      lastHeartbeat: this._control.counter,
      dropped: Math.min(this._dropped, 0xffff),
      updateRate: Math.min(this._updateTimes.length, 0xffff),
    };
  }

  // Mirrors PestoDashHeartbeat::State::onMessage() in the C++ library.
  _recordHeartbeat(bytes) {
    if (bytes.length < 4 || bytes[0] !== MsgIn.CONTROL) return false;
    this._control = { enable: bytes[2] === 1, counter: bytes[3], atMs: this.now() };
    return true;
  }

  _handle(bytes, now) {
    let msg;
    try {
      msg = decodeIn(bytes, (id) => this.entries[id]?.valueType);
    } catch (e) {
      if (e instanceof ProtocolError) return;   // the real robot ignores garbage too
      throw e;
    }
    switch (msg.type) {
      case MsgIn.REQUEST_SCHEMA:
        this._sendSchema(now);
        break;
      case MsgIn.REQUEST_VALUES:
        this._lastSent.clear();               // everything counts as "never sent"
        break;
      case MsgIn.SET:
        this._ack(msg.requestId, msg.entryId, ...this._applySet(msg));
        break;
      case MsgIn.PRESS:
        this._ack(msg.requestId, msg.entryId, this._applyPress(msg), ValueType.I32, 0);
        break;
      case MsgIn.SAVE:
        this._ack(msg.requestId, ROBOT_ENTRY_ID, this._save(msg.unixTime), ValueType.I32, 0);
        break;
      case MsgIn.CLEAR_SAVED:
        this._ack(msg.requestId, ROBOT_ENTRY_ID, this._clearSaved(), ValueType.I32, 0);
        break;
      default:
        break;
    }
  }

  _sendSchema(now) {
    // Start over: a repeated REQUEST_SCHEMA restarts the whole sequence (§4).
    this._dashActive = true;
    this._priority = [];
    this._dataQueue = [];
    this._lastSent.clear();
    this._lastStatus = null;
    const seq = () => 0; // real seq numbers are stamped when each message is sent
    this._queuePriority(encodeOut({
      type: MsgOut.HELLO, seq: 0, version: PROTOCOL_VERSION, entryCount: this.entries.length,
      schemaHash: this.hash, maxPayload: this.maxPayload, flags: this.saveSupported ? HelloFlag.SAVE_SUPPORTED : 0,
    }));
    this.bodies.forEach((body, id) => {
      for (const part of encodeSchemaEntryParts(id, body, this.maxPayload, seq)) this._queuePriority(part);
    });
    this._queuePriority(encodeOut({ type: MsgOut.SCHEMA_END, seq: 0, schemaHash: this.hash }));
    // STATUS and every value follow on this same update (lastSent was cleared).
  }

  _clamp(e, value) {
    if (e.valueType === ValueType.BOOL) return { value: !!value, clamped: false };
    let v = value;
    if (v < e.min) v = e.min;
    if (v > e.max) v = e.max;
    if (e.valueType === ValueType.F32) v = Math.fround(v);
    return { value: v, clamped: v !== (e.valueType === ValueType.F32 ? Math.fround(value) : value) };
  }

  // Returns [status, valueType, appliedValue] for the ACK.
  _applySet(msg) {
    const e = this.entries[msg.entryId];
    if (!e || !kindIsTunable(e.kind)) return [Status.REJECTED_INVALID, ValueType.I32, 0];
    if ((e.flags & Flag.DISABLED_ONLY) && this.enabled) return [Status.REJECTED_ENABLED, e.valueType, this._read(e)];
    let v = msg.value;
    if (e.valueType === ValueType.F32 && !Number.isFinite(v)) return [Status.REJECTED_INVALID, e.valueType, this._read(e)];
    if (e.kind === Kind.CHOICE && (v < 0 || v >= e.options.length)) return [Status.REJECTED_INVALID, e.valueType, this._read(e)];
    const c = this._clamp(e, v);
    e.set(c.value);
    return [c.clamped ? Status.CLAMPED : Status.OK, e.valueType, this._read(e)];
  }

  _applyPress(msg) {
    const e = this.entries[msg.entryId];
    if (!e || e.kind !== Kind.BUTTON) return Status.REJECTED_INVALID;
    if ((e.flags & Flag.DISABLED_ONLY) && this.enabled) return Status.REJECTED_ENABLED;
    e.press();
    return Status.OK;
  }

  _save(unixTime) {
    if (!this.saveSupported) return Status.REJECTED_INVALID;
    if (this.failSaves) return Status.FAILED;
    const values = {};
    for (const e of this.entries) {
      if (kindIsTunable(e.kind)) values[e.varName || e.name] = { valueType: e.valueType, value: this._read(e) };
    }
    this.flash.pestodash = { programId: this.programId, savedTime: unixTime, values };
    this.valuesSource = ValuesSource.SAVED;
    this.savedTime = unixTime;
    return Status.OK;
  }

  // Erases the saved values. The values running right now don't change; on the next
  // reboot the code values will be used. (The badge goes back to "Code values".)
  _clearSaved() {
    if (!this.saveSupported) return Status.REJECTED_INVALID;
    if (this.failSaves) return Status.FAILED;
    delete this.flash.pestodash;
    this.valuesSource = ValuesSource.CODE;
    this.savedTime = 0;
    return Status.OK;
  }

  _ack(requestId, entryId, status, valueType, value) {
    this._queuePriority(encodeOut({ type: MsgOut.ACK, seq: 0, requestId, entryId, status, valueType, value }));
  }

  // ---- Sending ----------------------------------------------------------------

  _queuePriority(bytes) {
    this._priority.push(bytes);
  }

  // At most one STATUS waits in the queue; a newer one replaces it (PROTOCOL.md §7).
  // Otherwise, on a slow link, STATUS messages pile up and delay ACKs behind them.
  _queueStatus(bytes) {
    const i = this._priority.findIndex((m) => m[0] === MsgOut.STATUS);
    if (i >= 0) this._priority[i] = bytes;
    else this._priority.push(bytes);
  }

  _queueData(now, items) {
    const perMsg = Math.floor((this.maxPayload - Limits.DATA_HEADER) / Limits.DATA_ITEM);
    for (let i = 0; i < items.length; i += perMsg) {
      if (this._dataQueue.length >= DATA_QUEUE_MAX) {
        this._dropped++;
        continue;
      }
      this._dataQueue.push(encodeOut({ type: MsgOut.DATA, seq: 0, robotTimeMs: Math.floor(now) >>> 0, items: items.slice(i, i + perMsg) }));
    }
  }

  // Sends queued messages within the bandwidth cap (a "token bucket": tokens refill at
  // maxMsgsPerSec, each message costs one). Priority messages always go first.
  _sendFromQueues(dt) {
    if (!this.connected) return;
    this._tokens = Math.min(this._tokens + dt * this.maxMsgsPerSec, Math.max(1, this.maxMsgsPerSec / 10));
    while (this._tokens >= 1 && (this._priority.length || this._dataQueue.length)) {
      const msg = this._priority.length ? this._priority.shift() : this._dataQueue.shift();
      this._tokens -= 1;
      this._notify(msg);
    }
  }

  _notify(bytes) {
    if (bytes.length > this.maxPayload) {
      // ArduinoBLE would silently cut this off; in the fake it's a bug, so be loud.
      throw new Error(`fake robot tried to send ${bytes.length} bytes, payload limit is ${this.maxPayload}`);
    }
    const out = Uint8Array.from(bytes);
    out[1] = this._seq;                     // stamp the seq at send time
    this._seq = (this._seq + 1) & 0xff;
    // Notifications arrive in order, so never deliver one before the previous one.
    // They wait in one ordered outbox: separate timers could swap two messages, because
    // browsers round timer delays to whole milliseconds.
    const at = Math.max(this.now() + this._delay(), this._lastDeliveryAt);
    this._lastDeliveryAt = at;
    this._outbox.push({ at, out });
    this.schedule(() => this._flushOutbox(), at - this.now());
  }

  _flushOutbox() {
    const now = this.now();
    while (this._outbox.length && this._outbox[0].at <= now + 0.5) {
      const { out } = this._outbox.shift();
      if (this.connected && this.onNotify) this.onNotify(out);
    }
  }

  _delay() {
    return this.latencyMs + this.random() * this.jitterMs;
  }
}
