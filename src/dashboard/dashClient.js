// Dashboard client: the website's side of the PestoLink Dash protocol.
//
// It doesn't touch Bluetooth or the page directly:
//   - `write(bytes, { withResponse, lane })` sends to the robot (returns a promise).
//     `lane` is 'command' or 'control' for the shared BleWriteQueue.
//   - Call `handle(bytes)` with every Dash Out notification.
//   - Call `tick()` regularly (the page does ~10x a second); it checks timeouts.
// The page reads `state`, `message`, `entries`, `values`, `status` and `link`, and can
// subscribe with `onChange(fn)` for state/schema changes (values change too often for
// events; the page polls them every frame).

import {
  PROTOCOL_VERSION, MsgIn, MsgOut, Kind, decodeOut, decodeSchemaBody, encodeIn, schemaHash, ProtocolError,
} from './protocol.js';

const HELLO_TIMEOUT_MS = 2000;     // robot should answer REQUEST_SCHEMA well within this
const SCHEMA_STALL_MS = 3000;      // no schema progress for this long = ask again
const MAX_SCHEMA_TRIES = 3;
const SILENT_MS = 1500;            // STATUS comes twice a second; quieter than this = no data

export const DashState = Object.freeze({
  IDLE: 'idle',             // not attached to a robot
  LOADING: 'loading',       // asked for the schema, waiting / receiving
  READY: 'ready',           // schema complete, values flowing
  NO_REPLY: 'no-reply',     // robot never answered (old sketch, or Dash.update() not called)
  TOO_NEW: 'too-new',       // robot speaks a newer protocol than this website
  SCHEMA_ERROR: 'schema-error', // schema kept arriving incomplete
  STALE: 'stale',           // disconnected; values shown are old
});

export class DashClient {
  /**
   * @param {object} opts
   * @param {(bytes: Uint8Array, o: {withResponse: boolean, lane: string}) => Promise} opts.write
   * @param {() => number} [opts.now] clock in ms
   * @param {number} [opts.historySeconds] how much graph history to keep
   */
  constructor({ write, now = () => performance.now(), historySeconds = 60 }) {
    this.write = write;
    this.now = now;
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

  tick() {
    const now = this.now();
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
      case MsgOut.STATUS: return this._onStatus(m);
      default: return undefined; // ACK: Phase 2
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

  _onStatus(m) {
    this.status = m;
    this.link.dropped = m.dropped;
    this.link.updateRate = m.updateRate;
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
    this.link = { total: 0, gaps: 0, badMessages: 0, msgsPerSec: 0, lastAt: -Infinity, dropped: 0, updateRate: null, payload: null };
  }

  _setState(state, message) {
    this.state = state;
    this.message = message;
    for (const fn of this._listeners) fn(this);
  }
}
