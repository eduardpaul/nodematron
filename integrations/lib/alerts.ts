// Alerts: something is wrong until it is not (a battery low, a service down, an update waiting).
// Told once, reminded, acknowledged, held back in quiet hours, and "over" when it clears.
//
//   await raise(ctx, ctx.store.alerts, "battery/porch", "Porch sensor battery at 5 %", OPTS);
//   await clear(ctx, ctx.store.alerts, "battery/porch", OPTS);      // "Over: Porch sensor …"
//   wakeAt(ctx, "alerts", [nextDue(ctx.store.alerts, OPTS)]);       // and in the timer: tick()
//
// The alerts are plain data in the store (a restart keeps them and does not tell again). Only an
// alert that was told is said to be over.
import type { Ctx, NotifyOptions } from "../../runtime/host.ts";
import { inWindow, nextAt } from "./time.ts";

export type Alert = {
  text: string;
  raisedAt: number;
  /** When it was last told (null: not yet, held back by quiet hours). */
  toldAt: number | null;
  reminders: number;
  acked: boolean;
  /** When telling it last failed (the notifier was down): tried again retryMs later. */
  failedAt?: number;
};
export type Alerts = Record<string, Alert>;
export type AlertOptions = {
  /** Remind every remindMs until acknowledged or over (default: no reminders). */
  remindMs?: number;
  /** At most this many reminders (default 3). */
  maxReminders?: number;
  /** Quiet hours: nothing is told inside them (it is told when they end). */
  quiet?: { from: string; to: string } | null;
  /** How it is told (to, via, silent…): ctx.notify's options. */
  notify?: NotifyOptions;
  /** The text when it clears (default "Over: <text>"). */
  over?: (text: string) => string;
  /** The text of a reminder (default "Still: <text>"). */
  reminder?: (text: string) => string;
  /** After a failed telling, try again this much later (default 1 min). */
  retryMs?: number;
};

const quietNow = (o: AlertOptions, now: number) =>
  !!o.quiet && inWindow(o.quiet.from, o.quiet.to, now);

async function tell(ctx: Ctx, text: string, o: AlertOptions) {
  try {
    await ctx.notify(text, o.notify);
    return true;
  } catch (e: any) {
    ctx.warn(`alert not told: ${e?.message || e}`);
    return false;
  }
}

/** Raises an alert (or changes its text). Told at once, unless in quiet hours or already told
 * with the same text. Answers whether it was told now. */
export async function raise(
  ctx: Ctx,
  alerts: Alerts,
  key: string,
  text: string,
  o: AlertOptions = {},
): Promise<boolean> {
  const now = Date.now();
  const a = alerts[key];
  if (a && a.text === text) return false;
  alerts[key] = {
    text,
    raisedAt: a?.raisedAt ?? now,
    toldAt: null,
    reminders: 0,
    acked: false,
  };
  if (quietNow(o, now)) return false;
  if (await tell(ctx, text, o)) {
    alerts[key].toldAt = Date.now();
    return true;
  }
  alerts[key].failedAt = Date.now();
  return false;
}

/** Clears an alert: if it was told, says it is over. Answers whether it was there. */
export async function clear(
  ctx: Ctx,
  alerts: Alerts,
  key: string,
  o: AlertOptions = {},
): Promise<boolean> {
  const a = alerts[key];
  if (!a) return false;
  delete alerts[key];
  if (a.toldAt !== null) await tell(ctx, (o.over ?? ((t) => `Over: ${t}`))(a.text), o);
  return true;
}

/** Someone saw it: no more reminders. */
export function ack(alerts: Alerts, key: string) {
  if (alerts[key]) alerts[key].acked = true;
}

/** When something is next due (an alert held back by quiet hours, a reminder), or null. */
export function nextDue(alerts: Alerts, o: AlertOptions = {}, now = Date.now()): number | null {
  let next: number | null = null;
  const at = (t: number) => {
    if (quietNow(o, t) && o.quiet) t = nextAt(o.quiet.to, now);
    if (next === null || t < next) next = t;
  };
  for (const a of Object.values(alerts)) {
    if (a.toldAt === null) at(Math.max(now, (a.failedAt ?? 0) + (o.retryMs ?? 60_000)));
    else if (!a.acked && o.remindMs && a.reminders < (o.maxReminders ?? 3))
      at(a.toldAt + o.remindMs);
  }
  return next;
}

/** Tells what is due: alerts held back by quiet hours, and reminders. Call it from the timer
 * that nextDue() arms. Answers how many it told. */
export async function tick(ctx: Ctx, alerts: Alerts, o: AlertOptions = {}): Promise<number> {
  const now = Date.now();
  if (quietNow(o, now)) return 0;
  let told = 0;
  for (const a of Object.values(alerts)) {
    if (a.toldAt === null) {
      if (now < (a.failedAt ?? 0) + (o.retryMs ?? 60_000)) continue; // failed a moment ago
      if (await tell(ctx, a.text, o)) {
        a.toldAt = Date.now();
        delete a.failedAt;
        told++;
      } else a.failedAt = Date.now();
    } else if (
      !a.acked &&
      o.remindMs &&
      a.reminders < (o.maxReminders ?? 3) &&
      now >= a.toldAt + o.remindMs
    ) {
      if (await tell(ctx, (o.reminder ?? ((t) => `Still: ${t}`))(a.text), o)) {
        a.toldAt = Date.now();
        a.reminders++;
        told++;
      }
    }
  }
  return told;
}
