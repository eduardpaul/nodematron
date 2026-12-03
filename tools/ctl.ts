// ctl: look at the services and drive them from a terminal (BROKER, default mqtt://127.0.0.1:1883).
//   ctl ls                                 every service: kind, contracts, commands
//   ctl describe <id>                      what it is: doc, commands and their arguments, settings
//                                          (now), events, state fields, schedules, what it is wired to
//   ctl state <id> [path] | store <id> [path]   its state | its private store (settings, timers…);
//                                          path: a field, e.g. zones.entrada
//   ctl timers [id]                        pending durable timers and schedules, soonest first
//   ctl call <id> <cmd> [json | k=v …]     runs a command (as the owner); exits 1 if it is refused
//   ctl why <id> | why mqtt:<topic>        the causes of its state, newest first (the trace service)
//   ctl watch [id | mqtt:<filter>] [--for 30s] [--all]
//                                          live: each message with who sent it and what caused it;
//                                          an id: its topics, what it sends and its inputs
//   ctl emit <id> <event> [json | k=v …]   an event, as if <id> had emitted it
//   ctl pub <topic> [payload] [--retain]   a raw message (zigbee2mqtt/…, hap/…); "" --retain clears
//   ctl forget <id>                        clears what a service that is gone left (state, $store, $meta…)
//   ctl health | stats [runtime] | tools | types [out]
// Env: BROKER (mqtt://127.0.0.1:1883), ROOT (home), BROKER_USERNAME + secret BROKER_PASSWORD. Exit: 0 ok, 1 refused or unhealthy, 2 usage,
// not found or no broker. Tested in memory: test/unit/ctl.test.ts.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Bus, type Msg, matches } from "../runtime/bus.ts";
import { parseDuration } from "../runtime/fake-clock.ts";
import { writeTypes } from "../runtime/host.ts";

const USAGE = `ctl ls | describe <id> | state <id> [path] | store <id> [path] | timers [id]
    call <id> <cmd> [json | k=v …] | why <id> | why mqtt:<topic>
    watch [id | mqtt:<filter>] [--for 30s] [--all] | emit <id> <event> [json | k=v …]
    pub <topic> [payload] [--retain] | forget <id> | health | stats [runtime] | tools | types [out]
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
const pick = (v: any, path?: string) =>
  path ? path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), v) : v;

/** A command's or event's arguments: one JSON object, or k=v pairs (values parsed as JSON when they are). */
export function parseArgs(words: string[]): any {
  if (!words.length) return {};
  if (words.length === 1 && /^\s*[[{]/.test(words[0])) {
    try {
      return JSON.parse(words[0]);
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
  const flags = new Set<string>(argv.filter((a) => a === "--all" || a === "--retain"));
  const forAt = argv.indexOf("--for");
  const words = argv.filter(
    (a, i) => !flags.has(a) && i !== forAt && !(forAt >= 0 && i === forAt + 1),
  );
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
    const forMs = forAt >= 0 ? parseDuration(argv[forAt + 1] || "?") : null;
    if (cmd === "ls") {
      for (const m of await metas())
        out(
          `${m.id.padEnd(28)} ${String(m.kind).padEnd(12)} [${(m.provides || []).join(",")}] ${Object.keys(m.commands || {}).join(" ")}`,
        );
    } else if (cmd === "describe" || cmd === "meta") {
      const m = await need(a);
      const [status, store, wiring] = [
        await retained(T(a, "$status")),
        await retained(T(a, "$store")),
        await retained(T(a, "$wiring")),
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
      show(pick(await retained(T(a, cmd === "state" ? "state" : "$store")), b));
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
      if (!b) throw new Usage(`ctl call <id> <command> [json | k=v …]`);
      const r = await call(a, b, parseArgs(rest));
      show(r);
      return r?.ok ? 0 : 1;
    } else if (cmd === "why") {
      if (!a) throw new Usage(`ctl why <id> | why mqtt:<topic>`);
      if (!a.startsWith("mqtt:")) await need(a);
      if (!(await retained(T("trace", "$meta"))))
        throw new Usage(
          `why needs the trace service (integrations/trace.ts, re-exported by your services directory) running under ${root}/`,
        );
      const r = await call(
        "trace",
        "why",
        a.startsWith("mqtt:") ? { topic: a.slice(5) } : { service: a },
      );
      if (!r?.ok) {
        show(r);
        return 1;
      }
      out(
        r.value.length
          ? r.value.map((l: string, i: number) => `${i ? "  ← " : ""}${l}`).join("\n")
          : `trace has not seen ${a.startsWith("mqtt:") ? a.slice(5) : `${a}'s state`} change since it started`,
      );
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
        const at = parseInt(c.slice(4).split("-")[0], 36);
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
      if (!b) throw new Usage(`ctl emit <id> <event> [json | k=v …]`);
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
      // LLM tools generated from the same descriptions (Anthropic tool format)
      const tools = (await metas()).flatMap((m) =>
        Object.entries<any>(m.commands).map(([k, c]) => ({
          name: `${m.id.replace(/[^a-zA-Z0-9_-]/g, "_")}__${k}`.slice(0, 64),
          description: `${m.title}: ${c.doc}`,
          input_schema: toolSchema(c.args),
        })),
      );
      show(tools);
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

function toolSchema(args: any) {
  const props: any = {},
    required: string[] = [];
  for (const [k, s] of Object.entries<any>(args || {})) {
    const t =
      s.type === "enum"
        ? { type: "string", enum: s.values }
        : s.type === "number"
          ? { type: "number", minimum: s.min, maximum: s.max }
          : s.type === "array"
            ? { type: "array" }
            : s.type === "any"
              ? {}
              : { type: s.type };
    if (s.nullable) (t as any).type = [(t as any).type, "null"];
    props[k] = { ...t, ...(s.doc ? { description: s.doc } : {}) };
    if (s.required) required.push(k);
  }
  return { type: "object", properties: props, ...(required.length ? { required } : {}) };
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
