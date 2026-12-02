// A stand-in for Zigbee2MQTT on the POC broker (no real devices are touched): publishes the
// real bridge/devices (captured from the house), answers <device>/set like a bulb does, and
// keeps device states retained.
import mqtt from "mqtt";
import { readFileSync } from "node:fs";

const c = await mqtt.connectAsync(process.env.BROKER || "mqtt://127.0.0.1:18830", { protocolVersion: 5 });
const devices = JSON.parse(readFileSync(new URL("../testdata/bridge-devices.json", import.meta.url), "utf8"));
const state: Record<string, any> = {
  "luz-entrada": { state: "OFF", brightness: 200, linkquality: 120 },
  "luz-jardin": { state: "OFF", brightness: 254, linkquality: 90 },
  "humo-cocina": { battery: 90, smoke: false, linkquality: 60 },
  "movimiento-entrada": { battery: 100, occupancy: false, linkquality: 70 },
};
const pub = (t: string, p: any) => c.publish(t, JSON.stringify(p), { retain: true, qos: 1 });
pub("zigbee2mqtt/bridge/state", { state: "online" });
pub("zigbee2mqtt/bridge/devices", devices);
for (const [n, s] of Object.entries(state)) { pub(`zigbee2mqtt/${n}`, s); pub(`zigbee2mqtt/${n}/availability`, { state: "online" }); }
await c.subscribeAsync("zigbee2mqtt/+/set");
c.on("message", (topic, buf) => {
  const name = topic.split("/")[1];
  const patch = JSON.parse(buf.toString());
  if (patch.state === "TOGGLE") patch.state = state[name]?.state === "ON" ? "OFF" : "ON";
  state[name] = { ...(state[name] || {}), ...patch };
  setTimeout(() => pub(`zigbee2mqtt/${name}`, state[name]), 30); // a bulb answers a little later
});
console.log("[fake-z2m] ready");
