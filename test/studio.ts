// The studio for real: a runtime on the dev broker (npm run broker, 127.0.0.1:18830, root "studiotest") with the
// studio's fixtures, driven through the studio's HTTP API like the page does.
//   .tools/bun test/studio.ts   |   node test/studio.ts
// A rule becomes a running service; a structured edit is typechecked, saved, hot-reloaded and
// changes what it does; a type error is not saved; live data arrives by SSE; the map joins the
// code's edges with what the services were seen doing. (Unit tests: studio/*.test.ts.)

import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, createWriteStream, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { Bus, type Msg } from "../runtime/bus.ts";
import { loadAll } from "../studio/cli.ts";
import { type Rule, ruleToCode } from "../studio/generate.ts";
import { reflect } from "../studio/reflect.ts";

const BROKER = "mqtt://127.0.0.1:18830"; // the dev broker (npm run broker), never a real one
const ROOT = "studiotest";
const results: boolean[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isBun = !!(globalThis as any).Bun;

// ---------------------------------------------------------------- the analyzer on the fixtures
let t = performance.now();
const models = loadAll("studio/fixtures");
check(
  "every fixture reads without errors",
  models.every((m) => !m.errors.length),
  `${models.length} files in ${(performance.now() - t).toFixed(0)} ms (incl. parser load)`,
);

const rule: Rule = {
  id: "jardin-timbre",
  title: "Luz del jardín con el timbre",
  doc: "When somebody rings at night, light the garden for a while.",
  when: { event: "doorbell/press" },
  only: [{ service: "sun", field: "dark", is: true }],
  then: [{ call: "device/garden-light", command: "set", args: { state: "ON" } }],
  after: {
    seconds: 2,
    then: [{ call: "device/garden-light", command: "set", args: { state: "OFF" } }],
  },
};
const gm = reflect("jardin-timbre.ts", ruleToCode(rule));
check(
  "a rule becomes a service that reads back as the rule",
  !gm.errors.length &&
    gm.handlers.some(
      (h) =>
        h.label.includes("doorbell") &&
        h.fn?.effects.some((e) => e.target === "device/garden-light.set"),
    ),
);

// ---------------------------------------------------------------- a runtime on the dev broker
const DIR = ".run/services-studio";
rmSync(DIR, { recursive: true, force: true });
cpSync("studio/fixtures", DIR, { recursive: true }); // same depth: "../../runtime/" still resolves
rmSync(`${DIR}/odd.ts`); // it warns on purpose; not needed here
writeFileSync(`${DIR}/jardin-timbre.ts`, ruleToCode(rule, "../../runtime"));
// the garden light: a stand-in device that reports what it was told
writeFileSync(
  `${DIR}/garden-light.ts`,
  `import { defineService } from "../../runtime/host.ts";
export default defineService({ id: "device/garden-light", kind: "device", title: "Luz del jardín (test)", state: { state: "OFF" } as Record<string, any>,
  commands: { set: { doc: "Sets the light", args: { "*": { type: "any" } }, run(ctx, args) { ctx.setState(args); return { sent: args }; } } } });
`,
);
const SECRETS = ".run/studio-no-secrets";
mkdirSync(SECRETS, { recursive: true });
const port = await new Promise<number>((res) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as any).port;
    s.close(() => res(p));
  });
});
const log = createWriteStream(".run/studio.log");
const children = new Set<ChildProcess>();
process.on("exit", () => {
  for (const c of children) c.kill("SIGKILL");
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env))
  if (v !== undefined && !/TOKEN|SECRET|KEY|PASSWORD|CREDENTIALS/i.test(k)) env[k] = v;

