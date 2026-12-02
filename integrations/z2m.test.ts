import { readFileSync } from "node:fs";
import { test, harness, assert } from "../runtime/testing.ts";
import z2m from "./z2m.ts";

const devices = JSON.parse(readFileSync(new URL("../testdata/bridge-devices.json", import.meta.url), "utf8"));

test("every paired device becomes device/<name>, its state mirrored, set and get typed from its exposes", async () => {
  const t = await harness();
  await t.publish("zigbee2mqtt/bridge/devices", devices, { retain: true });
  await t.publish("zigbee2mqtt/luz-entrada", { state: "OFF", brightness: 200 }, { retain: true });
  await t.start(z2m);
  assert.ok(t.state("z2m").devices.includes("luz-entrada"));
  assert.equal(t.state("device/luz-entrada").state, "OFF");
  await t.call("device/luz-entrada", "set", { state: "ON", brightness: 120 });
  assert.deepEqual(t.messages("zigbee2mqtt/luz-entrada/set").at(-1)!.payload, { state: "ON", brightness: 120 });
  assert.match((await t.callRaw("device/luz-entrada", "set", { brightness: 999 })).error, /out of range/);
  await t.call("device/luz-entrada", "get", {});
  assert.ok("state" in t.messages("zigbee2mqtt/luz-entrada/get").at(-1)!.payload);
  await t.publish("zigbee2mqtt/luz-entrada/availability", { state: "offline" });
  assert.equal(t.state("device/luz-entrada").available, false);
});
