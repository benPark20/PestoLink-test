// Dashboard client: the website's side of the PestoLink Dash protocol.
//
// It doesn't touch Bluetooth or the page directly:
//   - `write(bytes, { withResponse, lane })` sends to the robot (returns a promise).
//     `lane` is 'command' or 'control' for the shared BleWriteQueue.
//   - Call `handle(bytes)` with every Dash Out notification.
//   - Call `tick()` regularly (the page does ~10x a second); it checks timeouts.
// Enable/Disable (PRD §7): `setEnabled(on, reason)`, read `enableState` / `disableReason`.
// While attached, `tick()` sends the CONTROL heartbeat every 100 ms.
// The page reads `state`, `message`, `entries`, `values`, `status` and `link`, and can
// subscribe with `onChange(fn)` for state/schema changes (values change too often for
// events; the page polls them every frame).

import {
  PROTOCOL_VERSION, MsgIn, MsgOut, Kind, HelloFlag, ValuesSource, decodeOut, decodeSchemaBody, encodeIn, schemaHash,
  ProtocolError,
} from './protocol.js';
import { TunableModel, ButtonModel, isTunableKind } from './tunables.js';

const HELLO_TIMEOUT_MS = 2000;     // robot should answer REQUEST_SCHEMA well within this
const SCHEMA_STALL_MS = 3000;      // no schema progress for this long = ask again
const MAX_SCHEMA_TRIES = 3;
const SILENT_MS = 1500;            // STATUS comes twice a second; quieter than this = no data
const HEARTBEAT_MS = 100;          // CONTROL heartbeat period (PROTOCOL §6)
// If our own heartbeat couldn't go out for this long (tab hidden, page frozen), the robot has
// already disabled itself. Don't let it re-enable by surprise when the page wakes up.
const HEARTBEAT_GAP_MS = 400;
const ENABLE_CONFIRM_MS = 1500;    // robot must report "enabled" within this, or we give up
const RTT_KEEP = 10;               // round-trip samples kept; the minimum is shown
const ACK_TIMEOUT_MS = 1000;       // PRD §6.2 "No reply" after ~1 s
const ACK_FORGET_MS = 5000;        // a late ACK is still accepted until then

export const DashState = Object.freeze({
  IDLE: 'idle',             // not attached to a robot
  LOADING: 'loading',       // asked for the schema, waiting / receiving
  READY: 'ready',           // schema complete, values flowing
  NO_REPLY: 'no-reply',     // robot never answered (old sketch, or Dash.update() not called)
  TOO_NEW: 'too-new',       // robot speaks a newer protocol than this website
  SCHEMA_ERROR: 'schema-error', // schema kept arriving incomplete
  STALE: 'stale',           // disconnected; values shown are old
});

// What the Enable banner shows. The robot's own report (STATUS) decides "enabled".
export const EnableState = Object.freeze({
  DISABLED: 'disabled',     // we want disabled, robot agrees
  ENABLING: 'enabling',     // we want enabled, robot hasn't confirmed yet
  ENABLED: 'enabled',       // we want enabled, robot says enabled
  DISABLING: 'disabling',   // we want disabled, robot still says enabled (it will stop within 500 ms)
});

