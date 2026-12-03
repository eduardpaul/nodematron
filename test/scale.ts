// What one more automation costs: the real services plus N generated ones (each watches every
// device and the sun, has a command and a durable timer). Prints runtime RSS for N = 0 and N.
// "rx": the generated ones use streams instead (combineLatest of the sun and every device,
// debounced, distinct).
//   .tools/bun test/scale.ts 50 [rx]   |   node test/scale.ts 50 [rx]
// "The real services": a copy of services/ (SCALE_SERVICES to choose another directory).
import { type ChildProcess, spawn } from "node:child_process";

// children die with the test, also on an error or Ctrl-C
const children = new Set<ChildProcess>();
process.on("exit", () => {
  for (const c of children) c.kill("SIGKILL");
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Bus } from "../runtime/bus.ts";

// weather asks a closed port, not the internet (first settings, as if set in the app)
const SETTINGS = ".run/scale-settings.json";
mkdirSync(".run", { recursive: true });
writeFileSync(SETTINGS, JSON.stringify({ weather: { url: "http://127.0.0.1:9/" } }));

const N = Number(process.argv[2] || 50);
const SRC = process.env.SCALE_SERVICES || "services";
if (!existsSync(SRC)) {
  console.error(`scale: no ${SRC}/ (the services it runs: SCALE_SERVICES)`);
  process.exit(2);
}
const RX = process.argv[3] === "rx";
const isBun = !!(globalThis as any).Bun;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BROKER = "mqtt://127.0.0.1:18830"; // a dev broker (npm run broker), passed to the children too: never the default
const bus = await Bus.connect(BROKER, "home", "scale");
const call = async (id: string, cmd: string, args: any = {}) =>
  (await bus.request(`home/${id}/cmd/${cmd}`, args, { timeoutMs: 300 })).payload;

async function measure(n: number) {
  const dir = `.run/services-scale-${n}`;
  rmSync(dir, { recursive: true, force: true });
  cpSync(realpathSync(SRC), dir, { recursive: true });
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".ts")))
    writeFileSync(
      `${dir}/${f}`,
      readFileSync(`${dir}/${f}`, "utf8")
        .replaceAll('"../runtime/', '"../../runtime/')
        .replaceAll('"../integrations/', '"../../integrations/'),
    );
  for (let i = 0; i < n; i++)
    writeFileSync(
      `${dir}/auto-${i}.ts`,
      RX
        ? `
import { defineService } from "../../runtime/host.ts";
import { combineLatest, map, debounceTime, distinctUntilChanged, scan, startWith } from "../../runtime/rx.ts";
export default defineService({
  id: "auto-${i}", kind: "automation", title: "Generated ${i}",
  state: { seen: 0, dark: false, last: null },
  commands: { poke: { doc: "Poke", args: { n: { type: "number" } }, run(ctx, { n }) { ctx.timer("t").in(60000, { n }); return { ok: true }; } } },
  timers: { t(ctx, d) { ctx.setState({ last: d }); } },
  setup(ctx) {
    const dark$ = ctx.state$("sun").pipe(map((s) => !!s.dark), distinctUntilChanged());
    const seen$ = ctx.states$("device/+").pipe(scan((n) => n + 1, 0), startWith(0));
    ctx.react(combineLatest([dark$, seen$]).pipe(debounceTime(50)), ([dark, seen]) => ctx.setState({ dark, seen }));
  },
});`
        : `
import { defineService } from "../../runtime/host.ts";
export default defineService({
  id: "auto-${i}", kind: "automation", title: "Generated ${i}",
  state: { seen: 0, dark: false, last: null },
  commands: { poke: { doc: "Poke", args: { n: { type: "number" } }, run(ctx, { n }) { ctx.timer("t").in(60000, { n }); return { ok: true }; } } },
  timers: { t(ctx, d) { ctx.setState({ last: d }); } },
  setup(ctx) {
    ctx.watch("sun", (s) => ctx.setState({ dark: !!s.dark }));
    ctx.watch("device/+", () => ctx.setState({ seen: ctx.state.seen + 1 }));
  },
});`,
    );
  const sim = spawn(process.execPath, ["sim/fake-z2m.ts"], {
    stdio: "ignore",
    env: { ...process.env, BROKER },
  });
  children.add(sim);
  await sleep(500);
  const t = performance.now();
  const rt = spawn(process.execPath, [...(isBun ? [] : ["--expose-gc"]), "runtime/main.ts", dir], {
    stdio: "ignore",
    env: { ...process.env, BROKER, HTTP_PORT: "0", SETTINGS_FILE: SETTINGS },
  });
  children.add(rt);
  let ok = false;
  for (let i = 0; i < 100 && !ok; i++) {
    try {
      ok = (
        await call(
          n ? `auto-${n - 1}` : "home",
          n ? "poke" : "set",
          n ? { n: 1 } : { name: "Casa" },
        )
      )?.ok;
    } catch {
      await sleep(20);
    }
  }
  const startMs = performance.now() - t;
  await sleep(2000);
  const s = (await call("runtime/main", "stats")).value;
  rt.kill();
  sim.kill();
  await sleep(500);
  return { ...s, startMs };
}

const a = await measure(0),
  b = await measure(N);
console.log(
  `${a.engine}: ${a.services} services ${a.rssMB} MB (start ${a.startMs.toFixed(0)} ms) | ${b.services} services ${b.rssMB} MB (start ${b.startMs.toFixed(0)} ms) => ${((b.rssMB - a.rssMB) / N).toFixed(2)} MB per automation${RX ? " (streams)" : ""}`,
);
await bus.close();
process.exit(0);
