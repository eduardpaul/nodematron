// ctl: look at the services and drive them from a terminal (BROKER, default mqtt://127.0.0.1:1883).
//   ctl ls                                 every service: kind, contracts, commands
//   ctl describe <id>                      what it is: doc, commands and their arguments, settings
//                                          (now), events, state fields, schedules, what it is wired to
//   ctl state <id> [path] | store <id> [path]   its state | its private store (settings, timers…);
//                                          path: a field, e.g. zones.entrada
//   ctl timers [id]                        pending durable timers and schedules, soonest first
//   ctl call <id> <cmd> [json | k=v …]     runs a command (as the owner); exits 1 if it is refused
//   ctl why <id> | why mqtt:<topic> [--at <when>]
//                                          the causes of its state, newest first (the trace service);
//                                          --at: as it was then
//   ctl trace [id | mqtt:<filter>] [--from <when>] [--to <when>] [--limit 200]
//                                          what the trace service kept of a span of time (the last
//                                          hour unless it says), oldest first. <when>: 03:10 (today,
//                                          or yesterday when that is still ahead), 2h (ago), or a
//                                          date and time (2026-12-08T03:10)
//   ctl watch [id | mqtt:<filter>] [--for 30s] [--all]
//                                          live: each message with who sent it and what caused it;
//                                          an id: its topics, what it sends and its inputs
//   ctl emit <id> <event> [json | k=v …]   an event, as if <id> had emitted it
//   ctl pub <topic> [payload] [--retain]   a raw message (zigbee2mqtt/…, hap/…); "" --retain clears
//   ctl forget <id>                        clears what a service that is gone left (state, $store, $meta…)
//   ctl backup [file | -]                  every service's state and $store (settings, durable timers,
//                                          notices waiting) into one JSON file (default
//                                          <root>-<time>.backup.json; -: printed). Safe while it runs.
//   ctl restore <file | -> [--only a,b] [--dry-run]
//                                          puts them back on the broker. Stop the runtime first: a
//                                          service that runs is refused (its memory would overwrite
//                                          what is restored). --dry-run only says what would change.
//   ctl health | stats [runtime] | tools | types [out]
// Env: BROKER (mqtt://127.0.0.1:1883), ROOT (home), BROKER_USERNAME + secret BROKER_PASSWORD. Exit: 0 ok, 1 refused or unhealthy, 2 usage,
// not found or no broker. Tested in memory: test/unit/ctl.test.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Bus, type Msg, matches } from "../runtime/bus.ts";
import { parseDuration } from "../runtime/fake-clock.ts";
import { writeTypes } from "../runtime/host.ts";
import { toolsFromMeta } from "../runtime/tools.ts";

const USAGE = `ctl ls | describe <id> | state <id> [path] | store <id> [path] | timers [id]
    call <id> <cmd> [json | k=v …] | why <id> | why mqtt:<topic> [--at <when>]
    trace [id | mqtt:<filter>] [--from <when>] [--to <when>] [--limit 200]
    watch [id | mqtt:<filter>] [--for 30s] [--all] | emit <id> <event> [json | k=v …]
    pub <topic> [payload] [--retain] | forget <id> | health | stats [runtime] | tools | types [out]
    backup [file | -] | restore <file> [--only a,b] [--dry-run]
env: BROKER (mqtt://127.0.0.1:1883), ROOT (home), BROKER_USERNAME (+ secret BROKER_PASSWORD)`;