export class DashClient {
  /**
   * @param {object} opts
   * @param {(bytes: Uint8Array, o: {withResponse: boolean, lane: string}) => Promise} opts.write
   * @param {() => number} [opts.now] clock in ms
   * @param {number} [opts.historySeconds] how much graph history to keep
   */
  constructor({ write, now = () => performance.now(), wallClock = () => Date.now(), historySeconds = 60 }) {
    this.write = write;
    this.now = now;
    this.wallClock = wallClock;   // real date/time, sent with SAVE (the robot has no clock)
    this.historySeconds = historySeconds;
    this._listeners = new Set();
    this._seqIn = 0;
    this._reqId = 0;
    this._resetAll();
    this.state = DashState.IDLE;
    this.message = '';
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  // ---- lifecycle ------------------------------------------------------------

  start() {
    this._resetAll();
    this._tries = 0;
    this._setState(DashState.LOADING, 'Loading dashboard…');
    this._requestSchema();
  }

  // Disconnected: keep the last values on screen but mark everything stale (PRD W8).
  stop() {
    this._dropEnable('Disconnected');
    if (this.state === DashState.IDLE) return;
    this._setState(DashState.STALE, 'Disconnected: values are stale');
  }

  requestValues() {
    return this._send({ type: MsgIn.REQUEST_VALUES }).catch(() => {});
  }

  // True when values on screen are current.
  get isLive() {
    return this.state === DashState.READY && this.now() - this.link.lastAt < SILENT_MS;
  }

  // ---- enable / disable ---------------------------------------------------------

  // Enabling needs a loaded dashboard with live data, so the banner can show what the
  // robot itself reports.
  get canEnable() {
    return this.isLive;
  }

  // The robot's own view, from its latest STATUS (false if that's not current).
  get robotEnabled() {
    return this.isLive && !!this.status?.enabled;
  }

  get enableState() {
    const robot = this.robotEnabled;
    if (this.enableWanted) return robot ? EnableState.ENABLED : EnableState.ENABLING;
    return robot ? EnableState.DISABLING : EnableState.DISABLED;
  }

  // Returns false if enabling isn't possible right now. Disabling always works.
  // `reason` is shown next to the banner after an automatic disable (e.g. "Spacebar").
  setEnabled(on, reason = '') {
    if (on && !this.canEnable) return false;
    const changed = on !== this.enableWanted;
    this.enableWanted = on;
    this.disableReason = on ? '' : reason;
    if (on && changed) this._enableSince = this.now();
    this._robotDisagreeSince = null;
    if (this._heartbeatOn()) this._heartbeat();   // tell the robot now, don't wait for the next tick
    if (changed) this._emit();
    return true;
  }

  _dropEnable(reason) {
    if (this.enableWanted) this.setEnabled(false, reason);
  }

  _heartbeatOn() {
    return this.state !== DashState.IDLE && this.state !== DashState.STALE && this.state !== DashState.TOO_NEW;
  }

  _heartbeat() {
    const now = this.now();
    const counter = this._hbCounter;
    this._hbCounter = (this._hbCounter + 1) & 0xff;
    this._hbSentAt[counter] = now;
    this._lastHbAt = now;
    this._send({ type: MsgIn.CONTROL, enable: this.enableWanted, counter }, 'control').catch(() => {});
  }

  // Runs every tick: automatic disables, then the heartbeat if it's due.
  _enableTick(now) {
    if (!this._heartbeatOn()) return;
    if (this.enableWanted) {
      if (now - this._lastHbAt > HEARTBEAT_GAP_MS) {
        this._dropEnable('The page was paused (hidden tab or frozen), so the robot disabled itself.');
      } else if (!this.canEnable) {
        this._dropEnable('No data from the robot.');
      } else if (!this.robotEnabled) {
        this._robotDisagreeSince ??= now;
        if (now - Math.max(this._robotDisagreeSince, this._enableSince) > ENABLE_CONFIRM_MS) {
          this._dropEnable("The robot didn't stay enabled. Check its Bluetooth connection.");
        }
      } else {
        this._robotDisagreeSince = null;
      }
    }
    if (now - this._lastHbAt >= HEARTBEAT_MS) this._heartbeat();
  }

  tick() {
    const now = this.now();
    this._enableTick(now);
    this._ackTick(now);
    // msgs/s over the last second
    while (this._arrivals.length && now - this._arrivals[0] > 1000) this._arrivals.shift();
    this.link.msgsPerSec = this._arrivals.length;

    if (this.state === DashState.LOADING || this.state === DashState.NO_REPLY) {
      const waitingForHello = !this.hello;
      const limit = waitingForHello ? HELLO_TIMEOUT_MS : SCHEMA_STALL_MS;
      if (now - this._lastProgressAt > limit) {
        if (this._tries < MAX_SCHEMA_TRIES) {
          this._requestSchema();
        } else if (waitingForHello) {
          this._setState(DashState.NO_REPLY,
            'No reply from the robot. Is Dash.update() called in loop(), and is the robot running the new PestoLink library?');
          this._lastProgressAt = now; // keep listening; try again later
          this._tries = MAX_SCHEMA_TRIES - 1;
        } else {
          this._setState(DashState.SCHEMA_ERROR, 'The dashboard list kept arriving incomplete. Try reconnecting.');
        }
      }
    }
  }

  // ---- incoming ---------------------------------------------------------------

  handle(data) {
    const now = this.now();
    let m;
    try {
      m = decodeOut(data, (id) => this.entries[id]?.valueType);
    } catch (e) {
      if (e instanceof ProtocolError) {
        this.link.badMessages++;
        return;
      }
      throw e;
    }
    // Link health: arrivals and gaps in the robot's seq counter.
    this.link.total++;
    this.link.lastAt = now;
    this._arrivals.push(now);
    if (this._lastSeq !== null && m.seq !== ((this._lastSeq + 1) & 0xff)) this.link.gaps++;
    this._lastSeq = m.seq;

    if (this.state === DashState.TOO_NEW || this.state === DashState.STALE || this.state === DashState.IDLE) return;

    switch (m.type) {
      case MsgOut.HELLO: return this._onHello(m, now);
      case MsgOut.SCHEMA_ENTRY: return this._onSchemaEntry(m, now);
      case MsgOut.SCHEMA_END: return this._onSchemaEnd(m, now);
      case MsgOut.DATA: return this._onData(m, now);
      case MsgOut.STATUS: return this._onStatus(m, now);
      case MsgOut.ACK: return this._onAck(m);
      default: return undefined;
    }
  }

  _onHello(m, now) {
    this._lastProgressAt = now;
    if (m.version > PROTOCOL_VERSION) {
      this.hello = m;
      this._setState(DashState.TOO_NEW,
        `This robot uses a newer PestoLink dashboard (v${m.version}). Update the website to use it. Driving still works.`);
      return;
    }
    // A HELLO always starts a fresh schema (also after our own retries).
    this.hello = m;
    this.link.payload = m.maxPayload;
    this._parts = new Map();
    this._bodies = [];
    this._pendingEntries = [];
    this._schemaEnd = null;
    if (this.state !== DashState.LOADING) this._setState(DashState.LOADING, 'Loading dashboard…');
  }

  _onSchemaEntry(m, now) {
    if (!this.hello) return;
    this._lastProgressAt = now;
    const list = this._parts.get(m.entryId) ?? [];
    list[m.partIndex] = m.body;
    list.count = m.partCount;
    this._parts.set(m.entryId, list);
    if (list.filter(Boolean).length === m.partCount) {
      const body = Uint8Array.from(list.flatMap((p) => [...p]));
      try {
        this._pendingEntries[m.entryId] = decodeSchemaBody(body);
        this._bodies[m.entryId] = body;
      } catch {
        this.link.badMessages++;
      }
    }
  }

  _onSchemaEnd(m, now) {
    if (!this.hello) return;
    this._lastProgressAt = now;
    const n = this.hello.entryCount;
    const complete = this._bodies.filter(Boolean).length === n && this._bodies.length === n;
    if (complete && schemaHash(this._bodies) === this.hello.schemaHash && m.schemaHash === this.hello.schemaHash) {
      this.entries = this._pendingEntries;
      this.values = new Map();
      this._buildControls();
      this._timeBase = null;
      this._tries = 0;
      this._setState(DashState.READY, '');
    } else {
      // Something got lost on the way: ask for the whole list again.
      this._requestSchema();
    }
  }

  _onData(m, now) {
    if (this.state !== DashState.READY) return;
    // Graphs use the robot's own clock (seconds), so Bluetooth bunching doesn't distort them.
    if (this._timeBase === null) this._timeBase = m.robotTimeMs;
    const t = ((m.robotTimeMs - this._timeBase) >>> 0) / 1000;
    this.robotTime = Math.max(this.robotTime ?? 0, t);
    for (const it of m.items) {
      const e = this.entries[it.id];
      if (!e || it.value === undefined) continue;
      let v = this.values.get(it.id);
      if (!v) {
        v = { value: it.value, at: now, robotTime: t, count: 0, history: { t: [], v: [] } };
        this.values.set(it.id, v);
      }
      v.value = it.value;
      v.at = now;
      this.controls.get(it.id)?.onRobotValue?.(it.value);
      v.robotTime = t;
      v.count++;
      if (e.kind === Kind.GRAPH) {
        const h = v.history;
        h.t.push(t);
        h.v.push(typeof it.value === 'boolean' ? Number(it.value) : it.value);
        const cutoff = t - this.historySeconds;
        let drop = 0;
        while (drop < h.t.length && h.t[drop] < cutoff) drop++;
        if (drop) { h.t.splice(0, drop); h.v.splice(0, drop); }
      }
    }
    this.dataVersion++;
  }

  // ---- tunables and buttons (PRD §6.2) ------------------------------------------

  // One model per tunable/button, rebuilt whenever a new schema is accepted.
  _buildControls() {
    this.controls = new Map();
    this.entries.forEach((e, id) => {
      if (isTunableKind(e.kind)) this.controls.set(id, new TunableModel(id, e, this));
      else if (e.kind === Kind.BUTTON) this.controls.set(id, new ButtonModel(id, e, this));
    });
  }

  // ---- save to robot (PRD §8, W10) ------------------------------------------------

  // The robot's library can save (HELLO flag) and the link is live.
  get saveSupported() { return !!this.hello && (this.hello.flags & HelloFlag.SAVE_SUPPORTED) !== 0; }
  get canSave() { return this.isLive && this.saveSupported; }
  // From the robot's latest STATUS: ValuesSource.CODE / SAVED, and when they were saved.
  get valuesSource() { return this.status?.valuesSource ?? ValuesSource.CODE; }
  get savedTime() { return this.status?.savedTime ?? 0; }

  // Confirmed values that differ from the code values (shown next to "Code values").
  get changedFromCodeCount() {
    let n = 0;
    for (const c of this.controls.values()) if (c.changedFromCode) n++;
    return n;
  }

  saveToRobot(onResult) {
    const unixTime = Math.floor(this.wallClock() / 1000) >>> 0;
    return this._request({ type: MsgIn.SAVE, unixTime }, onResult);
  }

  clearSaved(onResult) {
    return this._request({ type: MsgIn.CLEAR_SAVED }, onResult);
  }

  // "N unsent changes" in the header.
  get unsentCount() {
    let n = 0;
    for (const c of this.controls.values()) if (c.unsent) n++;
    return n;
  }

  // Sends a SET. `onResult` gets { ack } or { timeout: true } (and later { ack } if a late
  // ACK still arrives). Returns the request id.
  sendSet(entryId, value, onResult) {
    const e = this.entries[entryId];
    return this._request({ type: MsgIn.SET, entryId, valueType: e.valueType, value }, onResult);
  }

  press(entryId, onResult) {
    return this._request({ type: MsgIn.PRESS, entryId }, onResult);
  }

  _request(msg, onResult) {
    const requestId = this._reqId;
    this._reqId = (this._reqId + 1) & 0xff;
    this._pending.set(requestId, { onResult, sentAt: this.now(), timedOut: false });
    this._send({ ...msg, requestId }).catch(() => {});   // a failed write shows up as "No reply"
    return requestId;
  }

  _onAck(m) {
    const p = this._pending.get(m.requestId);
    if (!p) return;
    this._pending.delete(m.requestId);
    p.onResult({ ack: m });
  }

  _ackTick(now) {
    for (const [id, p] of this._pending) {
      if (!p.timedOut && now - p.sentAt > ACK_TIMEOUT_MS) {
        p.timedOut = true;
        p.onResult({ timeout: true });
      }
      if (now - p.sentAt > ACK_FORGET_MS) this._pending.delete(id);
    }
    for (const c of this.controls.values()) c.tick?.();
  }

  _onStatus(m, now) {
    this.status = m;
    this.link.dropped = m.dropped;
    this.link.updateRate = m.updateRate;
    // Round trip: STATUS echoes the newest heartbeat counter the robot got. STATUS can be built
    // up to one heartbeat period after that heartbeat arrived, so take the minimum of recent samples.
    const sentAt = this._hbSentAt[m.lastHeartbeat];
    if (sentAt !== undefined && now - sentAt < 2000) {
      this._rttSamples.push(now - sentAt);
      if (this._rttSamples.length > RTT_KEEP) this._rttSamples.shift();
      this.link.rttMs = Math.min(...this._rttSamples);
    }
  }

  // ---- outgoing --------------------------------------------------------------

  _requestSchema() {
    this._tries++;
    this._lastProgressAt = this.now();
    this.hello = null;
    this._send({ type: MsgIn.REQUEST_SCHEMA, version: PROTOCOL_VERSION }).catch(() => {});
  }

  _send(msg, lane = 'command') {
    const bytes = encodeIn({ seq: this._seqIn++ & 0xff, ...msg });
    return this.write(bytes, { withResponse: lane === 'command', lane });
  }

  // ---- helpers ----------------------------------------------------------------

  _resetAll() {
    this.hello = null;
    this.entries = [];
    this.values = new Map();
    this.controls = new Map();
    this._pending = new Map();
    this.status = null;
    this.robotTime = 0;
    this.dataVersion = 0;
    this._parts = new Map();
    this._bodies = [];
    this._pendingEntries = [];
    this._schemaEnd = null;
    this._timeBase = null;
    this._tries = 0;
    this._lastProgressAt = this.now();
    this._lastSeq = null;
    this._arrivals = [];
    this.link = {
      total: 0, gaps: 0, badMessages: 0, msgsPerSec: 0, lastAt: -Infinity, dropped: 0, updateRate: null, payload: null,
      rttMs: null,
    };
    // Every connection starts disabled (PRD §7).
    this.enableWanted = false;
    this.disableReason = '';
    this._enableSince = 0;
    this._robotDisagreeSince = null;
    this._hbCounter = 0;
    this._hbSentAt = [];
    this._lastHbAt = -Infinity;
    this._rttSamples = [];
  }

  _setState(state, message) {
    this.state = state;
    this.message = message;
    this._emit();
  }

  _emit() {
    for (const fn of this._listeners) fn(this);
  }
}
