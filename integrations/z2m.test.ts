import { readFileSync } from "node:fs";
import { assert, harness, test } from "../runtime/testing.ts";
import z2m from "./z2m.ts";

const devices = JSON.parse(
  readFileSync(new URL("../testdata/bridge-devices.json", import.meta.url), "utf8"),
);

test("every paired device becomes device/<name>, its state mirrored, set and get typed from its exposes", async () => {
  const t = await harness();
  await t.publish("zigbee2mqtt/bridge/devices", devices, { retain: true });
  await t.publish("zigbee2mqtt/porch-light", { state: "OFF", brightness: 200 }, { retain: true });
  await t.start(z2m);
  assert.ok(t.state("z2m").devices.includes("porch-light"));
  assert.equal(t.state("device/porch-light").state, "OFF");
  await t.call("device/porch-light", "set", { state: "ON", brightness: 120 });
  assert.deepEqual(t.messages("zigbee2mqtt/porch-light/set").at(-1)!.payload, {
    state: "ON",
    brightness: 120,
  });
  assert.match(
    (await t.callRaw("device/porch-light", "set", { brightness: 999 })).error,
    /out of range/,
  );
  await t.call("device/porch-light", "get", {});
  assert.ok("state" in t.messages("zigbee2mqtt/porch-light/get").at(-1)!.payload);
  await t.publish("zigbee2mqtt/porch-light/availability", { state: "offline" });
  assert.equal(t.state("device/porch-light").available, false);
});
