import { defineService } from "../../runtime/host.ts";
import { assert, harness, test } from "../../runtime/testing.ts";
import { inWindow, minuteOfDay, minutes, nextAt, since, windowEdge } from "./time.ts";

const MIN = 60e3;
const hhmm = (m: number) => {
  const x = ((m % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(x % 60).padStart(2, "0")}`;
};

test("minutes and windows, also across midnight; an empty window holds nothing", async () => {
  await harness({ at: "2026-03-10T12:00:00Z" });
  assert.equal(minutes("7:05"), 425);
  assert.throws(() => minutes("99:99"), /not a time/);
  const now = minuteOfDay();
  assert.equal(inWindow(hhmm(now - 10), hhmm(now + 10)), true);
  assert.equal(inWindow(hhmm(now + 10), hhmm(now + 20)), false);
  assert.equal(
    inWindow(hhmm(now + 10), hhmm(now - 10)),
    false,
    "the other side of a window across midnight",
  );
  assert.equal(inWindow(hhmm(now - 10), hhmm(now - 20)), true, "inside a window across midnight");
  assert.equal(inWindow(hhmm(now), hhmm(now)), false);
});

test("nextAt: later today, else tomorrow; windowEdge: the next start or end", async () => {
  await harness({ at: "2026-03-10T12:00:00Z" });
  const now = Date.now(),
    m = minuteOfDay();
  const soon = nextAt(hhmm(m + 30));
  assert.ok(soon > now && soon - now <= 30 * MIN);
  const tomorrow = nextAt(hhmm(m - 30));
  assert.ok(tomorrow - now > 23 * 60 * MIN);
  assert.equal(windowEdge(hhmm(m - 10), hhmm(m + 20)), nextAt(hhmm(m + 20)));
  assert.equal(windowEdge("08:00", "08:00"), null);
});

test("since: how long a condition has lasted, across a restart", async () => {
  const t = await harness();
  const svc = defineService({
    id: "away",
    store: { awaySince: null as number | null },
    commands: {
      look: {
        doc: "",
        args: { away: { type: "boolean", required: true } },
        run: (ctx, { away }) => since(ctx.store, "awaySince", away),
      },
    },
  });
  await t.start(svc);
  assert.equal(await t.call("away", "look", { away: true }), 0);
  await t.advance("10m");
  await t.restart({ downFor: "5m" });
  assert.equal(await t.call("away", "look", { away: true }), 15 * MIN);
  assert.equal(await t.call("away", "look", { away: false }), 0);
  assert.equal(t.store("away").awaySince, null);
});
