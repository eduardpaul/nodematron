// Alerts: something is wrong until it is not (a battery low, a service down, an update waiting).
// Told once, reminded, acknowledged, held back in quiet hours, and "over" when it clears.
//
//   await raise(ctx, ctx.store.alerts, "battery/porch", "Porch sensor battery at 5 %", OPTS);
//   await clear(ctx, ctx.store.alerts, "battery/porch", OPTS);      // "Over: Porch sensor …"
//   wakeAt(ctx, "alerts", [nextDue(ctx.store.alerts, OPTS)]);       // and in the timer: tick()
//
// The alerts are plain data in the store (a restart keeps them and does not tell again). Only an
// alert that was told is said to be over.
//
// A family of things that can all go at once (every battery, every device of a bridge that fell
// over) is a group: one record of alerts, one notice with a line per alert, edited as they come and
// go, instead of twenty messages.
//
//   const OPTS = { group: { title: "Devices unreachable" }, notify: { to: "owner" } };
//   await raise(ctx, ctx.store.unreachable, "porch", "Porch sensor", OPTS);
import type { Ctx, NotifyOptions, Sent } from "../../runtime/host.ts";
import { inWindow, nextAt } from "./time.ts";

export type Alert = {
  text: string;
  raisedAt: number;
  /** When it was last told (null: not yet, held back by quiet hours). */
  toldAt: number | null;
  reminders: number;
  acked: boolean;
  /** When telling it (or reminding of it) last failed (the notifier was down): tried again
   * retryMs later. */
  failedAt?: number;
  /** In a group: the group's notice, kept by one of its alerts. `at`: when people last heard of
   * it. `staleAt`: when bringing it up to date last failed (tried again retryMs later). */
  notice?: { sent: Sent; at: number; staleAt?: number };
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
  /** One notice for the whole record instead of one per alert: the title, then a line per alert
   * that is active, also one that still waits to be told (quiet hours). It is edited as alerts
   * come and go, so the chat holds one notice that is true; when a notifier no longer takes the
   * edit (a notice too old to change), a silent notice takes its place. An edit makes no sound: an
   * alert raised more than `freshMs` (default 10 min) after the notice was sent replaces it with a
   * new one, and so does a reminder. When no alert is left, the title is said to be over. Keep one
   * record per family (batteries, unreachable devices). */
  group?: { title: string; freshMs?: number };
};

const FRESH_MS = 10 * 60_000;

const quietNow = (o: AlertOptions, now: number) =>
  !!o.quiet && inWindow(o.quiet.from, o.quiet.to, now);

const still = (t: string) => `Still: ${t}`;
const over = (t: string) => `Over: ${t}`;
/** When a failed telling may be tried again (0: it has not failed). */
const retryAt = (a: Alert, o: AlertOptions) =>
  a.failedAt === undefined ? 0 : a.failedAt + (o.retryMs ?? 60_000);
/** When a told alert is next reminded of, or null. */
const remindAt = (a: Alert, o: AlertOptions) =>
  a.toldAt !== null && !a.acked && o.remindMs && a.reminders < (o.maxReminders ?? 3)
    ? Math.max(a.toldAt + o.remindMs, retryAt(a, o))
    : null;

async function send(ctx: Ctx, text: string, o: AlertOptions): Promise<Sent | null> {
  try {
    return await ctx.notify(text, o.notify);
  } catch (e: any) {
    ctx.warn(`alert not told: ${e?.message || e}`);
    return null;
  }
}
const tell = async (ctx: Ctx, text: string, o: AlertOptions) => !!(await send(ctx, text, o));

// ---- a group: one notice for the whole record
const sorted = (alerts: Alerts) => Object.values(alerts).sort((a, b) => a.raisedAt - b.raisedAt);
const holder = (alerts: Alerts) => Object.values(alerts).find((a) => a.notice);
const groupText = (o: AlertOptions, list: Alert[]) =>
  `${o.group?.title}:\n${list.map((a) => `- ${a.text}`).join("\n")}`;

/** Edits the group's notice and answers whether a notifier took the edit. ctx.notices.edit does
 * not say (a notifier that fails is only a warning there), and a line nobody received must not
 * count as told. A notifier without the command is left alone, as there. */
async function edited(ctx: Ctx, sent: Sent, text: string): Promise<boolean> {
  const metas = ctx.services();
  const took = await Promise.all(
    (sent?.sent || [])
      .filter((s) => {
        const meta = metas.find((m) => m.id === s.service);
        return !meta || !!meta.commands?.edit;
      })
      .map((s) =>
        ctx
          .call(
            s.service as any,
            "edit" as any,
            { chat: s.chat, message_id: s.message_id, text } as any,
          )
          .then(
            () => true,
            (e: any) => {
              ctx.warn(`alert not edited on ${s.service}: ${e?.message || e}`);
              return false;
            },
          ),
      ),
  );
  return took.some(Boolean);
}

/** Makes the group's notice list what is active now, without a sound: an edit, or, when no
 * notifier takes the edit (the notice is too old to change, or gone), a silent notice in its
 * place. False when neither worked: `staleAt` says so, and tick() tries again. */
async function update(ctx: Ctx, alerts: Alerts, o: AlertOptions): Promise<boolean> {
  const h = holder(alerts);
  if (!h?.notice) return true;
  const text = groupText(o, sorted(alerts));
  if (!(await edited(ctx, h.notice.sent, text))) {
    const sent = await send(ctx, text, { ...o, notify: { ...o.notify, silent: true } });
    if (!sent) {
      h.notice.staleAt = Date.now();
      return false;
    }
    await ctx.notices.delete(h.notice.sent);
    // nobody heard this one: how fresh the notice is stays as it was
    h.notice = { sent: { sent: sent.sent, failed: [] }, at: h.notice.at };
  }
  delete h.notice.staleAt;
  return true;
}

