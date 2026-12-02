// End-to-end check of the architecture on the POC broker. Runs with the runtime it is
// started with:  .tools/bun test/e2e.ts   |   node test/e2e.ts
// It clears the broker's retained messages, starts the fake Zigbee2MQTT and a runtime on a
// copy of your services/ (E2E_SERVICES; edited for the hot-reload step: it expects the house's
// automations, luz, casa, baterías…), and kills/restarts both the runtime and
// the broker along the way.
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { cpSync, realpathSync, rmSync, readFileSync, writeFileSync, mkdirSync, createWriteStream, existsSync, readdirSync } from "node:fs";
import { Bus, type Msg } from "../runtime/bus.ts";

const isBun = !!(globalThis as any).Bun;
// baterías keeps quiet from 22:00 to 9:00: run the runtime in a zone where it is midday now
const MIDDAY_TZ = (() => { const n = 12 - new Date().getUTCHours(); return n === 0 ? "UTC" : `Etc/GMT${n > 0 ? "-" : "+"}${Math.abs(n > 14 ? n - 24 : n < -12 ? n + 24 : n)}`; })();
const Z = (m: any) => m.payload?.zones?.entrada || {};
const engine = isBun ? `bun ${(globalThis as any).Bun.version}` : `node ${process.versions.node}`;
const TYPES = ".run/e2e-types/services.d.ts";
// children die with the test, also on an error or Ctrl-C (a stray runtime would answer twice)
const children = new Set<ChildProcess>();
process.on("exit", () => { for (const c of children) c.kill("SIGKILL"); });
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));
// first settings of the services (as if set in the app): weather asks a closed port, not the internet
const SETTINGS = ".run/e2e-settings.json";
mkdirSync(".run", { recursive: true });
writeFileSync(SETTINGS, JSON.stringify({ weather: { url: "http://127.0.0.1:9/" } }));
const run = (args: string[], log: string): ChildProcess => {
  const p = spawn(process.execPath, [...(isBun ? [] : ["--expose-gc"]), ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TZ: MIDDAY_TZ, HTTP_PORT: "0", WATCH: "1", TYPES_OUT: TYPES, SETTINGS_FILE: SETTINGS } }); // weather: no internet in tests
  const out = createWriteStream(log, { flags: "a" });
  p.stdout!.pipe(out); p.stderr!.pipe(out);
  children.add(p);
  return p;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => { results.push([name, ok, detail]); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };

mkdirSync(".run", { recursive: true });
const DIR = ".run/services-e2e";
rmSync(DIR, { recursive: true, force: true });
const SRC = process.env.E2E_SERVICES || "services";
if (!existsSync(SRC)) { console.error(`e2e: no ${SRC}/ (the services it runs: E2E_SERVICES)`); process.exit(2); }
cpSync(realpathSync(SRC), DIR, { recursive: true });
// the copy imports ../runtime and ../integrations: keep them resolving one level deeper
for (const f of readdirSync(DIR).filter((f) => f.endsWith(".ts")))
  writeFileSync(`${DIR}/${f}`, readFileSync(`${DIR}/${f}`, "utf8").replaceAll('"../runtime/', '"../../runtime/').replaceAll('"../integrations/', '"../../integrations/'));
rmSync(".run/e2e.log", { force: true });
rmSync(TYPES, { force: true });

const bus = await Bus.connect("mqtt://127.0.0.1:18830", "home", "e2e");
const call = async (id: string, cmd: string, args: any = {}) => (await bus.request(`home/${id}/cmd/${cmd}`, args, { timeoutMs: 8000 })).payload;
function waitFor(filter: string, pred: (m: Msg) => boolean, ms = 5000): Promise<Msg | null> {
  return new Promise((resolve) => {
    let done = false;
    const off = bus.subscribe(filter, (m) => { if (!done && pred(m)) { done = true; off(); resolve(m); } });
    setTimeout(() => { if (!done) { done = true; off(); resolve(null); } }, ms);
  });
}

// 0. clean slate: drop every retained message
{
  const topics = new Set<string>();
  const off = bus.subscribe("#", (m) => { if (m.retain && m.text !== "") topics.add(m.topic); });
  await bus.sync(); await sleep(300); off();
  for (const t of topics) bus.client.publish(t, "", { retain: true, qos: 1 });
  await bus.sync();
}

// 1. start
let t0 = performance.now();
const sim = run(["sim/fake-z2m.ts"], ".run/e2e.log");
await waitFor("zigbee2mqtt/bridge/devices", () => true);
t0 = performance.now();
let rt = run(["runtime/main.ts", DIR], ".run/e2e.log");
const ready = await waitFor("home/device/luz-entrada/$meta", () => true, 10000);
const startMs = performance.now() - t0;
await waitFor("home/luz/$status", (m) => m.text === "online");
check("runtime starts and every service is up", !!ready, `${startMs.toFixed(0)} ms to the last device`);

