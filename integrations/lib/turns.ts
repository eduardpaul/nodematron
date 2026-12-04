// Helpers for work that outlives a service's turn.
//
// `background` runs a slow promise outside the turn (a voice prompt that listens for 30 s) and
// hands its outcome back to a handler that runs in a turn of its own (ctx.run).
//
// `alive` tells whether the service still runs: the runtime ends a service's streams when it
// stops, reloads or dies (also a kill, which runs no `stop`), so loops and sockets a service
// keeps in memory can stop with it.
import type { Ctx } from "../../runtime/host.ts";

type Local = { alive: boolean; onEnd: (() => void)[] };
const locals = new WeakMap<object, Local>();

function L(ctx: Ctx): Local {
  let l = locals.get(ctx);
  if (!l) {
    const local: Local = { alive: true, onEnd: [] };
    locals.set(ctx, (l = local));
    // any stream of the service completes when it stops: its own state is always there
    ctx.state$(ctx.id as any).subscribe({
      complete: () => {
        local.alive = false;
        for (const f of local.onEnd.splice(0)) {
          try {
            f();
          } catch {}
        }
      },
    });
  }
  return l;
}

/** Kept for services that call it in setup (casa, ambrosio): starts watching the service's end. */
export function useTurns(ctx: Ctx) {
  L(ctx);
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: any };

/** Lets `work` run outside the turn; `then` gets its outcome in a turn of its own. */
export function background<T>(ctx: Ctx, work: Promise<T>, then: (r: Outcome<T>) => any) {
  const back = (r: Outcome<T>) => {
    if (alive(ctx)) ctx.run(() => then(r)).catch(() => {});
  };
  work.then(
    (value) => back({ ok: true, value }),
    (error) => back({ ok: false, error }),
  );
}

/** False once the service has stopped (or died). */
export function alive(ctx: Ctx) {
  return L(ctx).alive;
}

/** fn runs when the service stops or dies; the result takes it back. */
export function onEnd(ctx: Ctx, fn: () => void): () => void {
  const l = L(ctx);
  if (!l.alive) {
    fn();
    return () => {};
  }
  l.onEnd.push(fn);
  return () => {
    const i = l.onEnd.indexOf(fn);
    if (i >= 0) l.onEnd.splice(i, 1);
  };
}

/** A pause that ends early (resolving false) if the service stops. */
export function sleep(ctx: Ctx, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (!alive(ctx)) return resolve(false);
    const off = onEnd(ctx, () => {
      clearTimeout(t);
      resolve(false);
    });
    const t = setTimeout(() => {
      off();
      resolve(alive(ctx));
    }, ms);
  });
}
