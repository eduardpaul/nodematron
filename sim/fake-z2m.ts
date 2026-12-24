// A stand-in for Zigbee2MQTT on a dev broker (no real devices are touched): publishes the
// bridge/devices of a real network (testdata/, IEEE addresses replaced), answers <device>/set like a bulb does, and
// keeps device states retained.

import { readFileSync } from "node:fs";
import mqtt from "mqtt";

const c = await mqtt.connectAsync(process.env.BROKER || "mqtt://127.0.0.1:1883", {
  protocolVersion: 5,
});
// DEVICES: another bridge/devices list (a JSON file), e.g. your own Zigbee2MQTT's
const devices = JSON.parse(
  readFileSync(
    process.env.DEVICES || new URL("../testdata/bridge-devices.json", import.meta.url),
    "utf8",
  ),
);
// each device starts as such a device would: a light off, a sensor quiet (from its exposes)
const has = (d: any, what: string) =>
  JSON.stringify(d.definition?.exposes || []).includes(`"${what}"`);
const state: Record<string, any> = {};
for (const d of devices) {
  if (d.type === "Coordinator") continue;
  state[d.friendly_name] = {
    ...(has(d, "light") ? { state: "OFF", brightness: 200 } : {}),
    ...(has(d, "occupancy") ? { occupancy: false } : {}),
    ...(has(d, "smoke") ? { smoke: false } : {}),
    ...(has(d, "battery") ? { battery: 95 } : {}),
    linkquality: 100,
  };
}
const pub = (t: string, p: any) => c.publish(t, JSON.stringify(p), { retain: true, qos: 1 });
pub("zigbee2mqtt/bridge/state", { state: "online" });
pub("zigbee2mqtt/bridge/devices", devices);
for (const [n, s] of Object.entries(state)) {
  pub(`zigbee2mqtt/${n}`, s);
  pub(`zigbee2mqtt/${n}/availability`, { state: "online" });
}
await c.subscribeAsync("zigbee2mqtt/+/set");
c.on("message", (topic, buf) => {
  const name = topic.split("/")[1]!;
  const patch = JSON.parse(buf.toString());
  if (patch.state === "TOGGLE") patch.state = state[name]?.state === "ON" ? "OFF" : "ON";
  state[name] = { ...(state[name] || {}), ...patch };
  setTimeout(() => pub(`zigbee2mqtt/${name}`, state[name]), 30); // a bulb answers a little later
});
console.log("[fake-z2m] ready");