// 2. discovery: services describe themselves; devices get typed commands from their exposes
const metas = new Map<string, any>();
for (const f of ["home/+/$meta", "home/+/+/$meta"]) bus.subscribe(f, (m) => m.payload && metas.set(m.payload.id, m.payload));
await bus.sync(); await sleep(200);
const bulbArgs = metas.get("device/luz-entrada")?.commands?.set?.args || {};
check("services discovered through $meta", metas.size >= 14, `${metas.size} services`);
check("device commands typed from Zigbee2MQTT exposes", bulbArgs.brightness?.max === 254 && bulbArgs.state?.values?.includes("ON"));

// 3. night + doorbell -> entrance light; latency; why
await call("sun", "override", { dark: true });
await call("luz", "config", { doorbellMinutes: 2 / 60 });
const bulbOn = waitFor("zigbee2mqtt/luz-entrada", (m) => m.payload?.state === "ON");
const entradaOn = waitFor("home/luz/state", (m) => Z(m).on === true && Z(m).reason === "timbre");
let t = performance.now();
bus.client.publish("hap/doorbell/event/press", "1");
const b1 = await bulbOn; const bulbMs = performance.now() - t;
const e1 = await entradaOn;
check("doorbell at night switches the bulb on", !!b1 && !!e1, `press -> bulb set ${bulbMs.toFixed(1)} ms (incl. the fake bulb's 30 ms)`);
const why = (await call("trace", "why", { service: "luz" })).value || [];
check("trace explains it", why.length >= 2 && why[0].startsWith("home/luz/state") && why.some((l: string) => /^(hap\/doorbell|home\/doorbell|zigbee2mqtt\/luz-entrada)/.test(l)), why.map((l: string) => l.split("  ")[0]).join(" <- "));
const off1 = await waitFor("home/luz/state", (m) => Z(m).on === false && Z(m).reason === "", 6000);
check("durable timer switches it off", !!off1);

// 3b. a person at the door: a short blip does not count; a presence with a short gap that lasts
// motionSeconds does; while they stay it stays on, and it goes off motionMinutes after the
// presence ends (their last motion + the gap)
await call("luz", "config", { motionSeconds: 1, motionGapSeconds: 0.4, motionGuardSeconds: 0.1, motionMinutes: 2 / 60 });
const motion = (on: boolean) => bus.client.publish("hap/doorbell/event/motiondetected", String(on));
const blip = waitFor("home/luz/state", (m) => Z(m).on === true, 1800);
motion(true); await sleep(500); motion(false);
check("a short motion blip does not light it", !(await blip));
const person = waitFor("home/luz/state", (m) => Z(m).on === true && Z(m).reason === "movimiento", 4000);
t = performance.now();
motion(true); await sleep(500); motion(false); await sleep(200); motion(true);
const p1 = await person;
check("a person at the door lights it (motion with a gap, 1 s)", !!p1, `${(performance.now() - t).toFixed(0)} ms after the first motion`);
const whyP = (await call("trace", "why", { service: "luz" })).value || [];
check("trace explains it through the timers", whyP.some((l: string) => /^(hap\/doorbell\/event\/motiondetected|home\/doorbell\/event\/motion|zigbee2mqtt\/luz-entrada)/.test(l)), whyP.map((l: string) => l.split("  ")[0]).join(" <- "));
// they stay past the guard after the light switched (0.1 s) + motionSeconds, so the presence
// counts again: without that it would go off motionMinutes after it lit (luces.js's guard)
await sleep(1500);
const leftOff = waitFor("home/luz/state", (m) => Z(m).on === false, 6000);
t = performance.now(); motion(false);
const lo = await leftOff;
const offMs = performance.now() - t;
check("off motionMinutes after the person left", !!lo && offMs >= 2400, `${offMs.toFixed(0)} ms after the motion ended (gap 0.4 s + 2 s)`);

// 4. kill -9 while the timer runs; the timer is due while the runtime is down
bus.client.publish("hap/doorbell/event/press", "1");
await waitFor("home/luz/state", (m) => Z(m).on === true);
rt.kill("SIGKILL");
const lwt = await waitFor("home/$runtime/main/status", (m) => m.text === "offline", 3000);
check("broker announces the dead runtime (last will)", !!lwt);
await sleep(2500);
const offAfter = waitFor("home/luz/state", (m) => Z(m).on === false, 10000);
t = performance.now();
rt = run(["runtime/main.ts", DIR], ".run/e2e.log");
const o2 = await offAfter;
check("after kill -9: state comes back from MQTT and the overdue timer fires", !!o2, `${(performance.now() - t).toFixed(0)} ms after the restart`);
const cfg = (await call("luz", "config", { doorbellMinutes: 2 / 60 }))?.ok;
check("and commands work again", !!cfg);

