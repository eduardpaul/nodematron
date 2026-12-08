// The starter, end to end: a copy of starter/ runs in a real runtime process on the dev broker
// (npm run broker, or the broker CI starts), in a dry run, and is driven over MQTT like a client
// would: it starts, a command runs and reaches a device, a wrong argument is refused with a code,
// a saved file reloads in place and says so on the runtime's reload topic. What the in-memory tests cannot show: a process, a broker.
//   .tools/bun tools/e2e-starter.ts      (exit 0: every check passed)
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checks,
  cleanRoot,
  devBus,
  freePort,
  sleep,
  spawnRuntime,
  waitFor,
} from "../runtime/live.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const ROOT = "e2estarter";
const { check, done } = checks();

// the starter in a directory laid out like the image: runtime/ and integrations/ next to services/
const app = mkdtempSync(join(tmpdir(), "nodematron-e2e-"));
symlinkSync(join(REPO, "runtime"), join(app, "runtime"), "dir");
symlinkSync(join(REPO, "integrations"), join(app, "integrations"), "dir");
const dir = join(app, "services");
mkdirSync(dir);
for (const f of ["garden.ts", "sun.ts", "home.ts"])
  writeFileSync(join(dir, f), readFileSync(join(REPO, "starter", f)));
// a stand-in for the garden light: reports what it is told
const light = (title: string) =>
  `import { defineService } from "../runtime/host.ts";
export default defineService({ id: "device/garden-light", kind: "device", title: ${JSON.stringify(title)},
  provides: ["device"], state: { available: true, state: "OFF" } as Record<string, any>,
  commands: { set: { doc: "Sets the light", args: { "*": { type: "any" } }, run(ctx, a) { ctx.setState(a); return { sent: a }; } } } });
`;
writeFileSync(join(dir, "garden-light.ts"), light("Garden light (stand-in)"));

const bus = await devBus(ROOT, "e2e-starter");
await cleanRoot(bus, ROOT);
const rt = await spawnRuntime(dir, {
  root: ROOT,
  id: "e2e",
  port: await freePort(),
  env: { WATCH: "1" },
  log: join(app, "runtime.log"),
});
let code = 1;
try {
  check("the runtime starts and says it is online", rt.online);
  const garden = await waitFor(bus, `${ROOT}/garden/$status`, (m) => m.text === "online", 15000);
  check("the starter's automation runs", !!garden);
  const sun = await waitFor(bus, `${ROOT}/sun/state`, (m) => typeof m.payload?.dark === "boolean");
  check("sun publishes its state", !!sun);

  const r = await bus.request(`${ROOT}/garden/cmd/on`, { minutes: 5 }, { timeoutMs: 10000 });
  check("a command runs", r.payload?.ok === true, JSON.stringify(r.payload));
  const lit = await waitFor(
    bus,
    `${ROOT}/device/garden-light/state`,
    (m) => m.payload?.state === "ON",
  );
  check("it reaches the device", !!lit);
  const st = await waitFor(bus, `${ROOT}/garden/state`, (m) => m.payload?.on === true);
  check("its state says so", !!st);

  const bad = await bus.request(`${ROOT}/garden/cmd/on`, { minutes: 0 }, { timeoutMs: 10000 });
  check(
    "a wrong argument is refused with a code",
    bad.payload?.code === "invalid",
    bad.payload?.error,
  );

  // a saved file reloads: its result is on the runtime's reload topic
  await sleep(300);
  writeFileSync(join(dir, "garden-light.ts"), light("Garden light (reloaded)"));
  const reload = await waitFor(
    bus,
    `${ROOT}/$runtime/e2e/reload`,
    (m) => m.payload?.file === "garden-light.ts" && m.payload?.ok === true,
    15000,
  );
  check("a saved file reloads, and says so", !!reload);
  const meta = await waitFor(
    bus,
    `${ROOT}/device/garden-light/$meta`,
    (m) => m.payload?.title === "Garden light (reloaded)",
  );
  check("the new version runs", !!meta);
  const kept = await waitFor(
    bus,
    `${ROOT}/device/garden-light/state`,
    (m) => m.payload?.state === "ON",
  );
  check("its state carried over", !!kept);
  // a kill -9: no clean stop, so only the broker can say it (each service's last will)
  rt.child.kill("SIGKILL");
  const dead = await waitFor(bus, `${ROOT}/garden/$status`, (m) => m.text === "offline", 10000);
  check("killed (kill -9), its services read offline", !!dead);
  code = done();
} finally {
  await rt.stop();
  await cleanRoot(bus, ROOT);
  await bus.close();
  rmSync(app, { recursive: true, force: true });
}
process.exit(code);
