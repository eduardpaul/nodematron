// Collections in the store that must not grow forever: the last messages sent, devices seen,
// replies waiting. Plain data, so they are saved with the store and survive a restart.
//
//   keep(ctx.store.sent, String(message_id), { chat, kind }, { max: 50, ttlMs: DAY });
//   const s = kept(ctx.store.sent, id);          // the value, or undefined (never kept, or expired)
//   last(ctx.store.recent, event, 20);           // a list of the last 20
//
// A store changed in place is saved at the end of the turn: no setStore needed.

export type Kept<T> = { value: T; at: number };
export type KeepOptions = { max?: number; ttlMs?: number; now?: number };

/** Keeps `value` under `key` (replacing what was there), then forgets what expired (ttlMs) and
 * the oldest entries beyond `max`. Answers the map. */
export function keep<T>(
  map: Record<string, Kept<T>>,
  key: string,
  value: T,
  o: KeepOptions = {},
): Record<string, Kept<T>> {
  const now = o.now ?? Date.now();
  delete map[key]; // a key kept again goes to the end: the newest
  map[key] = { value, at: now };
  return trim(map, o);
}

/** Forgets what expired and the oldest beyond `max` (without adding anything). */
export function trim<T>(map: Record<string, Kept<T>>, o: KeepOptions = {}) {
  const now = o.now ?? Date.now();
  if (o.ttlMs !== undefined)
    for (const [k, e] of Object.entries(map)) if (now - e.at >= o.ttlMs) delete map[k];
  if (o.max !== undefined) {
    const keys = Object.entries(map)
      .sort((a, b) => a[1].at - b[1].at)
      .map(([k]) => k);
    for (const k of keys.slice(0, Math.max(0, keys.length - o.max))) delete map[k];
  }
  return map;
}

/** The value kept under `key`, or undefined when there is none or it expired (ttlMs). */
export function kept<T>(
  map: Record<string, Kept<T>>,
  key: string,
  o: { ttlMs?: number; now?: number } = {},
): T | undefined {
  const e = map[key];
  if (!e) return undefined;
  if (o.ttlMs !== undefined && (o.now ?? Date.now()) - e.at >= o.ttlMs) return undefined;
  return e.value;
}

/** Adds `item` to the end of `list` and drops the oldest beyond `max`. Answers the list. */
export function last<T>(list: T[], item: T, max: number): T[] {
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
  return list;
}
