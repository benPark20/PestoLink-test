// Test helper: a simulated clock and event queue (not a test file itself).
// `sim.advance(ms, robot)` runs the robot loop every `tickMs` and fires scheduled
// callbacks at their simulated times, so tests never wait in real time.

export class Sim {
  constructor() {
    this.t = 0;
    this.events = [];
    this.order = 0;
    this.now = () => this.t;
    this.schedule = (fn, ms) => this.events.push({ at: this.t + Math.max(0, ms), fn, order: this.order++ });
    this.onStep = null; // optional callback after every step (e.g. client.tick)
  }

  async advance(ms, robot, tickMs = 10) {
    const end = this.t + ms;
    while (this.t < end) {
      this.t = Math.min(end, this.t + tickMs);
      this._fireDue();
      robot?.tick();
      this._fireDue();
      this.onStep?.();
      // Let resolved promises (write completions, queue pumping) run.
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
  }

  _fireDue() {
    for (;;) {
      const due = this.events.filter((e) => e.at <= this.t).sort((a, b) => a.at - b.at || a.order - b.order);
      if (!due.length) return;
      const e = due[0];
      this.events.splice(this.events.indexOf(e), 1);
      e.fn();
    }
  }
}
