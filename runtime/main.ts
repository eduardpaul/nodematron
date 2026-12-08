// Runtime entry: bun runtime/main.ts [servicesDir]   (or node runtime/main.ts)
// servicesDir (default services/, yours): every top-level .ts/.js in it is a service. It can be
// anywhere (/app/services in the container): its files import the framework by its package name,
// "nodematron" and "nodematron/<path>", and get this one (runtime/pin.ts). An integration runs when
// the directory has a file that re-exports it: `export { default } from "nodematron/integrations/sun.ts";`.
// Its npm packages: its own package.json and node_modules (see docs/getting-started.md).
// Env:
//   BROKER (mqtt://127.0.0.1:1883), ROOT (home), RUNTIME_ID (main)
//   BROKER_USERNAME  a broker that asks for a login: this user, and the secret BROKER_PASSWORD
//   WATCH=1          hot reload: a saved service restarts alone; a changed helper reloads the services
//                    that import it; a file under integrations/ restarts the process
//   WATCH=check      the same, but a file is type-checked first: with errors it is not loaded, the
//                    running version stays (each reload's result: $runtime/<id>/reload)
//   PUBLIC_URL       how the runtime's HTTP server is reached from outside (ctx.url, ctx.blob)
//   DRY_RUN=1        nothing leaves the runtime: MQTT outside ROOT and non-GET HTTP are logged, not sent
//   SERVICES=a,b     only these service files;  SERVICES_SKIP=a,b  all but these
//   HTTP_PORT (8780; 0 = none), HTTP_HOST (127.0.0.1): services' routes and the studio (/studio)
//   STUDIO=0         do not mount the studio
//   STATUS_WILLS=0   one MQTT connection only: no per-service last will, so after a kill -9 only
//                    $runtime/<id>/status says it (default: each service's $status reads "offline")
//   TYPES_OUT        write the services' TypeScript types there, e.g. services/services.d.ts (the
//                    studio reads <servicesDir>/services.d.ts when TYPES_OUT is not set)
//   DATA_DIR         a directory for what does not fit a retained message and must outlive a
//                    restart: the trace service's hours (<DATA_DIR>/trace/<ROOT>/). Without it the
//                    trace is in memory only. State, store and timers are never there: the broker
//                    has them.
//   SETTINGS_FILE    JSON { "<service>": { "<setting>": value } }: first values for settings nobody
//                    has set yet (a new install, tests). The house's configuration lives in the
//                    app (each service's settings, in its $store): this only seeds it.
//   PID_FILE         this process writes its pid there (also the fresh process a WATCH restart
//                    starts, so `tools/dev.sh stop` finds it)
//   LOG_LEVEL, LOG_TIME=0 (see runtime/log.ts); secrets: see runtime/secrets.ts
import "./pin.ts"; // first: the services' `nodematron` imports are this framework (runtime/pin.ts)
import { spawn } from "node:child_process";
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Bus } from "./bus.ts";
import { defineService, Host } from "./host.ts";
import { logger } from "./log.ts";
import type { Mount } from "./server.ts";

const log = logger("runtime");
const env = process.env;
if (env.PID_FILE) writeFileSync(env.PID_FILE, String(process.pid));
const broker = env.BROKER || "mqtt://127.0.0.1:1883";
const root = env.ROOT || "home";
const rid = env.RUNTIME_ID || "main";
const dir = process.argv[2] || "services";
if (!existsSync(dir)) {
  log.error(`no services directory ${dir} (to start one: cp -r starter ${dir})`);
  process.exit(2);
}
const started = Date.now();
const engine = (globalThis as any).Bun
  ? `bun ${(globalThis as any).Bun.version}`
  : `node ${process.versions.node}`;
const list = (v?: string) =>
  v
    ? v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