/** Tells the whole group: its notice is edited while it is fresh, else a new one takes its
 * place (always for a reminder, and when no notifier took the edit: it is down, the notice is
 * gone, or it was only queued). Every alert is told by it. False when the notifier refused. */
async function tellGroup(ctx: Ctx, alerts: Alerts, o: AlertOptions, how: "tell" | "remind") {
  const all = sorted(alerts);
  const text = groupText(o, all);
  const old = holder(alerts);
  const fresh = !!old?.notice && Date.now() - old.notice.at < (o.group?.freshMs ?? FRESH_MS);
  if (!(how === "tell" && old?.notice && fresh && (await edited(ctx, old.notice.sent, text)))) {
    const sent = await send(ctx, how === "remind" ? (o.reminder ?? still)(text) : text, o);
    if (!sent) return false;
    if (old?.notice) {
      await ctx.notices.delete(old.notice.sent);
      delete old.notice;
    }
    all[0]!.notice = { sent: { sent: sent.sent, failed: [] }, at: Date.now() };
  } else delete old.notice.staleAt;
  const now = Date.now();
  for (const a of all) {
    if (how === "remind" && a.toldAt !== null && !a.acked) a.reminders++;
    if (how === "remind" || a.toldAt === null) a.toldAt = now;
    delete a.failedAt;
  }
  return true;
}

/** Raises an alert (or changes its text). Told at once, unless in quiet hours or already told
 * with the same text. Answers whether it was told now. In a group, telling it is a new line in
 * the group's notice. */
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
  if (o.group) {
    // a line that was told stays told: its text changes in the notice
    const wasTold = !!a && a.toldAt !== null;
    alerts[key] = {
      text,
      raisedAt: a?.raisedAt ?? now,
      toldAt: a?.toldAt ?? null,
      reminders: 0,
      acked: false,
      ...(a?.notice ? { notice: a.notice } : {}),
    };
    const quiet = quietNow(o, now);
    if (!quiet && (await tellGroup(ctx, alerts, o, "tell"))) return true;
    // not told now (quiet hours, or the notifier refused): the notice still lists it, silently
    if (quiet || wasTold) await update(ctx, alerts, o);
    if (!quiet && !wasTold) alerts[key].failedAt = Date.now();
    return false;
  }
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

/** Clears an alert: if it was told, says it is over. Answers whether it was there. In a group its
 * line leaves the notice; the group is said to be over when no alert is left, not while one
 * still waits to be told. */
export async function clear(
  ctx: Ctx,
  alerts: Alerts,
  key: string,
  o: AlertOptions = {},
): Promise<boolean> {
  const a = alerts[key];
  if (!a) return false;
  delete alerts[key];
  if (o.group) {
    const notice = a.notice ?? holder(alerts)?.notice;
    if (!notice) return true; // nothing of the group was told yet
    const left = sorted(alerts);
    if (!left.length) {
      await tell(ctx, (o.over ?? over)(o.group.title), o);
      return true;
    }
    if (a.notice) left[0]!.notice = a.notice;
    await update(ctx, alerts, o);
    return true;
  }
  if (a.toldAt !== null) await tell(ctx, (o.over ?? over)(a.text), o);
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
    if (a.toldAt === null) at(Math.max(now, retryAt(a, o)));
    else {
      const t = remindAt(a, o);
      if (t !== null) at(t);
    }
  }
  // a notice that could not be brought up to date: silently, so quiet hours do not hold it
  const stale = o.group ? holder(alerts)?.notice?.staleAt : undefined;
  if (stale !== undefined) {
    const t = Math.max(now, stale + (o.retryMs ?? 60_000));
    if (next === null || t < next) next = t;
  }
  return next;
}

/** Tells what is due: alerts held back by quiet hours, and reminders. Call it from the timer
 * that nextDue() arms. Answers how many it told. */
export async function tick(ctx: Ctx, alerts: Alerts, o: AlertOptions = {}): Promise<number> {
  const now = Date.now();
  const stale = o.group ? holder(alerts)?.notice?.staleAt : undefined;
  if (stale !== undefined && now >= stale + (o.retryMs ?? 60_000)) await update(ctx, alerts, o);
  if (quietNow(o, now)) return 0;
  const due = (t: number | null) => t !== null && now >= t;
  if (o.group) {
    const all = Object.values(alerts);
    const waiting = all.filter((a) => a.toldAt === null && now >= retryAt(a, o));
    const reminded = all.filter((a) => due(remindAt(a, o)));
    if (!waiting.length && !reminded.length) return 0;
    if (await tellGroup(ctx, alerts, o, reminded.length ? "remind" : "tell")) return 1;
    for (const a of [...waiting, ...reminded]) a.failedAt = Date.now();
    return 0;
  }
  let told = 0;
  for (const a of Object.values(alerts)) {
    if (a.toldAt === null) {
      if (now < retryAt(a, o)) continue; // failed a moment ago
      if (await tell(ctx, a.text, o)) {
        a.toldAt = Date.now();
        delete a.failedAt;
        told++;
      } else a.failedAt = Date.now();
    } else if (due(remindAt(a, o))) {
      if (await tell(ctx, (o.reminder ?? still)(a.text), o)) {
        a.toldAt = Date.now();
        a.reminders++;
        delete a.failedAt;
        told++;
      } else a.failedAt = Date.now(); // not dropped: reminded retryMs later
    }
  }
  return told;
}
