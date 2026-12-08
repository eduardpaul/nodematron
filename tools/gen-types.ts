// Regenerates a services directory's types (<dir>/services.d.ts) from the services' own code,
// without a broker: every service in the directory starts in memory (fake clock, no network), and
// the $meta they publish becomes the Services interface that types ctx.call, ctx.watch, ctx.event$…
//   bun tools/gen-types.ts [servicesDir] [out] [devices.json]
//   servicesDir  services (yours)
//   out          <servicesDir>/services.d.ts (the directory's tsconfig.json and the studio read it there)
//   devices.json Zigbee2MQTT's bridge/devices, so each device gets typed state and `set`:
//                <servicesDir>/bridge-devices.json if there is one (a copy of the retained
//                zigbee2mqtt/bridge/devices); none otherwise
// Deterministic: CI and agents get the same file. (A running runtime with TYPES_OUT writes the
// same thing from the live broker, including services of other runtimes and the real devices.)
import "../runtime/pin.ts"; // first: `nodematron` imports are this framework (runtime/pin.ts)
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeTypes } from "../runtime/host.ts";
import { harness } from "../runtime/testing.ts";

const dir = process.argv[2] || "services";
const out = process.argv[3] || join(dir, "services.d.ts");
const devicesFile =
  process.argv[4] ||
  (existsSync(join(dir, "bridge-devices.json")) ? join(dir, "bridge-devices.json") : null);
if (!existsSync(dir)) {
  console.error(`no services directory ${dir} (to start one: cp -r starter ${dir})`);
  process.exit(2);
}
const t = await harness();
t.http.on("*", /.*/, { status: 503, body: "no network while generating types" });
if (devicesFile) {
  await t.publish("zigbee2mqtt/bridge/devices", JSON.parse(readFileSync(devicesFile, "utf8")), {
    retain: true,
  });
  await t.publish("zigbee2mqtt/bridge/state", { state: "online" }, { retain: true });
}
const r = await t.host.loadDir(resolve(dir));
await t.advance("5s");
const metas = [...t.host.registry.values()].filter((m) => !m.id.startsWith("runtime/"));
const written = writeTypes(metas, out);
await t.close();
console.log(
  `${out}: ${metas.length} services${written ? "" : " (unchanged)"}${devicesFile ? `, devices from ${devicesFile}` : ""}${r.failed.length ? `; did not start: ${r.failed.join(", ")} (see above)` : ""}`,
);
if (r.failed.length) for (const l of t.logs.filter((l) => /ERROR/.test(l))) console.log(l);
process.exit(r.failed.length ? 1 : 0);
