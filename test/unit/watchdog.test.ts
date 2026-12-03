// Watchdogs: a link that stops working is found and recovered by the runtime. In memory, fake clock.

import { defineService } from "../../runtime/host.ts";
import { assert, harness, test } from "../../runtime/testing.ts";

/** A service whose link is fine while `link.ok`; counts its starts. */
function linked(link: { ok: boolean | string; hang?: boolean }, w: Record<string, any> = {}) {
  return defineService({
    id: "link",
    state: { starts: 0 },
    watchdogs: {
      session: {
        doc: "The session answers",
        ...w,
        check: () =>
          link.hang ? new Promise<boolean>(() => {}) : link.ok === true ? true : link.ok || false,
      },
    },
    setup(ctx) {
      ctx.setState({ starts: ctx.state.starts + 1 });
    },
  });
}

test("watchdog: two failed checks in a row restart the service; told as an event and in $health", async () => {
  const link = { ok: true as boolean | string };
  const t = await harness({ services: [linked(link)] });
  await t.advance("5m");
  assert.equal(t.state("link").starts, 1, "healthy: never restarted");
  link.ok = "3 mensajes esperando";
  await t.advance("61s");
  assert.equal(t.state("link").starts, 1, "one failure is not enough");
  assert.equal(t.retained("home/link/$health").watchdogs.session.failures, 1);
  await t.advance("60s");
  assert.equal(t.state("link").starts, 2, "restarted");
  const ev = t.events("link", "watchdog");
  assert.deepEqual(
    ev.map((e: any) => [e.name, e.reason, e.action, e.restarts]),
    [["session", "3 mensajes esperando", "restart", 1]],
  );
  const meta = t.retained("home/link/$meta");
  assert.equal(meta.watchdogs.session.failures, 2);
  assert.ok(meta.events.watchdog, "the event is described, so others can listen to it typed");
  await t.advance("2s");
  const h = t.retained("home/link/$health").watchdogs.session;
  assert.deepEqual([h.restarts, h.lastReason], [1, "3 mensajes esperando"]);
});

test("watchdog: one failure then a good check starts counting again", async () => {
  const link = { ok: true as boolean | string };
  const t = await harness({ services: [linked(link)] });
  link.ok = false;
  await t.advance("61s");
  link.ok = true;
  await t.advance("60s");
  link.ok = false;
  await t.advance("60s");
  assert.equal(t.state("link").starts, 1);
  await t.advance("2s");
  assert.equal(t.retained("home/link/$health").watchdogs.session.ok, false);
});

test("watchdog: a check that never answers fails (timeoutMs)", async () => {
  const link = { ok: true as boolean | string, hang: true };
  const t = await harness({ services: [linked(link, { timeoutMs: 5000 })] });
  await t.advance("68s"); // the first check at 60 s, given up at 65 s, $health a second later
  assert.match(t.retained("home/link/$health").watchdogs.session.problem, /no answer in 5 s/);
  await t.advance("60s");
  assert.equal(t.state("link").starts, 2);
});

test("watchdog: at most one restart per minRestartMs, also across the restart it made", async () => {
  const link = { ok: false as boolean | string };
  const t = await harness({ services: [linked(link, { minRestartMs: 600000 })] });
  await t.advance("2m");
  assert.equal(t.state("link").starts, 2);
  await t.advance("5m");
  assert.equal(t.state("link").starts, 2, "still failing, but restarted less than 10 min ago");
  assert.equal(t.events("link", "watchdog").length, 1);
  await t.advance("6m");
  assert.equal(t.state("link").starts, 3, "10 min later: again");
  await t.restart({ downFor: "1m" });
  const s = t.state("link").starts;
  await t.advance("3m");
  assert.equal(t.state("link").starts, s, "the last restart is remembered across a crash ($store)");
});

test("watchdog with a beat: armed by the first beat; overdue, the service restarts", async () => {
  const beats = { on: true };
  const t = await harness({
    services: [
      defineService({
        id: "poller",
        state: { starts: 0 },
        watchdogs: { loop: { doc: "The loop goes round", staleMs: 30000 } },
        setup(ctx) {
          ctx.setState({ starts: ctx.state.starts + 1 });
          if (ctx.state.starts > 1) return; // the second start never beats (the loop is off)
          ctx.every(10000, () => {
            if (beats.on) ctx.beat("loop");
          });
        },
      }),
    ],
  });
  await t.advance("5m");
  assert.equal(t.state("poller").starts, 1, "beating: fine");
  beats.on = false;
  await t.advance("50s");
  assert.equal(t.state("poller").starts, 2, "30 s without a beat");
  assert.match(t.events("poller", "watchdog")[0].reason, /no beat for \d+ s/);
  await t.advance("30m");
  assert.equal(t.state("poller").starts, 2, "never beat since: not armed, not restarted");
});

test("watchdog: recover() instead of a restart, in the service's turn", async () => {
  const link = { ok: false as boolean | string };
  const t = await harness({
    services: [
      defineService({
        id: "soft",
        state: { starts: 0, recovered: [] as string[] },
        watchdogs: {
          session: {
            doc: "x",
            check: () => link.ok === true || "caída",
            recover(ctx, reason) {
              ctx.setState({ recovered: [...ctx.state.recovered, reason] });
            },
          },
        },
        setup(ctx) {
          ctx.setState({ starts: ctx.state.starts + 1 });
        },
      }),
    ],
  });
  await t.advance("2m");
  assert.deepEqual([t.state("soft").starts, t.state("soft").recovered], [1, ["caída"]]);
  assert.equal(t.events("soft", "watchdog")[0].action, "recover");
});

test("watchdog: none after the service stops; a watchdog with neither check nor staleMs is refused", async () => {
  const link = { ok: false as boolean | string };
  const t = await harness({ services: [linked(link)] });
  await t.instance("link").stop();
  await t.advance("10m");
  assert.equal(t.events("link", "watchdog").length, 0);
  await assert.rejects(
    t.start(defineService({ id: "bad", watchdogs: { x: { doc: "nothing to watch" } } })),
    /give it a check, a staleMs/,
  );
  const s = defineService({
    id: "nobeat",
    setup(ctx) {
      ctx.beat("loop");
    },
  });
  await assert.rejects(t.start(s), /no watchdog loop/);
});

test("watchdog: after a restart, the first good check (or beat) is in $health, so a recovery can be seen", async () => {
  const link = { ok: "sin respuesta" as boolean | string };
  const t = await harness({ services: [linked(link)] });
  await t.advance("2m");
  assert.equal(t.state("link").starts, 2, "restarted");
  await t.advance("2s");
  const before = t.retained("home/link/$health").watchdogs.session;
  assert.equal(before.lastOk, null, "the fresh instance has not checked yet");
  link.ok = true;
  await t.advance("62s");
  const after = t.retained("home/link/$health").watchdogs.session;
  assert.ok(
    after.ok && after.lastOk && Date.parse(after.lastOk) > Date.parse(after.lastRestart),
    "a good check after the restart",
  );

  let ctxOf: any;
  const b = await harness({
    services: [
      defineService({
        id: "poller",
        watchdogs: { loop: { doc: "x", staleMs: 30000 } },
        setup(ctx) {
          ctxOf = ctx;
        },
      }),
    ],
  });
  await b.advance("2s");
  assert.equal(b.retained("home/poller/$health").watchdogs.loop.lastBeat, null);
  ctxOf.beat("loop");
  await b.advance("2s");
  assert.ok(
    b.retained("home/poller/$health").watchdogs.loop.lastBeat,
    "the first beat is published",
  );
});
