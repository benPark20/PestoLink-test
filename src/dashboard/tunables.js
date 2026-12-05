// Tunable and button state for the dashboard (PRD §6.2). No DOM here, so it's unit-tested
// with the fake robot (tunables.test.js); widgets.js only draws what these models say.
//
// The rule that matters most: NOTHING is sent until the field's own confirm button (or
// Enter) is pressed, and the field only shows "synced" (✓) after the robot's ACK.
//
// A TunableModel talks to the DashClient through:
//   client.sendSet(entryId, value, onResult) -> requestId   onResult({ ack } | { timeout: true })
//   client.robotEnabled, client.now()

import { Kind, ValueType, Flag, Status } from './protocol.js';

export const TuneState = Object.freeze({
  SYNCED: 'synced',       // robot has exactly this value              green ✓
  EDITED: 'edited',       // changed here, not sent                    yellow border, ↵
  SENDING: 'sending',     // waiting for the robot's ACK               locked, spinner
  CLAMPED: 'clamped',     // robot applied a different (clamped) value orange ⚠
  REJECTED: 'rejected',   // robot refused it                          red ✕ + reason
  NO_REPLY: 'no-reply',   // no ACK within ~1 s                        red ✕, click = retry
});

export const ButtonState = Object.freeze({
  IDLE: 'idle',
  PRESSING: 'pressing',   // waiting for the ACK
  DONE: 'done',           // robot ran it (shown briefly)
  REJECTED: 'rejected',
  NO_REPLY: 'no-reply',
});

// After an ACK, DATA that was built *before* the change can still arrive (the robot sends
// ACKs ahead of queued DATA). Ignore values that contradict the ACK for this long.
const ACK_SETTLE_MS = 300;
const BUTTON_DONE_MS = 1200;

const REJECT_TEXT = {
  [Status.REJECTED_ENABLED]: 'disable robot first',
  [Status.REJECTED_INVALID]: 'invalid',
  [Status.FAILED]: 'robot failed',
};

export function sameValue(entry, a, b) {
  if (a === undefined || b === undefined || a === null || b === null) return a === b;
  if (entry.valueType === ValueType.F32) return Math.fround(a) === Math.fround(b);
  return a === b;
}

// Text typed into a number field -> value in the entry's type, or null if it isn't one.
export function parseNumber(entry, text) {
  const t = String(text).trim();
  if (t === '' || !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t)) return null;
  const v = Number(t);
  if (!Number.isFinite(v)) return null;
  if (entry.valueType === ValueType.I32) return Number.isInteger(v) ? v : null;
  return v;
}

export class TunableModel {
  constructor(id, entry, client) {
    this.id = id;
    this.entry = entry;
    this.client = client;
    this.confirmed = undefined;   // the value the robot has (from ACK or DATA)
    this.draft = undefined;       // the value in the input
    this.draftValid = true;
    this.state = TuneState.SYNCED;
    this.message = '';            // tooltip / reason text
    this.robotNote = null;        // robot changed the value while you were editing
    this._pendingReq = null;
    this._settleUntil = -Infinity;
  }

  get disabledOnly() { return (this.entry.flags & Flag.DISABLED_ONLY) !== 0; }
  // 🔒: disabledOnly and the robot reports enabled. The robot would refuse a change anyway.
  get locked() { return this.disabledOnly && this.client.robotEnabled; }
  get known() { return this.confirmed !== undefined; }
  // Edited here but not (successfully) sent: counted in the header's "N unsent changes".
  get unsent() {
    return this.known && this.state !== TuneState.SENDING && this.draftValid && !sameValue(this.entry, this.draft, this.confirmed);
  }
  get changedFromCode() { return this.known && !sameValue(this.entry, this.confirmed, this.entry.default); }
  get canConfirm() { return this.unsent && !this.locked || (this.state === TuneState.NO_REPLY && this.draftValid); }

  // The input changed. `value` is the typed value, or null if the text isn't valid.
  edit(value) {
    if (this.state === TuneState.SENDING) return;
    this.draft = value;
    this.draftValid = value !== null && value !== undefined;
    this.message = '';
    if (this.draftValid && sameValue(this.entry, value, this.confirmed)) {
      this.state = TuneState.SYNCED;
      this.robotNote = null;
    } else {
      this.state = TuneState.EDITED;
    }
  }

  // Esc: put back the robot's value.
  revert() {
    if (this.state === TuneState.SENDING) return;
    this.draft = this.confirmed;
    this.draftValid = true;
    this.state = TuneState.SYNCED;
    this.message = '';
    this.robotNote = null;
  }

  // ↺: put the code value in the field. It still has to be confirmed like any edit.
  resetToCode() {
    this.edit(this.entry.default);
  }

