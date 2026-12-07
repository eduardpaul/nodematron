// Logging: one line per entry, with time, level and scope. LOG_LEVEL=debug|info|warn|error
// (info); LOG_TIME=0 drops the time (journald adds its own). The last entries are kept in memory
// (`recent`), so the studio can show a service's errors without reading files.
export type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
export type Entry = { at: number; level: Level; scope: string; text: string };

export const logConfig = {
  min: ORDER[(process.env.LOG_LEVEL as Level) || "info"] ?? 20,
  time: process.env.LOG_TIME !== "0",
  /** Where lines go; tests swap it to keep their output quiet. */
  write: (line: string) => console.log(line),
};
export const recent: Entry[] = [];
const MAX = 1000;
const listeners = new Set<(e: Entry) => void>();
export function onLog(fn: (e: Entry) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function show(x: any): string {
  if (typeof x === "string") return x;
  if (x instanceof Error) return x.stack || x.message;
  try {
    return JSON.stringify(x);
  } catch {
    return String(x);
  }
}

export function log(level: Level, scope: string, ...a: any[]): Entry {
  const e: Entry = { at: Date.now(), level, scope, text: a.map(show).join(" ") };
  recent.push(e);
  if (recent.length > MAX) recent.splice(0, recent.length - MAX);
  for (const l of listeners)
    try {
      l(e);
    } catch {}
  if (ORDER[level] >= logConfig.min)
    logConfig.write(
      `${logConfig.time ? new Date(e.at).toISOString() + " " : ""}${level.toUpperCase().padEnd(5)} [${scope}] ${e.text}`,
    );
  return e;
}

/** A logger bound to a scope: `const l = logger("z2m"); l.info("…")`. `tap` also gets each entry
 * (a service's logger publishes its lines on MQTT: home/<id>/$log). */
export function logger(scope: string, tap?: (e: Entry) => void) {
  const at =
    (level: Level) =>
    (...a: any[]) => {
      const e = log(level, scope, ...a);
      if (tap)
        try {
          tap(e);
        } catch {}
    };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}