/** A mistake of the caller (exit 2): unknown service, bad arguments. */
class Usage extends Error {}
const NOISE = /\/\$(meta|wiring|sync\/.*)$|\/\$sync\//;
const short = (text: string, max = 160) => {
  const l = text.replace(/\s*\n\s*/g, " ");
  return l.length > max ? l.slice(0, max - 1) + "…" : l;
};
const pad2 = (n: number, w = 2) => String(n).padStart(w, "0");
/** Local time: 17:41:16.846, with the date when it is not today. */
const clock = (at: number, ms = true) => {
  const d = new Date(at),
    today = new Date().toDateString() === d.toDateString();
  return `${today ? "" : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `}${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${ms ? `.${pad2(d.getMilliseconds(), 3)}` : ""}`;
};
const duration = (ms: number) => {
  const s = Math.round(Math.abs(ms) / 1000);
  const parts = [
    [Math.floor(s / 86400), "d"],
    [Math.floor(s / 3600) % 24, "h"],
    [Math.floor(s / 60) % 60, "m"],
    [s % 60, "s"],
  ] as const;
  const i = parts.findIndex(([n]) => n > 0);
  return i < 0
    ? "0s"
    : parts
        .slice(i, i + 2)
        .map(([n, u]) => `${n}${u}`)
        .join(" ");
};
/** A time someone types: 03:10 or 03:10:30 (today; yesterday when that is still ahead), 2h (that
 * long ago), or a date and time (2026-12-08T03:10, also with a space; a date alone is its start).
 * `after`: the start of the span this time ends (--from before --to): a time of day still ahead
 * stays today's when yesterday's would end the span before it starts. */
export function parseWhen(text: string, now = Date.now(), after?: number): number {
  const hm = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(text);
  if (hm) {
    const d = new Date(now);
    d.setHours(+hm[1]!, +hm[2]!, +(hm[3] ?? 0), 0);
    const today = d.getTime();
    d.setDate(d.getDate() - 1); // the same time of day, also across a clock change
    const yesterday = d.getTime();
    return today > now && !(after !== undefined && yesterday < after) ? yesterday : today;
  }
  if (/^\d+(\.\d+)?(ms|s|m|h|d)$/.test(text)) return now - parseDuration(text);
  // local time, like the rest: a date alone would be read as UTC
  const at = Date.parse(
    /^\d{4}-\d\d-\d\d$/.test(text) ? `${text}T00:00` : text.replace(/^(\d{4}-\d\d-\d\d) /, "$1T"),
  );
  if (Number.isNaN(at))
    throw new Usage(`"${text}" is not a time: 03:10, 2h (ago) or 2026-12-08T03:10`);
  return at;
}

/** A backup: every service's state and store, as plain JSON. */
export type Backup = {
  nodematron: "backup";
  version: 1;
  root: string;
  at: string;
  services: Record<string, { state?: any; store?: any }>;
};

const pick = (v: any, path?: string) =>
  path ? path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), v) : v;

/** A command's or event's arguments: one JSON object, or k=v pairs (values parsed as JSON when they are). */
export function parseArgs(words: string[]): any {
  if (!words.length) return {};
  if (words.length === 1 && /^\s*[[{]/.test(words[0]!)) {
    try {
      return JSON.parse(words[0]!);
    } catch (e: any) {
      throw new Usage(
        `arguments: ${e.message}. Give one JSON object ('{"minutes":5}') or k=v pairs (minutes=5)`,
      );
    }
  }
  return Object.fromEntries(
    words.map((w) => {
      const i = w.indexOf("=");
      if (i < 1) throw new Usage(`"${w}": give k=v pairs (minutes=5) or one JSON object`);
      let v: any = w.slice(i + 1);
      try {
        v = JSON.parse(v);
      } catch {}
      return [w.slice(0, i), v];
    }),
  );
}

/** A TypeSpec, short: number 1..60, "a"|"b", string[], { a: number, b?: string }, … | null. */
export function specText(s: any): string {
  if (!s) return "any";
  let t =
    s.type === "enum"
      ? (s.values || []).map((v: any) => JSON.stringify(v)).join("|")
      : s.type === "array"
        ? `${s.of ? specText(s.of) : "any"}[]`
        : s.type === "object" && s.props
          ? braces(s.props, true)
          : String(s.type);
  if (s.type === "number" && (s.min !== undefined || s.max !== undefined))
    t += ` ${s.min ?? ""}..${s.max ?? ""}`;
  if (s.unit) t += ` (${s.unit})`;
  if (s.nullable) t += " | null";
  return t;
}
/** args: optional unless required; state and payloads: present unless required: false. */
const fields = (props: any, presentByDefault = false) =>
  Object.entries<any>(props || {})
    .map(
      ([k, s]) =>
        `${k}${(presentByDefault ? s.required === false : !s.required) ? "?" : ""}: ${specText(s)}`,
    )
    .join(", ");

const braces = (props: any, presentByDefault = false) =>
  Object.keys(props || {}).length ? `{ ${fields(props, presentByDefault)} }` : "{}";

/** Runs one ctl command on a connected bus; returns the exit code. */
export async function ctl(
  bus: Bus,
  root: string,
  argv: string[],
  out: (line: string) => void = (l) => console.log(l),
): Promise<number> {
  // flags anywhere in the line: some stand alone, some take the next word
  const flags = new Set<string>(),
    opt: Record<string, string> = {},
    words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (["--all", "--retain", "--dry-run"].includes(word)) flags.add(word);
    else if (["--for", "--at", "--from", "--to", "--limit", "--only"].includes(word))
      opt[word] = argv[++i] ?? "";
    else words.push(word);
  }
  const [cmd, a, b, ...rest] = words;
  const T = (id: string, x: string) => `${root}/${id}/${x}`;
  const retained = async (topic: string) => {
    if (!bus.retained.has(topic)) {
      bus.subscribe(topic, () => {});
      await bus.sync();
    }
    return bus.retained.get(topic)?.payload;
  };
  const metas = async () => {
    const m = new Map<string, any>();
    for (const f of [`${root}/+/$meta`, `${root}/+/+/$meta`])
      bus.subscribe(f, (x) => x.payload?.id && m.set(x.payload.id, x.payload));
    await bus.sync();
    return [...m.values()].sort((x, y) => x.id.localeCompare(y.id));
  };
  const need = async (id?: string) => {
    if (!id) throw new Usage(`which service? (ctl ls)`);
    const m = await retained(T(id, "$meta"));
    if (!m?.id)
      throw new Usage(`no service "${id}" under ${root}/ (ctl ls; ROOT=… for another root)`);
    return m;
  };
  const show = (v: any) => out(v === undefined ? "(nothing)" : JSON.stringify(v, null, 2));
  const call = async (id: string, name: string, args: any) => {
    const m = await need(id);
    const c = m.commands?.[name];
    if (!c)
      throw new Usage(
        `${id} has no command "${name}" (it has: ${Object.keys(m.commands || {}).join(", ") || "none"})`,
      );
    const status = await retained(T(id, "$status"));
    if (status === "offline" || status === "error")
      throw new Usage(`${id} is ${status} (runtime ${m.runtime}): nobody would answer`);
    try {
      return (
        await bus.request(T(id, `cmd/${name}`), args, {
          props: { "x-by": "ctl", "x-via": "cli" },
          timeoutMs: (c.timeoutMs ?? 10000) + 2000,
        })
      ).payload;
    } catch (e: any) {
      return { ok: false, error: e.message };
    }
  };

  try {
    const forMs = opt["--for"] !== undefined ? parseDuration(opt["--for"] || "?") : null;
    if (cmd === "ls") {
      for (const m of await metas())
        out(
          `${m.id.padEnd(28)} ${String(m.kind).padEnd(12)} [${(m.provides || []).join(",")}] ${Object.keys(m.commands || {}).join(" ")}`,
        );
    } else if (cmd === "describe" || cmd === "meta") {
      const m = await need(a);
      const [status, store, wiring] = [
        await retained(T(a!, "$status")),
        await retained(T(a!, "$store")),
        await retained(T(a!, "$wiring")),
      ];
      out(
        `${m.id}  ${m.title !== m.id ? `«${m.title}»  ` : ""}${m.kind}, ${status ?? "no status"}, runtime ${m.runtime}${m.provides?.length ? `, provides ${m.provides.join(", ")}` : ""}`,
      );
      if (m.doc) out(`  ${m.doc}`);
      const section = (title: string, lines: string[]) => {
        if (lines.length) {
          out(title);
          for (const l of lines) out(`  ${l}`);
        }
      };
      section(
        "commands",
        Object.entries<any>(m.commands || {}).map(
          ([k, c]) =>
            `${k} ${braces(c.args)}${c.access ? `  [${c.access}]` : ""}${c.doc ? `  ${c.doc}` : ""}`,
        ),
      );
      section(
        "settings (now)",
        Object.entries<any>(m.settings || {}).map(([k, s]) => {
          const set = store?.$settings && Object.hasOwn(store.$settings, k);
          return `${k} = ${JSON.stringify(set ? store.$settings[k] : (s.default ?? null))}${set ? `  (default ${JSON.stringify(s.default ?? null)})` : "  (default)"}  ${specText(s)}${s.doc ? `  ${s.doc}` : ""}`;
        }),
      );
      section(
        "events",
        Object.entries<any>(m.events || {}).map(
          ([k, e]) =>
            `${k}${e.payload ? ` ${braces(e.payload, true)}` : ""}${e.doc ? `  ${e.doc}` : ""}`,
        ),
      );
      section(
        "state",
        Object.keys(m.state || {}).length
          ? [`${braces(m.state, true)}${m.openState ? " (and any other field)" : ""}`]
          : [],
      );
      section(
        "watchdogs",
        Object.entries<any>(m.watchdogs || {}).map(
          ([k, w]) =>
            `${k}  ${w.staleMs ? `a beat every ${duration(w.staleMs)}` : `checked every ${duration(w.everyMs ?? 60000)}`}, restart after ${w.failures ?? "?"} failures${w.minRestartMs ? `, at most every ${duration(w.minRestartMs)}` : ""}${w.doc ? `  ${w.doc}` : ""}`,
        ),
      );
      section(
        "schedules",
        Object.entries<any>(m.schedules || {}).map(
          ([k, s]) => `${k}  "${s.cron}"${s.doc ? `  ${s.doc}` : ""}`,
        ),
      );
      section("routes", m.routes || []);
      if (wiring)
        section(
          "wiring (seen while it runs)",
          (["in", "calls", "emits", "out"] as const)
            .filter((k) => wiring[k]?.length)
            .map((k) => `${k.padEnd(6)}${wiring[k].join("  ")}`),
        );
    } else if (cmd === "state" || cmd === "store") {
      await need(a);
      show(pick(await retained(T(a!, cmd === "state" ? "state" : "$store")), b));
    } else if (cmd === "timers") {
      if (a) await need(a);
      const stores = new Map<string, any>();
      for (const f of a ? [T(a, "$store")] : [`${root}/+/$store`, `${root}/+/+/$store`])
        bus.subscribe(f, (x) =>
          stores.set(x.topic.slice(root.length + 1, -"/$store".length), x.payload),
        );
      await bus.sync();
      const all = [...stores]
        .flatMap(([id, s]) =>
          Object.entries<any>(s?.$timers || {}).map(([name, t]) => ({ id, name, ...t })),
        )
        .sort((x, y) => x.at - y.at);
      if (!all.length) out(`no timers pending${a ? ` in ${a}` : ""}`);
      for (const t of all) {
        const left = t.at - Date.now();
        const what = t.name.startsWith("@")
          ? `schedule "${t.data?.cron}"`
          : t.data == null
            ? ""
            : short(JSON.stringify(t.data), 80);
        out(
          `${t.id.padEnd(24)} ${t.name.padEnd(16)} ${clock(t.at, false)}  ${left >= 0 ? `in ${duration(left)}` : `overdue ${duration(left)}`}${t.tries ? `  (failed ${t.tries}×, retrying)` : ""}  ${what}`,
        );
      }
    } else if (cmd === "call") {
      if (!a || !b) throw new Usage(`ctl call <id> <command> [json | k=v …]`);
      const r = await call(a, b, parseArgs(rest));
      show(r);
      return r?.ok ? 0 : 1;
    } else if (cmd === "why") {
      if (!a) throw new Usage(`ctl why <id> | why mqtt:<topic> [--at <when>]`);
      if (!a.startsWith("mqtt:")) await need(a);
      if (!(await retained(T("trace", "$meta"))))
        throw new Usage(
          `why needs the trace service (integrations/trace.ts, re-exported by your services directory) running under ${root}/`,
        );
      const at = opt["--at"] !== undefined ? parseWhen(opt["--at"]) : null;
      const r = await call("trace", "why", {
        ...(a.startsWith("mqtt:") ? { topic: a.slice(5) } : { service: a }),
        ...(at !== null ? { at: new Date(at).toISOString() } : {}),
      });
      if (!r?.ok) {
        show(r);
        return 1;
      }
      const what = a.startsWith("mqtt:") ? a.slice(5) : `${a}'s state`;
      out(
        r.value.length
          ? r.value.map((l: string, i: number) => `${i ? "  ← " : ""}${l}`).join("\n")
          : at !== null
            ? `trace has nothing on ${what} at or before ${clock(at, false)}`
            : `trace has not seen ${what} change (it keeps what happened since it started, or as far back as its disk goes)`,
      );
    } else if (cmd === "trace") {
      if (a && !a.startsWith("mqtt:")) await need(a);
      if (!(await retained(T("trace", "$meta"))))
        throw new Usage(
          `trace needs the trace service (integrations/trace.ts, re-exported by your services directory) running under ${root}/`,
        );
      const since = opt["--from"] !== undefined ? parseWhen(opt["--from"]) : undefined;
      const to = opt["--to"] !== undefined ? parseWhen(opt["--to"], Date.now(), since) : Date.now();
      const from = since ?? to - 3600e3;
      const limit = opt["--limit"] !== undefined ? Number(opt["--limit"]) : 200;
      if (!Number.isInteger(limit) || limit < 1)
        throw new Usage(`--limit ${opt["--limit"]}: give a number of messages`);
      const r = await call("trace", "query", {
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        limit,
        ...(a?.startsWith("mqtt:") ? { topic: a.slice(5) } : a ? { service: a } : {}),
      });
      if (!r?.ok) {
        show(r);
        return 1;
      }
      const local = (t: string) =>
        (t.startsWith(`${root}/`) ? t.slice(root.length + 1) : t).replace(/^\$reply\/.*/, "$reply");
      const topics = new Map<string, string>(
        r.value.entries.map((e: any) => [e.id, local(e.topic)]),
      );
      if (r.value.more) out(`… older ones left out (--limit ${limit})`);
      for (const e of r.value.entries)
        out(
          `${clock(e.at)}  ${String(e.src || e.by || (e.id.startsWith("ext-") ? "outside" : "-")).padEnd(18)} ${local(e.topic)}  ${e.payload === "" ? "(empty)" : short(e.payload)}${e.cause ? `  ← ${topics.get(e.cause) ?? "(earlier)"}${e.answer ? " (taken as its answer)" : ""}` : ""}`,
        );
      if (!r.value.entries.length)
        out(`nothing traced between ${clock(from, false)} and ${clock(to, false)}`);
    } else if (cmd === "watch" || cmd === "tail") {
      const filters = [`${root}/#`];
      let mine = (_m: Msg) => true;
      if (a?.startsWith("mqtt:")) {
        filters[0] = a.slice(5);
      } else if (a) {
        const m = await need(a);
        // its own topics, what it sends, and what it listens to (its $wiring, as it runs)
        const inputs: string[] = ((await retained(T(a, "$wiring")))?.in || []).map((x: string) =>
          x.startsWith("mqtt:") ? x.slice(5) : `${root}/${x}`,
        );
        filters.push(...inputs.filter((f) => !matches(`${root}/#`, f)));
        mine = (x) =>
          x.topic.startsWith(`${root}/${m.id}/`) ||
          x.props["x-src"] === m.id ||
          inputs.some((f) => matches(f, x.topic));
      }
      const seen = new Map<string, string>(); // x-id → topic, to name causes
      // A foreign message has no x-id: each bus gives it its own (ext-<arrival time in base 36>-…),
      // so the runtime's id is found again by the time this watch saw it arrive.
      const outside: { at: number; topic: string }[] = [];
      const fromOutside = (c: string) => {
        const at = parseInt(c.slice(4).split("-")[0]!, 36);
        let best: { at: number; topic: string } | undefined;
        for (const o of outside)
          if (Math.abs(o.at - at) < 1000 && (!best || Math.abs(o.at - at) < Math.abs(best.at - at)))
            best = o;
        return best ? `${best.topic} (outside)` : "(a message from outside)";
      };
      let live = false;
      const local = (t: string) =>
        (t.startsWith(root + "/") ? t.slice(root.length + 1) : t).replace(/^\$reply\/.*/, "$reply");
      const onMsg = (x: Msg) => {
        if (!live || seen.has(x.props["x-id"])) return; // one line per message, also with overlapping filters
        seen.set(x.props["x-id"], local(x.topic));
        if (seen.size > 5000) seen.delete(seen.keys().next().value!);
        if (x.props["x-id"].startsWith("ext-")) {
          outside.push({ at: Date.now(), topic: local(x.topic) });
          if (outside.length > 200) outside.shift();
        }
        if ((!flags.has("--all") && NOISE.test(x.topic)) || !mine(x)) return;
        const c = x.props["x-cause"],
          cause = c ? (seen.get(c) ?? (c.startsWith("ext-") ? fromOutside(c) : null)) : null;
        const who =
          x.props["x-src"] ||
          x.props["x-by"] ||
          (x.props["x-id"].startsWith("ext-") ? "outside" : "-");
        out(
          `${clock(Date.now())}  ${who.padEnd(18)} ${local(x.topic)}  ${x.text === "" ? "(empty)" : short(x.text)}${cause ? `  ← ${cause}` : ""}`,
        );
      };
      for (const f of filters) bus.subscribe(f, onMsg);
      await bus.sync();
      live = true;
      out(`watching ${a || `${root}/#`}${forMs ? ` for ${duration(forMs)}` : " (Ctrl-C to stop)"}`);
      await new Promise((r) => {
        if (forMs) setTimeout(r, forMs);
      });
    } else if (cmd === "emit") {
      if (!a || !b) throw new Usage(`ctl emit <id> <event> [json | k=v …]`);
      bus.publish(T(a, `event/${b}`), parseArgs(rest), { src: a, props: { "x-by": "ctl" } });
      await bus.sync();
    } else if (cmd === "pub") {
      if (!a) throw new Usage(`ctl pub <topic> [payload] [--retain]`);
      if (a.includes("#") || a.includes("+"))
        throw new Usage(`publish to a topic, not a filter: ${a}`);
      bus.publish(a, b ?? "", { retain: flags.has("--retain"), props: { "x-by": "ctl" } });
      await bus.sync();
    } else if (cmd === "forget") {
      if (!a) throw new Usage(`ctl forget <id>`);
      const status = await retained(T(a, "$status"));
      if (status === "online" || status === "starting")
        throw new Usage(`${a} is ${status}: stop it (or delete its file) first`);
      const topics = ["state", "$store", "$meta", "$status", "$wiring", "$health"].map((x) =>
        T(a, x),
      );
      for (const t of topics) bus.subscribe(t, () => {});
      await bus.sync();
      const there = topics.filter((t) => bus.retained.has(t));
      if (!there.length) throw new Usage(`nothing retained for "${a}" under ${root}/`);
      for (const t of there) bus.publish(t, null, { retain: true });
      await bus.sync();
      out(`cleared ${there.map((t) => t.slice(root.length + 1)).join(", ")}`);
    } else if (cmd === "backup" || cmd === "restore") {
      // what a service keeps on the broker: its state and its $store, by its id (the topic between
      // the root and the last part). Runtime and reply topics are not a service's.
      const now = new Map<string, { state?: any; store?: any }>();
      const status = new Map<string, string>(),
        runtimeOf = new Map<string, string>();
      bus.subscribe(`${root}/#`, (m) => {
        const rest = m.topic.slice(root.length + 1);
        const i = rest.lastIndexOf("/");
        const id = rest.slice(0, i),
          part = rest.slice(i + 1);
        if (i < 1 || id.startsWith("$") || !m.retain) return;
        if (part === "$status") status.set(id, m.text);
        else if (part === "$meta") runtimeOf.set(id, m.payload?.runtime);
        else if (
          (part === "state" || part === "$store") &&
          m.payload &&
          typeof m.payload === "object"
        )
          now.set(id, { ...now.get(id), [part === "state" ? "state" : "store"]: m.payload });
      });
      await bus.sync();
      if (cmd === "backup") {
        const services = Object.fromEntries([...now].sort(([x], [y]) => x.localeCompare(y)));
        if (!now.size)
          throw new Usage(`nothing retained under ${root}/ (is this the broker? ROOT=…)`);
        const at = new Date();
        const backup: Backup = {
          nodematron: "backup",
          version: 1,
          root,
          at: at.toISOString(),
          services,
        };
        const text = JSON.stringify(backup, null, 1);
        if (a === "-") out(text);
        else {
          const file =
            a ||
            `${root}-${at.getFullYear()}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}-${pad2(at.getHours())}${pad2(at.getMinutes())}${pad2(at.getSeconds())}.backup.json`;
          // settings, chat ids and addresses are in there: for its owner only
          try {
            writeFileSync(file, `${text}\n`, { mode: 0o600 });
          } catch (e: any) {
            throw new Usage(`${file}: ${e.message} (ctl backup - prints it instead)`);
          }
          const timers = [...now.values()].reduce(
            (n, s) => n + Object.keys(s.store?.$timers || {}).length,
            0,
          );
          out(
            `${file}: ${now.size} services, ${timers} timers, ${Math.ceil(text.length / 1024)} kB`,
          );
        }
      } else {
        if (!a) throw new Usage(`ctl restore <file> [--only a,b] [--dry-run]`);
        let backup: Backup;
        try {
          // "-": from standard input (docker compose run -T … ctl restore - < house.backup.json)
          backup = JSON.parse(readFileSync(a === "-" ? 0 : a, "utf8"));
        } catch (e: any) {
          throw new Usage(`${a}: ${e.message}`);
        }
        if (backup?.nodematron !== "backup" || backup.version !== 1 || !backup.services)
          throw new Usage(`${a} is not a backup made by ctl backup (version 1)`);
        const only = opt["--only"]
          ?.split(",")
          .map((x) => x.trim())
          .filter(Boolean);
        if (only && !only.length) throw new Usage(`--only: which services? (--only a,b)`);
        const missing = (only || []).filter((id) => !backup.services[id]);
        if (missing.length) throw new Usage(`not in ${a}: ${missing.join(", ")}`);
        const ids = (only || Object.keys(backup.services)).sort();
        // a service that runs has its store in memory and writes it back: what is restored under
        // it would be gone at its next change
        for (const rt of new Set(runtimeOf.values()))
          if (rt) bus.subscribe(`${root}/$runtime/${rt}/status`, () => {});
        await bus.sync();
        const running = ids.filter(
          (id) =>
            ["online", "starting"].includes(status.get(id) ?? "") &&
            bus.retained.get(`${root}/$runtime/${runtimeOf.get(id)}/status`)?.text !== "offline",
        );
        if (running.length && !flags.has("--dry-run"))
          throw new Usage(
            `${running.length === ids.length ? "the services run" : `${running.join(", ")} run${running.length > 1 ? "" : "s"}`}: stop the runtime first (a running service would overwrite what is restored)${running.length === ids.length ? "" : `, or restore the others with --only ${ids.filter((id) => !running.includes(id)).join(",")}`}`,
          );
        const same = (x: any, y: any) => JSON.stringify(x) === JSON.stringify(y);
        let changed = 0;
        for (const id of ids) {
          const want = backup.services[id]!,
            have = now.get(id);
          const parts = (["state", "store"] as const).filter(
            (k) => want[k] !== undefined && !same(want[k], have?.[k]),
          );
          if (!parts.length) continue;
          changed++;
          out(
            `${id.padEnd(28)} ${have ? parts.map((k) => (k === "store" ? "$store" : k)).join(", ") : "not on the broker"}${flags.has("--dry-run") ? "" : ": restored"}`,
          );
          if (flags.has("--dry-run")) continue;
          for (const k of parts)
            bus.publish(T(id, k === "store" ? "$store" : "state"), JSON.stringify(want[k]), {
              retain: true,
              props: { "x-by": "ctl" },
            });
        }
        await bus.sync();
        const others = [...now.keys()].filter((id) => !backup.services[id]);
        out(
          `${flags.has("--dry-run") ? "would restore" : "restored"} ${changed} of ${ids.length} services from ${backup.at}${backup.root !== root ? ` (made under ${backup.root}/, put under ${root}/)` : ""}; ${ids.length - changed} already as in the backup${others.length ? `; not in it, left as they are: ${others.join(", ")}` : ""}`,
        );
        if (changed && !flags.has("--dry-run"))
          out(`start the runtime: timers that came due meanwhile fire once`);
      }
    } else if (cmd === "health") {
      // every service: status, its runtime's status, errors and failing watchdogs (from $status,
      // $health, $runtime/+/status; a watchdog's limit from $meta)
      const ms = await metas();
      for (const f of [
        `${root}/+/$status`,
        `${root}/+/+/$status`,
        `${root}/+/$health`,
        `${root}/+/+/$health`,
        `${root}/$runtime/+/status`,
      ])
        bus.subscribe(f, () => {});
      await bus.sync();
      const get = (t: string) => bus.retained.get(t)?.payload;
      let bad = 0;
      for (const m of ms) {
        const st = get(T(m.id, "$status")),
          h = get(T(m.id, "$health")),
          rt = bus.retained.get(`${root}/$runtime/${m.runtime}/status`)?.text;
        const ok = st === "online" && rt === "online";
        const failing = Object.entries<any>(h?.watchdogs || {}).filter(([, w]) => w?.ok === false);
        if (!ok || h?.errors || failing.length) bad++;
        out(
          `${ok ? (h?.errors || failing.length ? "!" : "✓") : "✗"} ${m.id.padEnd(28)} ${String(st).padEnd(8)} runtime ${m.runtime}=${rt}${h?.errors ? `  errors ${h.errors}, last: ${h.lastError?.where}: ${h.lastError?.message}` : ""}`,
        );
        for (const [name, w] of failing) {
          const limit = m.watchdogs?.[name]?.failures;
          out(
            `    watchdog ${name}: ${w.problem ?? "failing"} (failures ${w.failures ?? "?"}${limit ? `/${limit}` : ""}), restarts ${w.restarts ?? 0}${w.lastRestart ? ` (last ${clock(Date.parse(w.lastRestart), false)})` : ""}`,
          );
        }
      }
      if (!ms.length) out(`no services under ${root}/ (is a runtime running? ROOT=…)`);
      return bad || !ms.length ? 1 : 0;
    } else if (cmd === "stats") {
      const r = await call(`runtime/${a || "main"}`, "stats", {});
      show(r?.ok ? r.value : r);
      return r?.ok ? 0 : 1;
    } else if (cmd === "tools") {
      // LLM tools generated from the same descriptions (Anthropic tool format), as an assistant
      // service gets them (runtime/tools.ts); `ctl tools owner` includes owner-only commands
      show(toolsFromMeta(await metas(), { owner: a === "owner" }));
    } else if (cmd === "types") {
      const file = a || "services/services.d.ts";
      const metasNow = await metas();
      out(
        writeTypes(metasNow, file) ? `${file}: ${metasNow.length} services` : `${file}: up to date`,
      );
    } else {
      out(USAGE);
      return cmd && cmd !== "help" && cmd !== "--help" ? 2 : 0;
    }
    return 0;
  } catch (e: any) {
    if (e instanceof Usage || /^duration /.test(e?.message)) {
      out(`ctl: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

// ---------------------------------------------------------------- the command line
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const broker = process.env.BROKER || "mqtt://127.0.0.1:1883",
    root = process.env.ROOT || "home";
  let timer: any;
  const bus = await Promise.race([
    Bus.connect(broker, root, "ctl"),
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), 5000);
    }),
  ]);
  clearTimeout(timer);
  if (!bus) {
    console.error(
      `ctl: no broker at ${broker} after 5 s (set BROKER; a dev broker: npm run broker)`,
    );
    process.exit(2);
  }
  const code = await ctl(bus, root, process.argv.slice(2));
  await bus.close();
  process.exit(code);
}
