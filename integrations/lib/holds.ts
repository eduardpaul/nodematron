// Holds: reasons with an end, instead of orders with a delay.
//
// Two rules that each say "on now, off in 5 min" fight over one device: whichever timer fires
// last wins, and a person still at the door is left in the dark. Here a rule never schedules an
// "off". It holds a reason until a time ("the doorbell: until 21:05"); one decision looks at
// every reason that still holds (and whatever else decides: a manual order, the situation) and
// acts only when that decision changes. A reason that ends switches nothing: it wakes the
// service up to decide again (one durable timer at the next end, `wakeAt`), and if another
// reason still holds, nothing happens.
//
// A holds object is plain data in the service's store (durable: a restart keeps every reason
// and its end): any object whose fields are end times in ms, or null when not held, such as
// `{ doorbellUntil: null, motionUntil: null }`. The functions take the keys to look at, in order
// of importance, so they also work on a store with other fields.
//
//   hold(S, "doorbellUntil", now + 5 * MIN);              // a rule: on until then (extends, never shortens)
//   const lit = active(S, now, ["doorbellUntil", "motionUntil"]);   // what holds now, most important first
//   const want = lit.length > 0 || manualOn;              // the one decision
//   if (want !== last) order(want);                        // act on a change only
//   wakeAt(ctx, "tick", [S.doorbellUntil, S.motionUntil]); // decide again when the next one ends
//
import type { Ctx } from "../../runtime/host.ts";

type Ends<K extends PropertyKey> = { [P in K]?: number | null | undefined };

/** Holds `key` until `until` (ms): a later end extends it, an earlier one does not shorten it. */
export function hold<K extends PropertyKey>(h: Ends<K>, key: K, until: number): number {
  const cur = h[key];
  const end = typeof cur === "number" && cur > until ? cur : until;
  h[key] = end;
  return end;
}

/** Ends `key` now (a rule that stops counting: paused, cancelled). */
export function release<K extends PropertyKey>(h: Ends<K>, key: K): void {
  h[key] = null;
}

/** Its end, if `key` holds at `now`; null if it does not. */
export function holds<K extends PropertyKey>(h: Ends<K>, key: K, now: number): number | null {
  const v = h[key];
  return typeof v === "number" && now < v ? v : null;
}

/** The keys that hold at `now`, in the order given (most important first). */
export function active<K extends PropertyKey>(h: Ends<K>, now: number, keys: readonly K[]): K[] {
  return keys.filter((k) => holds(h, k, now) !== null);
}

/** The most important key that holds at `now` (the reason to show), or null. */
export function first<K extends PropertyKey>(
  h: Ends<K>,
  now: number,
  keys: readonly K[],
): K | null {
  return keys.find((k) => holds(h, k, now) !== null) ?? null;
}

/** When the last of `keys` that hold at `now` ends ("on until…"), or null if none holds. */
export function until<K extends PropertyKey>(
  h: Ends<K>,
  now: number,
  keys: readonly K[],
): number | null {
  let end: number | null = null;
  for (const k of keys) {
    const v = holds(h, k, now);
    if (v !== null && (end === null || v > end)) end = v;
  }
  return end;
}

/** Forgets the ends of `keys` that are over at `now` (set to null); answers which ended. */
export function prune<K extends PropertyKey>(h: Ends<K>, now: number, keys: readonly K[]): K[] {
  const ended: K[] = [];
  for (const k of keys)
    if (h[k] !== null && h[k] !== undefined && holds(h, k, now) === null) {
      h[k] = null;
      ended.push(k);
    }
  return ended;
}

/** One durable timer `name` at the earliest of `deadlines` still ahead (ms; null and past ones are
 * ignored): the service decides again then. None ahead: the timer is cancelled. Answers when. */
export function wakeAt(
  ctx: Ctx,
  name: string,
  deadlines: readonly (number | null | undefined | false)[],
): number | null {
  const now = Date.now();
  const ahead = deadlines.filter((t): t is number => typeof t === "number" && t > now);
  const next = ahead.length ? Math.min(...ahead) : null;
  const timer = ctx.timer(name);
  if (next === null) {
    if (timer.due !== null) timer.cancel();
  } else if (timer.due !== next) timer.at(next);
  return next;
}
