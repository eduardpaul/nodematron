import { defineService } from "../../runtime/host.ts";
import { assert, harness, test } from "../../runtime/testing.ts";
import { active, first, hold, holds, prune, release, until, wakeAt } from "./holds.ts";

const MIN = 60e3;

test("hold extends a reason and never shortens it; release ends it", () => {
  const h: { a: number | null; b: number | null } = { a: null, b: null };
  assert.equal(hold(h, "a", 1000), 1000);
  assert.equal(hold(h, "a", 500), 1000, "an earlier end does not shorten it");
  assert.equal(hold(h, "a", 2000), 2000);
  release(h, "a");
  assert.equal(h.a, null);
});

test("what holds now, the main reason, until when, and forgetting the ended ones", () => {
  const h = { doorbell: 5000, motion: 9000, sensor: 3000, other: "not an end" };
  const keys = ["doorbell", "motion", "sensor"] as const;
  assert.deepEqual(active(h, 4000, keys), ["doorbell", "motion"]);
  assert.equal(first(h, 4000, keys), "doorbell", "the order given is the importance");
  assert.equal(first(h, 6000, keys), "motion");
  assert.equal(until(h, 4000, keys), 9000, "on until the last one ends");
  assert.equal(holds(h, "sensor", 3000), null, "an end is exclusive");
  assert.deepEqual(prune(h, 6000, keys), ["doorbell", "sensor"]);
  assert.deepEqual([h.doorbell, h.motion, h.sensor, h.other], [null, 9000, null, "not an end"]);
  assert.deepEqual([first(h, 10000, keys), until(h, 10000, keys)], [null, null]);
});

// The pattern in a service: two rules, one decision, one timer. The doorbell holds the light for
// 5 min, a presence holds it while it lasts and 5 min after; the end of the doorbell's minutes
// switches nothing while the presence holds.
const porch = defineService({
  id: "porch",
  state: { on: false, reason: null as string | null, orders: [] as boolean[] },
  store: {
    doorbellUntil: null as number | null,
    presenceUntil: null as number | null,
    present: false,
  },
  commands: {
    ring: {
      doc: "the doorbell",
      run(ctx) {
        hold(ctx.store, "doorbellUntil", Date.now() + 5 * MIN);
        decide(ctx);
      },
    },
    presence: {
      doc: "somebody there, or gone",
      args: { on: { type: "boolean", required: true } },
      run(ctx, { on }) {
        ctx.setStore({ present: on });
        if (!on) hold(ctx.store, "presenceUntil", Date.now() + 5 * MIN);
        decide(ctx);
      },
    },
  },
  timers: {
    tick(ctx) {
      decide(ctx);
    },
  },
});
const KEYS = ["doorbellUntil", "presenceUntil"] as const;
function decide(ctx: any) {
  const S = ctx.store,
    now = Date.now();
  if (S.present) hold(S, "presenceUntil", now + 5 * MIN); // while it lasts, and 5 min after
  prune(S, now, KEYS);
  const reason = first(S, now, KEYS);
  const on = reason !== null;
  if (on !== ctx.state.on) ctx.setState({ on, orders: [...ctx.state.orders, on] }); // act on a change only
  ctx.setState({ reason });
  ctx.setStore({});
  wakeAt(ctx, "tick", [S.doorbellUntil, S.presenceUntil, S.present && now + MIN]);
}

test("the doorbell's minutes end while somebody is there: nothing is switched; off 5 min after they leave", async () => {
  const t = await harness({ services: [porch] });
  await t.call("porch", "ring");
  await t.advance("10s");
  await t.call("porch", "presence", { on: true });
  await t.advance("8m");
  assert.deepEqual(
    [t.state("porch").on, t.state("porch").reason, t.state("porch").orders],
    [true, "presenceUntil", [true]],
  );
  await t.call("porch", "presence", { on: false });
  await t.restart({ downFor: "2m" }); // the reasons and the timer are durable
  await t.advance(2 * MIN + 59e3);
  assert.equal(t.state("porch").on, true);
  await t.advance("2s");
  assert.deepEqual(t.state("porch").orders, [true, false], "one on, one off");
});

test("wakeAt keeps one timer at the next end, and cancels it when nothing is ahead", async () => {
  let seen: any;
  const t = await harness({
    services: [
      defineService({
        id: "w",
        timers: { tick() {} },
        setup(ctx) {
          seen = ctx;
        },
      }),
    ],
  });
  const now = Date.now();
  assert.equal(wakeAt(seen, "tick", [null, now + 9000, now - 1, now + 3000, false]), now + 3000);
  assert.equal(seen.timer("tick").due, now + 3000);
  assert.equal(wakeAt(seen, "tick", [now - 5, null]), null);
  assert.equal(seen.timer("tick").due, null);
  await t.advance("1s");
});
