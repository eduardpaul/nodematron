// What a house costs the runtime, in memory (no broker, real clock): starting it, messages going
// through its services, and commands. The same house runs on any checkout of the framework, so a
// change can be compared with what was there before.
//   .tools/bun bench/house.ts                       this checkout
//   .tools/bun bench/house.ts trace                 with the trace service (in memory)
//   .tools/bun bench/house.ts trace=disk            the trace writing to a directory (DATA_DIR)
//   FRAMEWORK=/path/to/another/checkout .tools/bun bench/house.ts [trace]
//   BROKER=mqtt://127.0.0.1:18831 .tools/bun bench/house.ts      through a real mosquitto, set up
//                                                   as the compose file's (the dev broker saves to
//                                                   disk on every retained message: too slow to
//                                                   tell anything). A throwaway one for this:
//     docker run -d --rm --name nodematron-bench -p 127.0.0.1:18831:1883 eclipse-mosquitto:2 sh -c \
//       'printf "listener 1883\nallow_anonymous true\nset_tcp_nodelay true\n" > /tmp/m.conf && exec mosquitto -c /tmp/m.conf'
//                                                   Only on this machine, never the house's (1883).
//   DEVICES=40 AUTOMATIONS=30 MESSAGES=3000 COMMANDS=3000 RUNS=5   the house's size and the load
// The house: DEVICES devices that mirror a foreign topic into their state, and AUTOMATIONS
// automations that each watch every device and the sun, with a command and a durable timer. One
// device report is 1 + AUTOMATIONS turns and as many retained states. Prints the median of RUNS.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

process.env.LOG_LEVEL ??= "error";
const F = resolve(process.env.FRAMEWORK || join(import.meta.dirname, ".."));
const { Bus } = await import(`${F}/runtime/bus.ts`);
const { Host, defineService } = await import(`${F}/runtime/host.ts`);
const num = (name: string, def: number) => Number(process.env[name] || def);
const D = num("DEVICES", 40),
  A = num("AUTOMATIONS", 30),
  M = num("MESSAGES", 3000),
  K = num("COMMANDS", 3000),
  RUNS = num("RUNS", 5);
const TRACE = process.argv[2]?.startsWith("trace") ? process.argv[2] : "";
const BROKER = process.env.BROKER;
if (BROKER && !/\/\/(127\.0\.0\.1|localhost):(?!1883$)\d+$/.test(BROKER)) {
  console.error("bench: only a throwaway broker on this machine (not port 1883): see the top");
  process.exit(2);
}
const dataDir = TRACE === "trace=disk" ? mkdtempSync(join(tmpdir(), "bench-house-")) : null;
process.on("exit", () => dataDir && rmSync(dataDir, { recursive: true, force: true }));

