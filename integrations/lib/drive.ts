// Driving a device, beside holds: an order that is confirmed, whose it is, and who may borrow it.
//
// `holds` decides what is wanted. This sends it and makes sure it happened:
//
//   send    the order (the device's `set`), unless the device already shows it; a durable timer
//           checks it later.
//   confirm the device's report (its state): the order is confirmed, or, if the device shows
//           something else after a confirmed order, a person changed it: a manual order, which
//           holds until the situation changes (`manualHolds`).
//   check   the timer: not confirmed yet, the order goes again (up to `tries`), then it failed:
//           `failed` is told once, and `recovered` when the device answers again.
//
// Whose it is: an order marked `mine` (this service switched it on) may be undone by this service
// (`mayUndo`); one it did not switch on, or a person changed, is left alone. Switch off only what
// it switched on.
//
// Leases: one service lends what it drives to another until a time (a scene borrows the light
// zones), renewed by the borrower, identified by the call's `meta.from` (not by what it says).
//
// All of it is plain data in the store: a restart keeps orders, their timers and leases.
import type { Ctx } from "../../runtime/host.ts";

export type Order = {
  /** What was asked (the `set` arguments), or null: nothing asked. */
  want: Record<string, any> | null;
  at: number | null;
  tries: number;
  /** true: confirmed; false: failed; null: waiting for the device (or nothing asked). */
  ok: boolean | null;
  /** Why it failed (said once), until the device answers again. */
  failed: string | null;
  /** This service switched it on: it may switch it off. */
  mine: boolean;
  /** A person's order (the device changed after a confirmed order): what it showed, and the
   * situation it was made in (it holds while the situation is the same). */
  manual: { state: Record<string, any>; situation: string | null; at: number } | null;
};

export const newOrder = (): Order => ({
  want: null,
  at: null,
  tries: 0,
  ok: null,
  failed: null,
  mine: false,
  manual: null,
});

export type DriveOptions = {
  /** The device's service id (it has a `set` command and reports its state). */
  device: string;
  /** The durable timer (declared in the service's `timers`) that calls `check`. */
  timer: string;
  /** A key, when one timer serves several devices (ctx.timer(timer, key)). */
  key?: string;
  /** How long the device has to confirm (default 5 s). */
  confirmMs?: number;
  /** Sends in all (default 3). */
  tries?: number;
  /** Whether the device's state shows the order (default: every field of `want` is equal;
   * brightness within 2). */
  matches?: (state: any, want: Record<string, any>) => boolean;
  /** The order failed: tell someone (once). */
  failed?: (ctx: Ctx, reason: string) => any;
  /** The device answers again after a failure. */
  recovered?: (ctx: Ctx) => any;
};

/** Every field of `want` is in `state` (numbers within 2: devices round levels). */
export function shows(state: any, want: Record<string, any>): boolean {
  if (!state || typeof state !== "object") return false;
  return Object.entries(want).every(([k, v]) => {
    if (k === "transition" || k === "fade") return true;
    const s = state[k];
    if (typeof v === "number" && typeof s === "number") return Math.abs(s - v) <= 2;
    if (v && typeof v === "object") return JSON.stringify(s) === JSON.stringify(v);
    return s === v;
  });
}

const timerOf = (ctx: Ctx, o: DriveOptions) => ctx.timer(o.timer, o.key);

/** Sends `want` to the device, unless it already shows it; marks whose it is. Answers whether it
 * sent. The answer of the device is awaited by `confirm` (its state) or `check` (the timer). */
export async function send(
  ctx: Ctx,
  order: Order,
  want: Record<string, any>,
  o: DriveOptions & { mine?: boolean },
): Promise<boolean> {
  const matches = o.matches ?? shows;
  order.want = want;
  order.manual = null;
  if (o.mine !== undefined) order.mine = o.mine;
  if (matches(ctx.latest(o.device as any), want)) {
    order.ok = true;
    order.at = Date.now();
    order.tries = 0;
    timerOf(ctx, o).cancel();
    return false;
  }
  order.ok = null;
  order.at = Date.now();
  order.tries = 1;
  timerOf(ctx, o).in(o.confirmMs ?? 5000);
  try {
    await ctx.call(o.device as any, "set" as any, want as any);
  } catch (e: any) {
    ctx.warn(`${o.device}: ${e?.reason ?? e?.message ?? e}`);
  }
  return true;
}

/** The device reported `state`: answers "confirmed" (the order happened), "manual" (it changed
 * after a confirmed order: a person's order, kept with the situation), or null. */
