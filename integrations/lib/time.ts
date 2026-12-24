// Time in the house's terms: local clock times ("HH:MM"), windows that may cross midnight (quiet
// hours, 22:00 to 07:00), the next time the clock shows a time (for a durable timer), and "has
// lasted N minutes" that survives a restart (kept in the store).
//
//   if (inWindow(quiet.from, quiet.to)) silent = true;
//   wakeAt(ctx, "tick", [nextAt("06:30"), windowEdge(quiet.from, quiet.to)]);
//   if (since(ctx.store, "awaySince", nobodyHome) > 30 * MIN) heatingOff();
//   notify(`Open since ${hhmm(openedAt)}`);                         // "HH:MM" (hhmmss: seconds too)
//
// Local time is the process's (TZ). Date.now() is the clock: the harness's fake clock drives it.

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** Minutes since midnight of "HH:MM" (throws on anything else). */
export function minutes(hhmm: string): number {
  const m = HHMM.exec(String(hhmm).trim());
  if (!m) throw new Error(`not a time (HH:MM): ${hhmm}`);
  return +m[1]! * 60 + +m[2]!;
}

const two = (n: number) => String(n).padStart(2, "0");
/** A moment as ms, from ms, a Date or an ISO string (as services publish times); null if none. */
const ms = (t: number | string | Date | null | undefined): number | null => {
  if (t == null || t === "") return null;
  const v = t instanceof Date ? t.getTime() : typeof t === "number" ? t : Date.parse(t);
  return Number.isFinite(v) ? v : null;
};
/** The local clock at `at` as "HH:MM" (ms, a Date or an ISO string; "" for none). */
export function hhmm(at: number | string | Date | null = Date.now()): string {
  const t = ms(at);
  if (t === null) return "";
  const d = new Date(t);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}
/** The local clock at `at` as "HH:MM:SS" ("" for none). */
export function hhmmss(at: number | string | Date | null = Date.now()): string {
  const t = ms(at);
  return t === null ? "" : `${hhmm(t)}:${two(new Date(t).getSeconds())}`;
}
/** Minutes since local midnight at `at`. */
export function minuteOfDay(at = Date.now()): number {
  const d = new Date(at);
  return d.getHours() * 60 + d.getMinutes();
}

/** Whether the local time at `at` is in [from, to). A window across midnight works (22:00–07:00);
 * from equal to to is an empty window. */
export function inWindow(from: string, to: string, at = Date.now()): boolean {
  const f = minutes(from),
    t = minutes(to),
    m = minuteOfDay(at);
  if (f === t) return false;
  return f < t ? m >= f && m < t : m >= f || m < t;
}

/** The next moment (ms) after `after` when the local clock shows hhmm (today or tomorrow; a day
 * that skips that time, a DST change, gives the first minute after it). */
export function nextAt(hhmm: string, after = Date.now()): number {
  const mins = minutes(hhmm);
  const d = new Date(after);
  d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
  if (d.getTime() <= after) {
    d.setDate(d.getDate() + 1);
    d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
  }
  return d.getTime();
}

/** When the window [from, to) next starts or ends after `at` (for a timer that re-decides). */
export function windowEdge(from: string, to: string, at = Date.now()): number | null {
  if (minutes(from) === minutes(to)) return null;
  return Math.min(nextAt(from, at), nextAt(to, at));
}

/** "Has lasted": how long (ms) `condition` has been true, counted from the first call that saw
 * it true; 0 when it is false (and the start is forgotten). The start is kept in `store[key]`
 * (a number or null), so a restart does not start counting again. */
export function since<K extends string>(
  store: { [P in K]?: number | null },
  key: K,
  condition: boolean,
  now = Date.now(),
): number {
  if (!condition) {
    if (store[key] != null) store[key] = null;
    return 0;
  }
  const start = store[key];
  if (typeof start !== "number") {
    store[key] = now;
    return 0;
  }
  return Math.max(0, now - start);
}