const tick = () => new Promise<void>((r) => setImmediate(r));
/** Waits until `done`, a minute at most: a message lost on the way must not hang the bench. */
async function until(done: () => boolean, what: string) {
  const end = performance.now() + 60_000;
  while (!done()) {
    if (performance.now() > end) throw new Error(`bench: ${what} did not finish in a minute`);
    await tick();
  }
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const gc = () => (globalThis as any).Bun?.gc(true) ?? (globalThis as any).gc?.();

const device = (i: number) =>
  defineService({
    id: `device/d${i}`,
    kind: "device",
    state: { n: 0, battery: 100, linkquality: 120 },
    commands: {
      set: { doc: "", args: { n: { type: "number" } }, run: (ctx: any, a: any) => ctx.setState(a) },
    },
    setup(ctx: any) {
      ctx.on(`mqtt:zigbee2mqtt/d${i}`, (m: any) => ctx.setState(m.payload));
    },
  });
const sun = defineService({ id: "sun", state: { dark: false } });
const automation = (i: number) =>
  defineService({
    id: `auto-${i}`,
    kind: "automation",
    state: { seen: 0, dark: false, last: null as any },
    store: { history: [] as number[] },
    commands: {
      poke: {
        doc: "",
        args: { n: { type: "number" } },
        run(ctx: any, { n }: any) {
          ctx.timer("t").in(60_000, { n });
          return { ok: true };
        },
      },
    },
    timers: { t: (ctx: any, d: any) => ctx.setState({ last: d }) },
    setup(ctx: any) {
      ctx.watch("sun", (s: any) => ctx.setState({ dark: !!s.dark }));
      ctx.watch("device/+", () => ctx.setState({ seen: ctx.state.seen + 1 }));
    },
  });

async function run(n: number) {
  // a root of its own per run, so a real broker's retained messages of the last run are not seen
  const name = `bench-${process.pid}-${n}`;
  const url = BROKER || `memory://${name}`;
  const root = BROKER ? name : "home";
  const bus = await Bus.connect(url, root, "runtime-bench");
  const host = new Host(bus, root, "bench", {
    io: { env: (k: string) => (k === "DATA_DIR" ? (dataDir ?? undefined) : process.env[k]) },
  });
  if ("statusWills" in host) host.statusWills = true; // as a real runtime: a will per service
  await host.init();
  const specs = [
    sun,
    ...Array.from({ length: D }, (_, i) => device(i)),
    ...Array.from({ length: A }, (_, i) => automation(i)),
  ];
  if (TRACE) specs.push((await import(`${F}/integrations/trace.ts`)).default);
  let t = performance.now();
  for (const s of specs) await host.startSpec(s);
  const startMs = performance.now() - t;
  const autos = Array.from({ length: A }, (_, i) => host.instances.get(`auto-${i}`));
  // the first states of the devices reach every automation
  await until(() => autos.every((a: any) => a.state.seen >= D), "the start");
  // what another client sees: a report is through the house when every automation's new state
  // has come back from the broker, not when the runtime has only handed it over
  const outside = await Bus.connect(url, root, "outside");
  const seen = new Map<string, number>();
  outside.subscribe(`${root}/+/state`, (m: any) => {
    if (typeof m.payload?.seen === "number") seen.set(m.topic, m.payload.seen);
  });
  await outside.sync();
  const published = (i: number) => seen.get(`${root}/auto-${i}/state`) ?? 0;

  // ---- reports from devices: each goes through its device and every automation
  await until(() => autos.every((a: any, i: number) => published(i) >= a.state.seen), "quiet");
  const base = autos.map((a: any) => a.state.seen);
  t = performance.now();
  for (let i = 0; i < M; i++)
    outside.client.publish(`zigbee2mqtt/d${i % D}`, JSON.stringify({ n: i + 1, battery: 99 }), {
      qos: BROKER ? 1 : 0,
    });
  await until(() => base.every((b: number, i: number) => published(i) >= b + M), "the reports");
  const floodMs = performance.now() - t;

  // ---- commands, one after the other: the round trip
  const lat: number[] = [];
  for (let i = 0; i < K; i++) {
    const t0 = performance.now();
    await outside.request(`${root}/auto-${i % A}/cmd/poke`, { n: i });
    lat.push(performance.now() - t0);
  }
  lat.sort((a, b) => a - b);
  await tick();
  gc();
  const mem = process.memoryUsage();
  await host.stopAll();
  await outside.close();
  await bus.close();
  return {
    startMs,
    turnsPerS: (M * (1 + A)) / (floodMs / 1000),
    reportMs: floodMs / M,
    cmdUs: (lat.reduce((s, x) => s + x, 0) / K) * 1000,
    cmdP99Us: lat[Math.floor(K * 0.99)]! * 1000,
    rssMB: mem.rss / 1048576,
    heapMB: mem.heapUsed / 1048576,
  };
}

const runs: Awaited<ReturnType<typeof run>>[] = [];
for (let i = 0; i < RUNS; i++) runs.push(await run(i));
const m = (k: keyof (typeof runs)[number]) => median(runs.map((r) => r[k]));
console.log(
  `${F.split("/").slice(-1)[0]!.padEnd(12)} ${(BROKER ? "mosquitto" : "in memory").padEnd(10)} ${(TRACE || "no trace").padEnd(10)} start ${m("startMs").toFixed(0).padStart(4)} ms | ${Math.round(m("turnsPerS")).toString().padStart(6)} turns/s, a report through the house ${m("reportMs").toFixed(2)} ms | command ${m("cmdUs").toFixed(0).padStart(4)} µs (p99 ${m("cmdP99Us").toFixed(0)}) | heap ${m("heapMB").toFixed(0)} MB, rss ${m("rssMB").toFixed(0)} MB`,
);
process.exit(0);