const bus = await Bus.connect(BROKER, ROOT, "studio-test");
// everything under the test root, to clear it before and after (state left by an earlier run)
bus.subscribe(`${ROOT}/#`, () => {});
await bus.sync();
const clearRoot = () => {
  for (const [topic] of bus.retained)
    if (topic.startsWith(`${ROOT}/`) && !topic.includes("/$runtime/"))
      bus.publish(topic, "", { retain: true });
};
clearRoot();
await sleep(300);
const SETTINGS = ".run/studio-settings.json";
writeFileSync(SETTINGS, JSON.stringify({ weather: { url: "http://127.0.0.1:9/" } }));
const rt = spawn(process.execPath, ["runtime/main.ts", DIR], {
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...env,
    BROKER,
    ROOT,
    RUNTIME_ID: "studiotest",
    HTTP_PORT: String(port),
    HTTP_HOST: "127.0.0.1",
    WATCH: "1",
    SECRETS_DIR: SECRETS,
    SETTINGS_FILE: SETTINGS,
    LOG_LEVEL: "info",
  },
});
rt.stdout!.pipe(log);
rt.stderr!.pipe(log);
children.add(rt);
const waitFor = (filter: string, pred: (m: Msg) => boolean, ms = 8000) =>
  new Promise<Msg | null>((res) => {
    let done = false;
    const off = bus.subscribe(filter, (m) => {
      if (!done && pred(m)) {
        done = true;
        off();
        res(m);
      }
    });
    setTimeout(() => {
      if (!done) {
        done = true;
        off();
        res(null);
      }
    }, ms);
  });
