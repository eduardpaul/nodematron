// A clock for tests: setTimeout / setInterval / Date / performance.now run on virtual time, so
// "5 minutes later" takes microseconds and every run is the same. RxJS timers (debounceTime,
// timer…) use the same globals, so they follow too.
//
//   const clock = new FakeClock("2026-12-02T20:00:00+01:00").install();
//   await clock.advance(5 * 60e3);   // runs every timer due in those 5 minutes, in order,
//                                    // letting promises settle between them
//   clock.uninstall();
//
// Timers keep the causeStore context they were set in (real timers keep async context too).
import { causeStore } from "./bus.ts";

const real = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  setImmediate: globalThis.setImmediate,
  Date: globalThis.Date,
  perfNow: performance.now.bind(performance),
};
export const realTimers = real;

type T = {
  id: number;
  at: number;
  fn: (...a: any[]) => any;
  args: any[];
  every?: number | undefined;
  cause: any;
};

class Handle {
  id: number;
  constructor(id: number) {
    this.id = id;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
  hasRef() {
    return true;
  }
  refresh() {
    return this;
  }
  [Symbol.toPrimitive]() {
    return this.id;
  }
}

export function parseDuration(d: number | string): number {
  if (typeof d === "number") return d;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|min|h|d)$/.exec(d.trim());
  if (!m)
    throw new Error(`duration "${d}": use a number of ms or e.g. "500ms", "30s", "5m", "2h", "1d"`);
  return +m[1]! * { ms: 1, s: 1000, m: 60e3, min: 60e3, h: 3600e3, d: 86400e3 }[m[2] as "ms"];
}

export class FakeClock {
  now: number;
  private mono0: number;
  private timers = new Map<number, T>();
  private nextId = 1;
  installed = false;
  /** Errors thrown by timer callbacks (they would be uncaught exceptions for real). */
  errors: any[] = [];

  constructor(start: number | string | Date = "2026-01-15T12:00:00Z") {
    this.now = typeof start === "number" ? start : new real.Date(start as any).getTime();
    if (!Number.isFinite(this.now)) throw new Error(`FakeClock: bad start time ${start}`);
    this.mono0 = this.now;
  }

  private add(fn: any, ms: any, args: any[], every?: number) {
    if (typeof fn !== "function") throw new TypeError("callback must be a function");
    const id = this.nextId++;
    const d = Math.max(0, Number(ms) || 0);
    this.timers.set(id, {
      id,
      at: this.now + d,
      fn,
      args,
      every: every !== undefined ? Math.max(1, d) : undefined,
      cause: causeStore.getStore(),
    });
    return new Handle(id);
  }
  private clear(h: any) {
    if (h !== undefined && h !== null) this.timers.delete(typeof h === "object" ? h.id : Number(h));
  }

  install() {
    if (this.installed) return this;
    const self = this;
    const g: any = globalThis;
    g.setTimeout = (fn: any, ms?: any, ...args: any[]) => self.add(fn, ms, args);
    g.clearTimeout = (h: any) => self.clear(h);
    g.setInterval = (fn: any, ms?: any, ...args: any[]) => self.add(fn, ms, args, Number(ms) || 0);
    g.clearInterval = (h: any) => self.clear(h);
    const RealDate = real.Date;
    class FakeDate extends RealDate {
      constructor(...a: any[]) {
        if (a.length === 0) super(self.now);
        else super(...(a as [any]));
      }
      static override now() {
        return self.now;
      }
    }
    g.Date = FakeDate;
    (performance as any).now = () => self.now - self.mono0;
    this.installed = true;
    return this;
  }

  uninstall() {
    if (!this.installed) return;
    const g: any = globalThis;
    g.setTimeout = real.setTimeout;
    g.clearTimeout = real.clearTimeout;
    g.setInterval = real.setInterval;
    g.clearInterval = real.clearInterval;
    g.Date = real.Date;
    (performance as any).now = real.perfNow;
    this.timers.clear();
    this.installed = false;
  }

  private runOne(t: T) {
    if (t.every !== undefined) t.at += t.every;
    else this.timers.delete(t.id);
    try {
      causeStore.run(t.cause, () => t.fn(...t.args));
    } catch (e) {
      this.errors.push(e);
    }
  }

  private due(limit: number): T | undefined {
    let best: T | undefined;
    for (const t of this.timers.values())
      if (t.at <= limit && (!best || t.at < best.at || (t.at === best.at && t.id < best.id)))
        best = t;
    return best;
  }

  /** Lets pending promises and I/O callbacks run, and the timers already due. */
  async settle() {
    for (let round = 0; round < 1000; round++) {
      for (let i = 0; i < 5; i++) await new Promise((r) => real.setImmediate(r));
      const t = this.due(this.now);
      if (!t) return;
      this.runOne(t);
    }
    throw new Error("FakeClock.settle: timers keep firing at the same instant (a 0 ms loop?)");
  }

  /** Moves time forward, running every timer due on the way, in order. */
  async advance(d: number | string) {
    const target = this.now + parseDuration(d);
    for (let guard = 0; guard < 1_000_000; guard++) {
      await this.settle();
      const t = this.due(target);
      if (!t) break;
      this.now = Math.max(this.now, t.at);
      this.runOne(t);
    }
    this.now = target;
    await this.settle();
  }

  /** Moves to a wall-clock time (ISO string or ms), running the timers on the way. */
  async advanceTo(when: number | string) {
    const at = typeof when === "number" ? when : new real.Date(when).getTime();
    if (at < this.now)
      throw new Error(`advanceTo: ${new real.Date(at).toISOString()} is in the past`);
    await this.advance(at - this.now);
  }

  /** The wall clock jumps (NTP, a wrong RTC) without time passing: timers stay where they were. */
  jump(ms: number) {
    this.now += ms;
    this.mono0 += ms;
    for (const t of this.timers.values()) t.at += ms; // they run on the monotonic clock
  }

  pending() {
    return [...this.timers.values()]
      .map((t) => ({ in: t.at - this.now, every: t.every }))
      .sort((a, b) => a.in - b.in);
  }
}