export function confirm(
  ctx: Ctx,
  order: Order,
  state: any,
  o: DriveOptions,
  situation: string | null = null,
): "confirmed" | "manual" | null {
  if (!order.want) return null;
  const matches = o.matches ?? shows;
  if (matches(state, order.want)) {
    if (order.ok === true) return null;
    order.ok = true;
    timerOf(ctx, o).cancel();
    if (order.failed) {
      order.failed = null;
      void Promise.resolve(o.recovered?.(ctx)).catch(() => {});
    }
    return "confirmed";
  }
  if (order.ok === true) {
    order.manual = { state: { ...state }, situation, at: Date.now() };
    order.mine = false;
    order.ok = null;
    order.want = null;
    return "manual";
  }
  return null;
}

/** The timer: an order not confirmed goes again, or fails (told once). Answers what it did. */
export async function check(
  ctx: Ctx,
  order: Order,
  o: DriveOptions,
): Promise<"confirmed" | "again" | "failed" | null> {
  if (!order.want || order.ok !== null) return null;
  if ((o.matches ?? shows)(ctx.latest(o.device as any), order.want)) {
    confirm(ctx, order, ctx.latest(o.device as any), o);
    return "confirmed";
  }
  if (order.tries < (o.tries ?? 3)) {
    order.tries++;
    timerOf(ctx, o).in(o.confirmMs ?? 5000);
    try {
      await ctx.call(o.device as any, "set" as any, order.want as any);
    } catch (e: any) {
      ctx.warn(`${o.device}: ${e?.reason ?? e?.message ?? e}`);
    }
    return "again";
  }
  order.ok = false;
  const reason = `${o.device} did not confirm ${JSON.stringify(order.want)} after ${order.tries} tries`;
  if (!order.failed) {
    order.failed = reason;
    ctx.warn(reason);
    await Promise.resolve(o.failed?.(ctx, reason)).catch((e) => ctx.warn(`failed(): ${e}`));
  }
  return "failed";
}

/** A person's order holds while the situation is the one it was made in; a new situation ends
 * it (and answers false). */
export function manualHolds(order: Order, situation: string | null): boolean {
  if (!order.manual) return false;
  if (order.manual.situation === situation) return true;
  order.manual = null;
  return false;
}

/** Whether this service may undo the order (switch off what it switched on, nobody changed). */
export const mayUndo = (order: Order) => order.mine && !order.manual;

// ------------------------------------------------------------------ leases
/** Who borrows what a service drives, until when (ms): borrower id → end. */
export type Leases = Record<string, number>;

/** Lends to `borrower` until `until` (a later end extends it). */
export function lend(leases: Leases, borrower: string, until: number) {
  leases[borrower] = Math.max(leases[borrower] ?? 0, until);
  return leases[borrower];
}

/** Takes a lease back (only the borrower's own: pass meta.from). */
export function giveBack(leases: Leases, borrower: string) {
  delete leases[borrower];
}

/** Who holds a lease at `now` (the one that ends last), forgetting the ended ones. */
export function borrower(leases: Leases, now = Date.now()): string | null {
  let who: string | null = null,
    end = 0;
  for (const [b, until] of Object.entries(leases)) {
    if (until <= now) {
      delete leases[b];
      continue;
    }
    if (until > end) {
      end = until;
      who = b;
    }
  }
  return who;
}

/** The lender's commands: `lend { ms }` and `giveBack`, by whoever calls (meta.from). Spread
 * them into `commands`; `onChange` decides again (in the lender's turn). */
export function leaseCommands(
  leasesOf: (ctx: Ctx) => Leases,
  o: { maxMs?: number; onChange?: (ctx: Ctx) => any } = {},
) {
  return {
    lend: {
      doc: "Lends it to the calling service for ms (renew by calling again)",
      kind: "internal" as const,
      args: { ms: { type: "number" as const, min: 1000, required: true } },
      run(ctx: any, a: any, meta: { from?: string }) {
        if (!meta.from) throw new Error("only a service can borrow it");
        const until = lend(
          leasesOf(ctx),
          meta.from,
          Date.now() + Math.min(a.ms, o.maxMs ?? 3600e3),
        );
        void o.onChange?.(ctx);
        return { until };
      },
    },
    giveBack: {
      doc: "Gives back the calling service's lease",
      kind: "internal" as const,
      args: {},
      run(ctx: any, _a: any, meta: { from?: string }) {
        if (meta.from) giveBack(leasesOf(ctx), meta.from);
        void o.onChange?.(ctx);
        return null;
      },
    },
  };
}

/** The borrower's side: borrows (or renews) for ms. */
export const renew = (ctx: Ctx, lender: string, ms: number) =>
  ctx.call(lender as any, "lend" as any, { ms } as any);