  // The confirm button / Enter. Returns true if a SET was sent.
  confirm() {
    if (!this.canConfirm || this.locked) return false;
    this.state = TuneState.SENDING;
    this.message = '';
    this.robotNote = null;
    const req = this.client.sendSet(this.id, this.draft, (res) => this._onResult(req, res));
    this._pendingReq = req;
    return true;
  }

  _onResult(req, res) {
    if (req !== this._pendingReq) return;   // an older request; a newer one is in charge
    if (res.timeout) {
      if (this.state === TuneState.SENDING) {
        this.state = TuneState.NO_REPLY;
        this.message = 'No reply from the robot. Click to try again.';
      }
      return;                                // a late ACK can still arrive and fix it
    }
    const ack = res.ack;
    this._pendingReq = null;
    this.confirmed = ack.value;
    this._settleUntil = this.client.now() + ACK_SETTLE_MS;
    this.robotNote = null;
    switch (ack.status) {
      case Status.OK:
        this.draft = ack.value;
        this.draftValid = true;
        this.state = TuneState.SYNCED;
        this.message = '';
        break;
      case Status.CLAMPED:
        this.draft = ack.value;
        this.draftValid = true;
        this.state = TuneState.CLAMPED;
        this.message = `clamped to ${typeof ack.value === 'number' ? +ack.value.toPrecision(6) : ack.value}`;
        break;
      default:
        // Refused: keep what was typed so it can be sent again later.
        this.state = TuneState.REJECTED;
        this.message = REJECT_TEXT[ack.status] ?? 'refused';
        break;
    }
  }

  // A DATA value for this entry arrived.
  onRobotValue(v) {
    if (this.state === TuneState.SENDING) return;   // the ACK will say what happened
    if (sameValue(this.entry, v, this.confirmed)) return;
    if (this.client.now() < this._settleUntil) return; // stale DATA from before the ACK
    const wasKnown = this.known;
    this.confirmed = v;
    const editing = this.state === TuneState.EDITED || this.state === TuneState.REJECTED || this.state === TuneState.NO_REPLY;
    if (!wasKnown || !editing) {
      // Nobody is typing here: just show the robot's value.
      this.draft = v;
      this.draftValid = true;
      this.state = TuneState.SYNCED;
      this.message = '';
      return;
    }
    // Someone is typing: never overwrite it. Show a "robot: X" note instead.
    if (this.draftValid && sameValue(this.entry, this.draft, v)) {
      this.state = TuneState.SYNCED;
      this.robotNote = null;
    } else {
      this.robotNote = v;
    }
  }
}

// One request to the robot that gets an ACK: a dashboard button's PRESS, or Save / Clear.
// `send(onResult)` sends it and returns the request id.
export class ActionModel {
  constructor(client, send, failText = REJECT_TEXT) {
    this.client = client;
    this._send = send;
    this._failText = failText;
    this.state = ButtonState.IDLE;
    this.message = '';
    this._pendingReq = null;
    this._doneAt = 0;
  }

  get busy() { return this.state === ButtonState.PRESSING; }

  run() {
    if (this.busy) return false;
    this.state = ButtonState.PRESSING;
    this.message = '';
    const req = this._send((res) => this._onResult(req, res));
    this._pendingReq = req;
    return true;
  }

  _onResult(req, res) {
    if (req !== this._pendingReq) return;
    if (res.timeout) {
      if (this.state === ButtonState.PRESSING) {
        this.state = ButtonState.NO_REPLY;
        this.message = 'No reply from the robot.';
      }
      return;
    }
    this._pendingReq = null;
    if (res.ack.status === Status.OK) {
      this.state = ButtonState.DONE;
      this.message = '';
      this._doneAt = this.client.now();
    } else {
      this.state = ButtonState.REJECTED;
      this.message = this._failText[res.ack.status] ?? 'refused';
    }
  }

  // Called every frame: the ✓ after a press fades back to normal.
  tick() {
    if (this.state === ButtonState.DONE && this.client.now() - this._doneAt > BUTTON_DONE_MS) this.state = ButtonState.IDLE;
  }
}

export class ButtonModel extends ActionModel {
  constructor(id, entry, client) {
    super(client, (onResult) => client.press(id, onResult));
    this.id = id;
    this.entry = entry;
  }

  get disabledOnly() { return (this.entry.flags & Flag.DISABLED_ONLY) !== 0; }
  get locked() { return this.disabledOnly && this.client.robotEnabled; }

  // One press = one PRESS message (no confirm step for buttons).
  press() {
    if (this.locked) return false;
    return this.run();
  }
}

// Save to robot / Clear saved (PRD §8, W10).
export const SAVE_FAIL_TEXT = {
  [Status.FAILED]: "robot couldn't write its flash",
  [Status.REJECTED_INVALID]: "this robot's library can't save",
};

export function isTunableKind(kind) {
  return kind === Kind.TUNE_NUMBER || kind === Kind.CHOICE || kind === Kind.TOGGLE;
}
