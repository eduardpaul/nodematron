// Helpers for work that outlives a service's turn: a thin layer over ctx, kept for the services
// that import it. New code uses ctx directly:
//
//   ctx.background(work, then)   work outside the turn; `then` gets its outcome in a turn
//   ctx.sleep(ms)                a pause that ends early (false) when the service stops
//   ctx.alive, ctx.signal        whether it still runs; a signal that aborts when it stops or dies
//   ctx.onStop(fn)               a cleanup the runtime awaits before the next instance starts
//
// One way to end work: ctx.onStop for what must close politely (a session), ctx.signal for what
// must also end on a crash (kill -9 runs no cleanup, but aborts the signal).
import type { Ctx, Outcome } from "../../runtime/host.ts";

export type { Outcome };

/** Nothing to set up any more (ctx does it); kept so that older services still compile. */
export function useTurns(_ctx: Ctx) {}

/** Lets `work` run outside the turn; `then` gets its outcome in a turn of its own. */
export function background<T>(ctx: Ctx, work: Promise<T>, then: (r: Outcome<T>) => any) {
  ctx.background(work, then);
}

/** False once the service has stopped (or died). */
export function alive(ctx: Ctx) {
  return ctx.alive;
}

/** fn runs when the service stops or dies (ctx.signal aborts); the result takes it back. */
export function onEnd(ctx: Ctx, fn: () => void): () => void {
  if (ctx.signal.aborted) {
    fn();
    return () => {};
  }
  const run = () => {
    try {
      fn();
    } catch {}
  };
  ctx.signal.addEventListener("abort", run, { once: true });
  return () => ctx.signal.removeEventListener("abort", run);
}

/** A pause that ends early (resolving false) if the service stops. */
export function sleep(ctx: Ctx, ms: number): Promise<boolean> {
  return ctx.sleep(ms);
}