// 5. hot reload: edit the file, the service restarts with its state
await call("luz", "on", { zona: "entrada" });
const reloadMeta = waitFor("home/luz/$meta", (m) => m.payload?.title === "Luces (v2)", 5000);
t = performance.now();
writeFileSync(`${DIR}/luz.ts`, readFileSync(`${DIR}/luz.ts`, "utf8").replace('title: "Luces"', 'title: "Luces (v2)"'));
const rm = await reloadMeta;
const saved = t;
let typesMs = -1;
for (let i = 0; i < 40 && typesMs < 0; i++) {
  if (existsSync(TYPES) && readFileSync(TYPES, "utf8").includes("Luces (v2)")) typesMs = performance.now() - saved; else await sleep(50);
}
await sleep(100);
const ent = Z(await waitFor("home/luz/state", () => true, 2000));
check("hot reload picks up the edit", !!rm, `${(performance.now() - t).toFixed(0)} ms from save (incl. 150 ms debounce)`);
check("hot reload keeps state", ent.mode === "manual" && ent.on === true, `entrada: mode ${ent.mode}, on ${ent.on}`);
check("the editor's types follow the reload", typesMs >= 0, `${typesMs.toFixed(0)} ms from save to ${TYPES}`);

// 6. Telegram: /luz is casa's panel (as in Node-RED's house bot); other commands are generated
// from $meta
const sent = waitFor("home/telegram/event/sent", (m) => String(m.payload?.text).includes("en automático"));
const backAuto = waitFor("home/luz/state", (m) => Z(m).mode === "auto");
await call("telegram", "receive", { text: "/luz auto", from: "e2e" });
check("Telegram /luz auto: the panel answers and the zone is automatic again", !!(await sent) && !!(await backAuto));
const bad = await call("telegram", "receive", { text: "/device/luz-jardin set brightness=999" });
check("generated command: arguments are validated against the device's limits", String(bad?.value?.text).includes("out of range 0..254"));

// 6b. after the hot reload, the old service's subscriptions and streams are gone: one press,
// one switch
let switched = 0;
await sleep(500);
const offSw = bus.subscribe("home/luz/event/switched", (m) => { if (m.payload?.zona === "entrada" && m.payload?.on) switched++; });
bus.client.publish("hap/doorbell/event/press", "1");
await sleep(600); offSw();
check("no duplicate handlers or streams after the reload", switched === 1, `${switched} switch(es) for one press`);

// 7. batteries
const low = waitFor("home/telegram/event/sent", (m) => String(m.payload?.text).includes("Pila baja"), 8000);
bus.client.publish("zigbee2mqtt/humo-cocina", JSON.stringify({ battery: 12, smoke: false }), { retain: true });
check("low battery is told", !!(await low));
const changed = waitFor("home/telegram/event/sent", (m) => String(m.payload?.text).includes("batería cambiada"), 8000);
bus.client.publish("zigbee2mqtt/humo-cocina", JSON.stringify({ battery: 100, smoke: false }), { retain: true });
check("changed battery is told", !!(await changed));

// 8. command round trip
t = performance.now();
for (let i = 0; i < 200; i++) await call("home", "set", { name: "Casa" });
const rtt = (performance.now() - t) / 200;
check("command round trip (client -> service -> reply)", rtt < 20, `${rtt.toFixed(2)} ms average`);

// 9. broker restart: retained state survives, everybody reconnects
execSync("docker restart poc-mosquitto", { stdio: "ignore" });
await sleep(2500);
const fresh = await Bus.connect("mqtt://127.0.0.1:18830", "home", "e2e-fresh");
fresh.subscribe("home/luz/state", () => {}); fresh.subscribe("home/luz/$store", () => {});
await fresh.sync();
const kept = fresh.retained.get("home/luz/state")?.payload;
const keptStore = fresh.retained.get("home/luz/$store")?.payload;
check("retained state survives a broker restart", kept?.zones?.entrada?.mode === "auto" && Math.abs(keptStore?.doorbellMinutes - 2 / 60) < 1e-9);
let again: any = null;
for (let i = 0; i < 10 && !again?.ok; i++) { try { again = await call("luz", "config", { doorbellMinutes: 2 / 60 }); } catch { await sleep(500); } }
check("runtime reconnects and answers", !!again?.ok);
await fresh.close();

// 10. memory
const stats = (await call("runtime/main", "stats"))?.value;
check("runtime memory", true, `${stats.rssMB} MB RSS, heap ${stats.heapUsedMB} MB, ${stats.services} services, ${stats.engine}`);

rt.kill(); sim.kill();
await bus.close();
const failed = results.filter((r) => !r[1]).length;
console.log(`\n${engine}: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