// A bug must not take the house down silently: log it. An exception nobody caught leaves the
// process in an unknown state, so it exits (systemd's Restart=always brings it back in a second).
process.on("unhandledRejection", (e) => log.error("unhandled rejection:", e));
process.on("uncaughtException", (e) => {
  log.error("uncaught exception, exiting:", e);
  setTimeout(() => process.exit(70), 200);
});

const statusTopic = `${root}/$runtime/${rid}/status`;
const bus = await Bus.connect(broker, root, `runtime-${rid}`, {
  topic: statusTopic,
  payload: "offline",
});
bus.dryRun = env.DRY_RUN === "1";
const host = new Host(bus, root, rid, { dryRun: bus.dryRun });
host.statusWills = env.STATUS_WILLS !== "0";
if (env.SETTINGS_FILE) {
  try {
    host.presets = JSON.parse(readFileSync(env.SETTINGS_FILE, "utf8"));
  } catch (e: any) {
    log.error(`SETTINGS_FILE ${env.SETTINGS_FILE}: ${e.message}`);
    process.exit(2);
  }
}
await host.init();
try {
  await host.claim();
} catch (e: any) {
  log.error(e.message);
  process.exit(3);
}
bus.publish(statusTopic, "online", { retain: true });
bus.onConnect(() => bus.publish(statusTopic, "online", { retain: true }));
if (bus.dryRun) log.warn("DRY RUN: nothing is sent outside", `${root}/`);

// The runtime is a service too.
await host.startSpec(
  defineService({
    id: `runtime/${rid}`,
    kind: "runtime",
    title: `Runtime ${rid}`,
    doc: "The process that runs services.",
    state: { engine, startedAt: new Date(started).toISOString(), dryRun: bus.dryRun },
    commands: {
      stats: {
        doc: "Memory and services of this runtime",
        access: "owner",
        run() {
          const m = process.memoryUsage();
          const services = [...host.instances.values()].map((i) => ({
            id: i.id,
            status: i.status,
            turns: i.health.turns,
            errors: i.health.errors,
            slow: i.health.slow,
          }));
          return {
            engine,
            rssMB: +(m.rss / 1048576).toFixed(1),
            heapUsedMB: +(m.heapUsed / 1048576).toFixed(1),
            services: services.length,
            uptimeS: Math.round((Date.now() - started) / 1000),
            health: services,
          };
        },
      },
    },
  }),
);
// What this runtime ran last time (retained), read before it starts anything.
const manifestTopic = `${root}/$runtime/${rid}/services`;
bus.subscribe(manifestTopic, () => {});
await bus.sync();
const previous: string[] = bus.retained.get(manifestTopic)?.payload || [];
// Kept up to date as services start, so a runtime that dies early still leaves the list of what
// it advertised. Until the cleanup below has run, it also keeps last time's list.
let cleaned = false,
  manifestDue: any;
host.onServices = () => {
  clearTimeout(manifestDue);
  manifestDue = setTimeout(() => {
    const now = [...host.instances.keys()];
    bus.publish(manifestTopic, [...new Set(cleaned ? now : [...previous, ...now])].sort(), {
      retain: true,
    });
  }, 100);
};
host.onServices();

if (env.TYPES_OUT) host.watchTypes(env.TYPES_OUT);
const loaded = await host.loadDir(dir, { only: list(env.SERVICES), skip: list(env.SERVICES_SKIP) });
host.watchClock();

