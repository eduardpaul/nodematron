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

test("a light's set takes level %, fade and a hex colour; confirm waits for the report; refresh asks for everything", async () => {
  const t = await harness();
  await t.publish("zigbee2mqtt/bridge/devices", devices, { retain: true });
  await t.publish("zigbee2mqtt/porch-light", { state: "OFF", brightness: 200 }, { retain: true });
  await t.start(z2m);
  const meta = t.meta("device/porch-light");
  assert.ok(meta.commands.set.args.level);
  await t.call("device/porch-light", "set", { state: "ON", level: 50, fade: 2 });
  assert.deepEqual(t.messages("zigbee2mqtt/porch-light/set").at(-1)!.payload, {
    state: "ON",
    brightness: 127,
    transition: 2,
  });
  // a device that answers: confirmed
  t.mqtt.on("zigbee2mqtt/porch-light/set", (m) => [
    "zigbee2mqtt/porch-light",
    { state: m.payload.state, brightness: m.payload.brightness ?? 127 },
  ]);
  const ok = await t.call("device/porch-light", "set", { state: "OFF", confirm: true });
  assert.equal(ok.confirmed, true);
  assert.equal(t.state("device/porch-light").state, "OFF");
  const off = t.mqtt.on("zigbee2mqtt/porch-light/set", () => null);
  off();
  await t.call("device/porch-light", "refresh");
  assert.ok("state" in t.messages("zigbee2mqtt/porch-light/get").at(-1)!.payload);
});

test("a set nobody confirms answers confirmed: false after confirmMs", async () => {
  const t = await harness();
  await t.publish("zigbee2mqtt/bridge/devices", devices, { retain: true });
  await t.start(z2m);
  const r = await t.call("device/porch-light", "set", {
    state: "ON",
    confirm: true,
    confirmMs: 1000,
  });
  assert.equal(r.confirmed, false);
});

test("an unpaired device stops being advertised at once; its state stays; paired again, it is back", async () => {
  const t = await harness();
  await t.publish("zigbee2mqtt/bridge/devices", devices, { retain: true });
  await t.start(z2m);
  assert.equal(t.retained("home/device/garden-light/$status"), "online");
  const without = devices.filter((d: any) => d.friendly_name !== "garden-light");
  await t.publish("zigbee2mqtt/bridge/devices", without, { retain: true });
  assert.equal(t.retained("home/device/garden-light/$status"), undefined);
  assert.equal(t.retained("home/device/garden-light/$meta"), undefined);
  assert.ok(!t.state("z2m").devices.includes("garden-light"));
  assert.equal(t.retained("home/device/porch-light/$status"), "online", "the others run on");
  await t.publish("zigbee2mqtt/bridge/devices", devices, { retain: true });
  assert.equal(t.retained("home/device/garden-light/$status"), "online");
});

test("a device unpaired while the runtime was down is no longer advertised once it is back", async () => {
  const t = await harness();
  await t.publish("zigbee2mqtt/bridge/devices", devices, { retain: true });
  await t.start(z2m);
  const without = devices.filter((d: any) => d.friendly_name !== "garden-light");
  await t.restart({ services: [] });
  await t.publish("zigbee2mqtt/bridge/devices", without, { retain: true });
  await t.start(z2m);
  assert.equal(t.retained("home/device/garden-light/$meta"), undefined);
  assert.equal(t.retained("home/device/garden-light/$status"), undefined);
});
