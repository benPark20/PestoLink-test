// Probe core: checks everything a robot sends on Dash Out and keeps link statistics.
// Used by dev/probe.html (hardware bring-up, PRD tasks 1.1 and 1.3). Not part of the
// real dashboard; dashClient.js (task 1.2) will do the real version of this.

import { MsgIn, MsgOut, Kind, decodeOut, decodeSchemaBody, encodeIn, schemaHash, ProtocolError } from '../protocol.js';

export class Probe {
  constructor(write, now = () => performance.now()) {
    this.write = write;       // (bytes, { withResponse }) => Promise
    this.now = now;
    this.reset();
  }

  reset() {
    this.startedAt = this.now();
    this.hello = null;
    this.schemaEnd = null;
    this.parts = new Map();
    this.bodies = [];
    this.entries = [];
    this.values = new Map();   // id -> { value, count, firstAt, lastAt, robotTime }
    this.status = null;
    this.statusCount = 0;
    this.counts = {};          // message type name -> count
    this.bytes = 0;
    this.msgs = 0;
    this.maxLen = 0;
    this.lastSeq = null;
    this.seqGaps = 0;
    this.errors = [];
    this.order = [];           // first ~40 message types, to check ordering
    this.recent = [];          // arrival times for msgs/s
    this.gapLog = [];          // { atS, expected, got, prevType, type }
    this.lastType = null;
    this.rtts = [];            // round-trip ms from REQUEST_VALUES to the 'Const' value
    this.pingAt = null;
  }

  // Round trip: ask for every value again and time how long the 'Const' entry (which
  // otherwise only arrives once a second) takes to come back.
  async ping() {
    if (this.pingAt !== null) return;
    const id = this.entries.findIndex((e) => e?.name === 'Const');
    if (id < 0) return;
    this.pingId = id;
    this.pingAt = this.now();
    try {
      await this.write(encodeIn({ type: MsgIn.REQUEST_VALUES, seq: this.seq++ & 0xff }), { withResponse: true });
    } catch {
      this.pingAt = null;
    }
    setTimeout(() => { this.pingAt = null; }, 2000);   // give up on lost replies
  }

  async requestSchema() {
    this.reset();
    this.seq = 0;
    await this.write(encodeIn({ type: MsgIn.REQUEST_SCHEMA, seq: this.seq++ & 0xff, version: 1 }), { withResponse: true });
  }

  async requestValues() {
    await this.write(encodeIn({ type: MsgIn.REQUEST_VALUES, seq: this.seq++ & 0xff }), { withResponse: true });
  }

  onNotify(bytes) {
    const t = this.now();
    this.msgs++;
    this.bytes += bytes.length;
    this.maxLen = Math.max(this.maxLen, bytes.length);
    this.recent.push(t);
    while (this.recent.length && t - this.recent[0] > 1000) this.recent.shift();
    if (bytes.length >= 2) {
      if (this.lastSeq !== null && bytes[1] !== ((this.lastSeq + 1) & 0xff)) {
        this.seqGaps++;
        if (this.gapLog.length < 50) {
          this.gapLog.push({
            atS: +((t - this.startedAt) / 1000).toFixed(3), expected: (this.lastSeq + 1) & 0xff, got: bytes[1],
            missing: (bytes[1] - this.lastSeq - 1 + 256) & 0xff, prevType: this.lastType, type: bytes[0],
          });
        }
      }
      this.lastSeq = bytes[1];
      this.lastType = bytes[0];
    }
    let m;
    try {
      m = decodeOut(bytes, (id) => this.entries[id]?.valueType);
    } catch (e) {
      this.errors.push(`${e instanceof ProtocolError ? 'ProtocolError' : 'Error'}: ${e.message} [${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ')}]`);
      return;
    }
    const name = Object.keys(MsgOut).find((k) => MsgOut[k] === m.type);
    this.counts[name] = (this.counts[name] ?? 0) + 1;
    if (this.order.length < 40) this.order.push(name);

    switch (m.type) {
      case MsgOut.HELLO:
        this.hello = m;
        break;
      case MsgOut.SCHEMA_ENTRY: {
        const list = this.parts.get(m.entryId) ?? [];
        list[m.partIndex] = m.body;
        this.parts.set(m.entryId, list);
        if (list.filter(Boolean).length === m.partCount) {
          const body = Uint8Array.from(list.flatMap((p) => [...p]));
          this.bodies[m.entryId] = body;
          try {
            this.entries[m.entryId] = decodeSchemaBody(body);
          } catch (e) {
            this.errors.push(`entry ${m.entryId}: ${e.message}`);
          }
        }
        break;
      }
      case MsgOut.SCHEMA_END:
        this.schemaEnd = m;
        break;
      case MsgOut.DATA:
        if (this.pingAt !== null && m.items.some((it) => it.id === this.pingId)) {
          this.rtts.push(t - this.pingAt);
          this.pingAt = null;
        }
        for (const it of m.items) {
          if (!this.entries[it.id]) {
            this.errors.push(`DATA for entry ${it.id} before its schema`);
            continue;
          }
          const v = this.values.get(it.id) ?? { count: 0, firstAt: t };
          v.value = it.value;
          v.count++;
          v.lastAt = t;
          v.robotTime = m.robotTimeMs;
          this.values.set(it.id, v);
        }
        break;
      case MsgOut.STATUS:
        this.status = m;
        this.statusCount++;
        break;
      default:
        break;
    }
  }