const waitFresh = (topic: string, pred: (m: Msg) => boolean, ms = 8000) => {
  let armed = false;
  bus.sync().then(() => {
    armed = true;
  });
  return waitFor(topic, (m) => armed && pred(m), ms);
};
const BASE = `http://127.0.0.1:${port}/studio`;
const api = async (method: string, path: string, body?: any) => {
  const r = await fetch(`${BASE}/api/${path}`, {
    method,
    headers: { "x-studio": "1", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
};

try {
  const up = await waitFresh(`${ROOT}/jardin-timbre/$status`, (m) => m.text === "online", 20000);
  if (!up) throw new Error("the runtime did not start (see .run/studio.log)");
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${BASE}/`);
      break;
    } catch {
      await sleep(100);
    }
  }

  // the page and Monaco, served locally
  t = performance.now();
  const page = await fetch(`${BASE}/`);
  const html = await page.text();
  const loader = await fetch(`${BASE}/vs/loader.js`, { headers: { "accept-encoding": "gzip" } });
  const app = await fetch(`${BASE}/app/app.js`);
  check(
    "the page, its script and Monaco are served from the runtime",
    page.ok &&
      html.includes("vs/loader.js") &&
      loader.ok &&
      app.ok &&
      !!page.headers.get("content-security-policy"),
    `${(performance.now() - t).toFixed(0)} ms`,
  );
  const libs = await fetch(`${BASE}/api/libs`);
  const lib = (await libs.json()) as any;
  check(
    "the browser's TypeScript gets the runtime's API, the services' types and rxjs",
    ["file:///runtime/host.ts", "file:///node_modules/rxjs/index.d.ts"].every(
      (k) => k in lib.files,
    ),
    `${Object.keys(lib.files).length} files`,
  );

  // the services and the map
  const s = await api("GET", "services");
  const svc = s.body.services.find((x: any) => x.id === "jardin-timbre");
  check(
    "the services list: files, status, commands",
    svc?.file === "jardin-timbre.ts" && svc.status === "online" && svc.commands.includes("config"),
    `${s.body.services.length} services`,
  );

  // a command through the studio, then the rule runs
  const dark = await api("POST", "call", {
    service: "sun",
    command: "override",
    args: { dark: true },
  });
  check(
    "a command run from the studio",
    dark.body?.ok === true && dark.body.value?.dark === true,
    `${dark.body?.ms} ms`,
  );
  const light = (pred: (p: any) => boolean) =>
    waitFor(`${ROOT}/device/garden-light/state`, (m) => pred(m.payload));
  await api("POST", "call", {
    service: "device/garden-light",
    command: "set",
    args: { state: "OFF" },
  });
  let on = light((p) => p?.state === "ON");
  bus.publish(`${ROOT}/doorbell/event/press`, {}, { src: "doorbell" });
  const on1 = await on;
  check("the rule runs (doorbell at night → garden light on)", !!on1, JSON.stringify(on1?.payload));
  await sleep(1300); // $wiring is published a second after something new is seen
  const g = await api("GET", "services");
  const e = g.body.graph.edges.find(
    (x: any) => x.from === "jardin-timbre" && x.to === "device/garden-light",
  );
  check(
    "the map: the call is drawn solid once seen ($wiring)",
    e?.state === "observed",
    JSON.stringify(e),
  );

  // live data
  const ctl = new AbortController();
  const sse = await fetch(`${BASE}/api/live`, { signal: ctl.signal });
  const reader = sse.body!.getReader();
  let feed = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        feed += new TextDecoder().decode(value);
      }
    } catch {}
  })();

  // an edit from the studio: typechecked, saved, hot-reloaded, running
  const f = await api("GET", "file?path=jardin-timbre.ts");
  const call = f.body.model.handlers
    .flatMap((h: any) => h.effects)
    .find((x: any) => x.kind === "call" && x.argsValue?.state === "ON");
  const bad = await api("PUT", "file", {
    path: "jardin-timbre.ts",
    text: f.body.text
      .replace('{ state: "ON" }', '{ state: "ON", brightness: "mucho" as unknown as boolean }')
      .replace("export default", 'const n: number = "x";\nexport default'),
    baseHash: f.body.hash,
  });
  check(
    "a type error is not saved: diagnostics on the line instead",
    bad.status === 422 && bad.body.check.diagnostics.some((d: any) => d.code === 2322),
    bad.body?.check ? `${bad.body.check.tool}, ${bad.body.check.ms} ms` : JSON.stringify(bad.body),
  );
  const meta0 = (await waitFor(`${ROOT}/jardin-timbre/$meta`, () => true, 3000))?.payload?.version;
  const meta1 = waitFor(
    `${ROOT}/jardin-timbre/$meta`,
    (m) => !!m.payload?.version && m.payload.version !== meta0,
    10000,
  );
  t = performance.now();
  const ed = await api("POST", "edit", {
    path: "jardin-timbre.ts",
    baseHash: f.body.hash,
    edit: { op: "setCallArgs", at: call.range[0], value: { state: "ON", brightness: 60 } },
  });
  const saveMs = performance.now() - t;
  const reloaded = await meta1;
  const reloadMs = performance.now() - t;
  check(
    "an edit is typechecked and saved",
    ed.status === 200 && ed.body.saved && ed.body.changedLines === 1,
    `${ed.body?.check?.ms} ms typecheck, ${saveMs.toFixed(0)} ms in all`,
  );
  await api("POST", "call", {
    service: "device/garden-light",
    command: "set",
    args: { state: "OFF" },
  });
  on = light((p) => p?.state === "ON");
  bus.publish(`${ROOT}/doorbell/event/press`, {}, { src: "doorbell" });
  const on2 = await on;
  check(
    "and running a moment later (hot reload)",
    !!reloaded && on2?.payload?.brightness === 60,
    `running ${reloadMs.toFixed(0)} ms after the click (incl. the watcher's 150 ms)`,
  );
  const stale = await api("PUT", "file", {
    path: "jardin-timbre.ts",
    text: "x",
    baseHash: f.body.hash,
  });
  check(
    "saving over a newer file is a conflict",
    stale.status === 409 && stale.body.hash === ed.body.hash,
  );
  await sleep(300);
  ctl.abort();
  await pump;
  check(
    "live: snapshot, state changes, events and the reload result by SSE",
    feed.startsWith("retry:") &&
      feed.includes("event: hello") &&
      /event: reload\ndata: \{[^\n]*"id":"jardin-timbre","ok":true/.test(feed) &&
      feed.includes("event: event"),
    `${feed.split("\n\n").length} messages`,
  );
  await api("POST", "call", { service: "sun", command: "override", args: { dark: null } });
} catch (e: any) {
  check("no exception", false, e?.stack || String(e));
} finally {
  // a clean stop (it writes its state and says offline), then no process left behind
  const exited = new Promise((r) => rt.once("exit", r));
  rt.kill("SIGTERM");
  if (!(await Promise.race([exited.then(() => true), sleep(10000).then(() => false)]))) {
    rt.kill("SIGKILL");
    await exited;
  }
  children.delete(rt);
  await sleep(200);
  clearRoot();
  await sleep(200);
  await bus.close();
}

const failed = results.filter((x) => !x).length;
console.log(
  `\n${isBun ? `bun ${(globalThis as any).Bun.version}` : `node ${process.versions.node}`}: ${results.length - failed}/${results.length} passed`,
);
process.exit(failed ? 1 : 0);
