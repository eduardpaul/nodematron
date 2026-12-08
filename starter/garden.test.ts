// The garden light's tests: in memory, with a fake clock, a fake sun and a fake light.
//   .tools/bun test/run.ts garden        (in the container: docker compose run --rm nodematron test garden)
import { assert, harness, test } from "nodematron/runtime/testing.ts";
import garden from "./garden.ts";

async function scene(o: { at?: string; dark?: boolean; settings?: Record<string, any> } = {}) {
  const t = await harness({
    at: o.at ?? "2026-12-02T17:00:00+01:00",
    settings: { garden: o.settings ?? {} },
  });
  const sun = await t.fake({ id: "sun", state: { dark: o.dark ?? false } });
  const bulb = await t.device("garden-light", { state: "OFF" });
  await t.start(garden);
  return { t, sun, bulb };
}

test("at dusk the garden light goes on, and off 4 hours later", async () => {
  const { t, sun, bulb } = await scene();
  assert.equal(bulb.calls.length, 0, "nothing by day");
  await sun.set({ dark: true });
  assert.equal(bulb.lastSet().state, "ON");
  assert.deepEqual(t.events("garden", "switched").at(-1), { on: true, reason: "dusk" });
  await t.advance("239m");
  assert.equal(bulb.lastSet().state, "ON");
  await t.advance("1m");
  assert.equal(bulb.lastSet().state, "OFF");
  assert.equal(t.state("garden").reason, "timer");
});

test("a restart at night is not a new dusk, and the off timer still fires on time", async () => {
  const { t, sun, bulb } = await scene();
  await sun.set({ dark: true });
  await t.advance("1h");
  await t.restart({ downFor: "10m" });
  assert.equal(bulb.calls.filter((c) => c.command === "set").length, 1, "not switched on again");
  await t.advance("170m");
  assert.equal(bulb.lastSet().state, "OFF");
});

test("on and off by hand; minutes and the light are settings set in the app", async () => {
  const { t, bulb } = await scene({ settings: { minutes: 30 } });
  await t.call("garden", "on");
  assert.equal(bulb.lastSet().state, "ON");
  await t.advance("30m");
  assert.equal(bulb.lastSet().state, "OFF");
  await t.call("garden", "on", { minutes: 5 });
  await t.call("garden", "off");
  assert.equal(t.timers("garden").length, 0, "off by hand drops the timer");
  const other = await t.device("porch-light", { state: "OFF" });
  await t.call("garden", "settings", { light: "device/porch-light" });
  await t.advance("100ms");
  await t.call("garden", "on");
  assert.equal(other.lastSet().state, "ON");
});

test("minutes out of range are refused", async () => {
  const { t } = await scene();
  assert.match((await t.callRaw("garden", "on", { minutes: 0 })).error, /out of range/);
});