  // Everything checkable, as plain data.
  report() {
    const t = this.now();
    const elapsed = (t - this.startedAt) / 1000;
    const expected = this.hello?.entryCount ?? 0;
    const received = this.entries.filter(Boolean).length;
    const ourHash = received === expected && expected ? schemaHash(this.bodies) : null;
    const checks = {
      helloFirst: this.order[0] === 'HELLO',
      allEntries: !!this.hello && received === expected,
      hashMatchesHello: ourHash !== null && ourHash === this.hello.schemaHash,
      hashMatchesEnd: !!this.schemaEnd && this.schemaEnd.schemaHash === this.hello?.schemaHash,
      noDataBeforeEnd: this.order.indexOf('DATA') === -1 || this.order.indexOf('DATA') > this.order.indexOf('SCHEMA_END'),
      noSeqGaps: this.seqGaps === 0,
      noErrors: this.errors.length === 0,
      fitsPayload: !this.hello || this.maxLen <= this.hello.maxPayload,
      statusArrives: this.statusCount > 0,
      allValuesSeen: this.entries.every((e, id) => !e || e.kind === Kind.BUTTON || this.values.has(id)),
    };
    return {
      elapsedS: +elapsed.toFixed(1),
      hello: this.hello,
      entries: this.entries.map((e, id) => {
        const v = this.values.get(id);
        const span = v && v.lastAt > v.firstAt ? (v.lastAt - v.firstAt) / 1000 : 0;
        return {
          id, name: e?.name, kind: Object.keys(Kind).find((k) => Kind[k] === e?.kind), group: e?.group,
          graph: e?.graph, units: e?.units, rateHz: e?.rateHz, varName: e?.varName, options: e?.options,
          min: e?.min, max: e?.max, step: e?.step, default: e?.default,
          value: v?.value, updates: v?.count ?? 0, measuredHz: span ? +((v.count - 1) / span).toFixed(1) : null,
        };
      }),
      status: this.status,
      link: {
        msgs: this.msgs, msgsPerSec: this.recent.length, bytes: this.bytes,
        avgBytesPerSec: elapsed ? Math.round(this.bytes / elapsed) : 0, maxMsgLen: this.maxLen,
        seqGaps: this.seqGaps, counts: this.counts, order: this.order.slice(0, 25),
      },
      checks,
      allChecksPass: Object.values(checks).every(Boolean),
      gapLog: this.gapLog,
      rtt: summarize(this.rtts),
      errors: this.errors.slice(0, 20),
    };
  }
}

function summarize(xs) {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  const q = (p) => +v[Math.min(v.length - 1, Math.floor(p * v.length))].toFixed(1);
  return { n: v.length, min: q(0), median: q(0.5), p90: q(0.9), max: q(1) };
}
