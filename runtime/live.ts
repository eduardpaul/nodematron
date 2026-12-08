// Live checks: a real runtime process on the dev broker (npm run broker, 127.0.0.1:18830), driven
// over MQTT. For the few things the in-memory harness cannot show (a process, hot reload, the
// studio's HTTP API). One module for every live check, the framework's and a services
// directory's (e2e scripts in its lib/):
//
//   const { check, done } = checks();
//   const bus = await devBus("e2etest");
//   cleanRoot(bus, "e2etest");
//   const rt = await spawnRuntime("services", { root: "e2etest", env: { SERVICES: "sun" } });
//   check("sun publishes its state", !!(await waitFor(bus, "e2etest/sun/state", () => true)));
//   await rt.stop();
//   process.exit(done());
//
// Never a real broker: devBus refuses anything but the dev broker unless LIVE_BROKER is set
// on purpose, and the runtime starts with DRY_RUN=1 unless asked otherwise.
import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { Bus, type Msg } from "./bus.ts";

export const DEV_BROKER = "mqtt://127.0.0.1:18830";

/** PASS/FAIL lines, and the exit code at the end. */
export function checks(print: (line: string) => void = console.log) {
  const results: boolean[] = [];
  return {
    check(name: string, ok: boolean, detail = "") {
      results.push(ok);
      print(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
      return ok;
    },
    /** 0 when every check passed (and there was one), else 1. */
    done() {
      const failed = results.filter((r) => !r).length;
      print(`${results.length - failed}/${results.length} passed`);
      return failed || !results.length ? 1 : 0;
    },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A client on the dev broker (or LIVE_BROKER, set on purpose), subscribed to everything under root. */
export async function devBus(root: string, client = "live-check"): Promise<Bus> {
  const broker = process.env.LIVE_BROKER || DEV_BROKER;
  const bus = await Bus.connect(broker, root, client);
  bus.subscribe(`${root}/#`, () => {});
  await bus.sync();
  return bus;
}

/** Clears what an earlier run left retained under root (not the runtimes' own topics). */
export async function cleanRoot(bus: Bus, root: string) {
  for (const [topic] of bus.retained)
    if (topic.startsWith(`${root}/`) && !topic.includes("/$runtime/"))
      bus.publish(topic, "", { retain: true });
  await sleep(300);
}

/** The first message on `filter` that `pred` accepts (also a retained one), or null after ms. */
export function waitFor(
  bus: Bus,
  filter: string,
  pred: (m: Msg) => boolean,
  ms = 8000,
): Promise<Msg | null> {
  return new Promise((resolve) => {
    let done = false;
    const off = bus.subscribe(filter, (m) => {
      if (!done && pred(m)) {
        done = true;
        clearTimeout(t);
        off();
        resolve(m);
      }
    });
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      off();
      resolve(null);
    }, ms);
  });
}

/** A free TCP port on 127.0.0.1. */
export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as any).port;
      s.close(() => resolve(p));
    });
  });
}

/** The process's environment without anything that looks like a secret. */
export function safeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !/TOKEN|SECRET|KEY|PASSWORD|CREDENTIALS/i.test(k)) env[k] = v;
  return env;
}

const children = new Set<ChildProcess>();
let hooked = false;

/** Starts runtime/main.ts on a services directory, on the dev broker, in a dry run (unless
 * env.DRY_RUN is given), its output in `log`. Resolves once its runtime says it is online. */
export async function spawnRuntime(
  dir: string,
  o: { root: string; id?: string; env?: Record<string, string>; log?: string; port?: number } = {
    root: "livetest",
  },
) {
  if (!hooked) {
    hooked = true;
    process.on("exit", () => {
      for (const c of children) c.kill("SIGKILL");
    });
  }
  const id = o.id || "livetest";
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const child = spawn(process.execPath, [main, dir], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...safeEnv(),
      BROKER: process.env.LIVE_BROKER || DEV_BROKER,
      ROOT: o.root,
      RUNTIME_ID: id,
      HTTP_PORT: String(o.port ?? 0),
      HTTP_HOST: "127.0.0.1",
      DRY_RUN: "1",
      LOG_LEVEL: "info",
      ...(o.env || {}),
    },
  });
  if (o.log) {
    const out = createWriteStream(o.log);
    child.stdout!.pipe(out);
    child.stderr!.pipe(out);
  }
  children.add(child);
  const bus = await devBus(o.root, `live-${id}-watch`);
  const online = await waitFor(
    bus,
    `${o.root}/$runtime/${id}/status`,
    (m) => m.text === "online",
    20000,
  );
  await bus.close?.();
  return {
    child,
    online: !!online,
    /** Stops it (SIGTERM, then SIGKILL after 10 s). */
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const t = setTimeout(() => child.kill("SIGKILL"), 10000);
        child.once("exit", () => {
          clearTimeout(t);
          children.delete(child);
          resolve();
        });
        child.kill("SIGTERM");
      }),
  };
}
