// One queue for every Bluetooth write to the robot (PROTOCOL.md §6.1).
//
// Web Bluetooth allows only one operation at a time per device: starting a second write
// while one is in flight fails with "GATT operation already in progress". The gamepad
// packet (every 100 ms) and dashboard messages therefore take turns here.
//
// Three lanes, served in this order:
//   1. gamepad  - driving is never delayed by the dashboard. Only the newest unsent
//                 packet is kept: an older one that never got out is simply replaced.
//   2. control  - the enable heartbeat (Phase 2). Also newest-only.
//   3. commands - everything else, in order, each with its own promise.

export class BleWriteQueue {
  constructor() {
    this._gamepad = null;     // { run, resolve, reject }
    this._control = null;
    this._commands = [];
    this._busy = false;
    this._closed = false;
    this.stats = { writes: 0, failures: 0, gamepadReplaced: 0, controlReplaced: 0 };
  }

  // `run` is a function that starts the write and returns its promise, e.g.
  //   () => characteristic.writeValueWithoutResponse(bytes)
  gamepad(run) {
    return this._latest('_gamepad', 'gamepadReplaced', run);
  }

  control(run) {
    return this._latest('_control', 'controlReplaced', run);
  }

  command(run) {
    if (this._closed) return Promise.reject(new Error('BLE write queue is closed'));
    return new Promise((resolve, reject) => {
      this._commands.push({ run, resolve, reject });
      this._pump();
    });
  }

  // Drop everything waiting (e.g. on disconnect). The write in flight finishes on its own.
  close() {
    this._closed = true;
    const err = new Error('BLE write queue is closed');
    for (const job of [this._gamepad, this._control, ...this._commands]) job?.reject(err);
    this._gamepad = this._control = null;
    this._commands = [];
  }

  get pending() {
    return (this._gamepad ? 1 : 0) + (this._control ? 1 : 0) + this._commands.length;
  }

  _latest(slot, counter, run) {
    if (this._closed) return Promise.reject(new Error('BLE write queue is closed'));
    return new Promise((resolve, reject) => {
      const old = this[slot];
      if (old) {
        // The older packet never got out; the new one carries newer data. Treat the old
        // one as done (not failed): nothing useful is lost.
        this.stats[counter]++;
        old.resolve(false);
      }
      this[slot] = { run, resolve, reject };
      this._pump();
    });
  }

  _next() {
    if (this._gamepad) { const j = this._gamepad; this._gamepad = null; return j; }
    if (this._control) { const j = this._control; this._control = null; return j; }
    return this._commands.shift() ?? null;
  }

  async _pump() {
    if (this._busy) return;
    this._busy = true;
    try {
      for (let job = this._next(); job; job = this._next()) {
        try {
          await job.run();
          this.stats.writes++;
          job.resolve(true);
        } catch (e) {
          this.stats.failures++;
          job.reject(e);
        }
      }
    } finally {
      this._busy = false;
    }
  }
}
