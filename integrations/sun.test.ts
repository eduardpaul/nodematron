import { assert, harness, test } from "../runtime/testing.ts";
import home from "./home.ts";
import sun from "./sun.ts";

test("dark from sunset + 30 min, and it wakes by itself at the edge", async () => {
  const t = await harness({ at: "2026-12-02T17:00:00+01:00", services: [home, sun] });
  assert.equal(t.state("sun").dark, false);
  const sunset = Date.parse(t.state("sun").sunset);
  await t.advanceTo(sunset + 29 * 60e3);
  assert.equal(t.state("sun").dark, false);
  await t.advance("2m");
  assert.equal(t.state("sun").dark, true);
  assert.deepEqual(t.events("sun", "changed").at(-1), { dark: true });
});

test("override: pretend it is dark, then back to the real sun", async () => {
  const t = await harness({ at: "2026-12-02T12:00:00+01:00", services: [home, sun] });
  assert.equal((await t.call("sun", "override", { dark: true })).dark, true);
  assert.equal(t.state("sun").dark, true);
  await t.call("sun", "override", { dark: null });
  assert.equal(t.state("sun").dark, false);
});