// Hot reload (WATCH=1 or check). A service file or a helper reloads in place; a framework
// integration (cached by the framework's own imports) restarts the process.
if (env.WATCH === "1" || env.WATCH === "check") {
  let restarting = false;
  const restart = () => {
    if (restarting) return;
    restarting = true;
    log.info("an integration changed: restarting the runtime");
    void shutdown(() => {
      spawn(process.execPath, process.execArgv.concat(process.argv.slice(1)), {
        stdio: "inherit",
        detached: true,
        env,
      }).unref();
    });
  };
  if (env.WATCH === "check") {
    const { typecheck, typesFile } = await import("../studio/typecheck.ts");
    const { join: joinPath, resolve: resolvePath } = await import("node:path");
    const tsconfig = joinPath(resolvePath(dir), "tsconfig.json");
    host.checkBeforeLoad = async (file) => {
      const r = await typecheck(file, readFileSync(file, "utf8"), {
        types: typesFile(dir),
        tsconfig: existsSync(tsconfig) ? tsconfig : undefined,
      });
      if (r.skipped) log.warn(`WATCH=check: ${r.skipped}; loading without a check`);
      return r.ok ? null : r.diagnostics;
    };
  }
  host.watchDir(dir);
  // the integrations the directory re-exports: their modules are cached, so a change restarts
  const integrations = fileURLToPath(new URL("../integrations/", import.meta.url));
  if (existsSync(integrations)) {
    let due: any;
    watch(integrations, { recursive: true }, (_ev, name) => {
      const n = String(name || "");
      if (
        !/\.(ts|js)$/.test(n) ||
        /\.test\.(ts|js)$/.test(n) ||
        n.split(/[\\/]/).some((p) => p.startsWith("."))
      )
        return;
      clearTimeout(due);
      due = setTimeout(() => {
        log.info(`integrations/${n} changed`);
        restart();
      }, 150);
    }).on("error", (e) => log.error("watching integrations:", e));
  }
}

// HTTP: services' routes, and the studio.
const port = Number(env.HTTP_PORT ?? 8780);
host.urls = {
  local:
    port > 0
      ? `http://${!env.HTTP_HOST || env.HTTP_HOST === "0.0.0.0" ? "127.0.0.1" : env.HTTP_HOST}:${port}`
      : null,
  public: env.PUBLIC_URL ? env.PUBLIC_URL.replace(/\/+$/, "") : null,
};
if (port > 0) {
  const mounts: Mount[] = [];
  const studioFile = new URL("../studio/server.ts", import.meta.url);
  if (env.STUDIO !== "0" && existsSync(studioFile)) {
    try {
      const m = await import(studioFile.href);
      mounts.push(await m.mountStudio({ host, dir, prefix: "/studio" }));
    } catch (e) {
      log.error("studio did not load:", e);
    }
  }
  const { startServer } = await import("./server.ts");
  await startServer(host, { port, hostname: env.HTTP_HOST || "127.0.0.1", mounts });
}

// Services that are gone (file deleted, device unpaired) stop being advertised: their $meta and
// $status are cleared. Their state and $store stay until somebody deletes them on purpose.
// Integrations add their services a little after start, hence the wait.
setTimeout(() => {
  // only what is still advertised as ours: another runtime may have taken a service over
  const gone = previous.filter(
    (id) => !host.instances.has(id) && host.registry.get(id)?.runtime === rid,
  );
  for (const id of gone)
    for (const t of ["$meta", "$status"]) bus.publish(`${root}/${id}/${t}`, null, { retain: true });
  cleaned = true;
  host.onServices!();
  if (gone.length) log.info(`no longer advertised: ${gone.join(", ")}`);
}, 5000);

// A clean stop (SIGTERM, Ctrl-C): pending state is written and every service says it is offline,
// so nobody waits on a retained "online". A kill -9 leaves that to the runtime's last will.
let stopping = false;
async function shutdown(then?: () => void) {
  if (stopping) return;
  stopping = true;
  const ids = [...host.instances.keys()];
  await host.stopAll();
  for (const id of ids) bus.publish(`${root}/${id}/$status`, "offline", { retain: true });
  bus.publish(statusTopic, "offline", { retain: true });
  host.endWills(); // said "offline" ourselves: the wills are for a death, not a clean stop
  await Promise.race([bus.sync().then(() => bus.close()), new Promise((r) => setTimeout(r, 2000))]);
  then?.();
  process.exit(0);
}
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void shutdown());
log.info(
  `${engine}: ${host.instances.size} services in ${Date.now() - started} ms${loaded.failed.length ? `; did not start: ${loaded.failed.join(", ")}` : ""}`,
);
