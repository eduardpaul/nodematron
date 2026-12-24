// Reflection: a service's source file -> a model of what it does, for the studio.
//
// The code stays the only source of truth. This reads it (TypeScript's syntax tree, syntax.ts: a
// few ms per file) into a model the editor draws over the code:
//   declarations  id, title, state/store defaults (and whether each is a literal the studio may
//                 edit in place), types, events, commands, timers, schedules, routes
//   handlers      every entry point: setup's ctx.on / watch / react / every (also inside ifs,
//                 loops and helpers), commands, timers, schedules, routes, setup itself, stop;
//                 each with its triggers ("← doorbell press") and its effects
//   effects       what a handler does (calls, emits, state/store writes, timers, MQTT, HTTP,
//                 notify, provide, secrets...), followed through helper functions, each with the
//                 conditions it depends on ("only if state.dark && state.mode === 'auto'") and its
//                 target, or "any (dynamic)" when the target is computed at run time
//   children      services a handler creates with ctx.provide(): their effects are theirs
//   warnings      what falls outside the patterns it understands, and breaks of AGENTS.md's rules
// Every node keeps its source range: the editor places annotations with it and edit.ts splices.
//
// Adding a ctx method to the runtime: add one entry to CTX below. Detection, labels, graph edges
// and the match with the observed $wiring all come from it.
import { parse, type Syntax } from "./syntax.ts";

export type Range = [number, number];
export type Code = { code: string; range: Range };
/** A condition an effect (or a registration) depends on. text: the source; label: as shown. */
export type Cond = {
  kind: "if" | "else" | "guard" | "loop" | "case" | "catch" | "and" | "callback";
  text: string;
  label: string;
  range: Range;
};
export type Edge = { to?: string; from?: string; how: string };
export type Effect = {
  kind: string;
  icon: string;
  target: string;
  label: string;
  /** The code of a target only known at run time (`id as any`). */
  dynamic?: string;
  /** The arguments object (call, emit, publish, setState...), and its value when it is a literal. */
  args?: Code;
  argsValue?: any;
  fields?: string[];
  range: Range;
  when: Cond[];
  /** Helper functions it was reached through, outermost first. */
  via: string[];
  /** The top-level function it is written in (edits there would change every caller). */
  helper?: string;
  edge?: Edge;
  /** Its key in the service's observed $wiring ("calls:device/x.set", "out:mqtt:z/set"). */
  wiring?: string;
};
export type Trigger = {
  kind:
    | "state"
    | "states"
    | "event"
    | "mqtt"
    | "topic"
    | "every"
    | "cron"
    | "http"
    | "command"
    | "timer"
    | "start"
    | "stop"
    | "code"
    | "callback";
  target: string;
  label: string;
  dynamic?: string | undefined;
  range?: Range;
  wiring?: string | undefined;
  from?: string;
};
export type Fn = {
  params: string[];
  code: Code;
  body: Code;
  async: boolean;
  effects: Effect[];
  reads: string[];
};
export type Op = { op: string; args: Code[]; code: Code };
export type Stream =
  | { kind: "source"; trigger: Trigger }
  | { kind: "ref"; name: string }
  | { kind: "combine"; fn: string; inputs: Stream[]; code: Code }
  | { kind: "pipe"; base: Stream; ops: Op[]; code: Code }
  | { kind: "code"; code: Code };
export type Handler = {
  kind:
    | "on"
    | "watch"
    | "react"
    | "every"
    | "command"
    | "timer"
    | "schedule"
    | "route"
    | "setup"
    | "stop"
    | "callback";
  name: string;
  label: string;
  triggers: Trigger[];
  fn: Fn | null;
  /** Where it is written (the statement or property), and its first line. */
  range: Range;
  /** Conditions under which it is registered at all (an `if` or a loop in setup). */
  when: Cond[];
  stream?: Stream | undefined;
  comment?: string | undefined;
};
export type Decl = {
  code: Code;
  value?: any;
  comment?: string | undefined;
  prop?: Range;
  /** A plain literal written right there: edit.ts may replace `lit` (casts like `as X` stay). */
  editable: boolean;
  lit?: Range | undefined;
  why?: string | undefined;
};
export type Command = {
  doc?: string;
  args: Record<string, any>;
  argsCode?: Code;
  returns?: any;
  access?: string;
  run: Fn | null;
  code: Code;
  key: Code;
};
export type Warning = { message: string; range: Range; severity: "info" | "warning" };
export type ServiceModel = {
  file: string;
  id?: string;
  kind?: string;
  title?: string;
  doc?: string;
  provides: string[];
  /** A service created by ctx.provide(): its id has {placeholders}. */
  template?: boolean;
  parent?: string | undefined;
  /** The file only re-exports a service written elsewhere (an integration): its module specifier. */
  reexport?: string | undefined;
  fields: Record<string, Decl>;
  state: Record<string, Decl>;
  store: Record<string, Decl>;
  types: Record<string, Decl>;
  events: Record<string, Decl>;
  commands: Record<string, Command>;
  timers: Record<string, Fn | null>;
  schedules: Record<string, { cron: string; doc?: string; label: string; run: Fn | null }>;
  routes: Record<string, Fn | null>;
  streams: Record<string, { stream: Stream; code: Code; comment?: string | undefined }>;
  handlers: Handler[];
  helpers: Record<string, Code>;
  consts: Record<string, Decl>;
  imports: { from: string; names: string[]; code: Code }[];
  children: ServiceModel[];
  /** Object literals the analyzer owns (edit.ts edits only inside these). */
  objects: {
    spec?: Range;
    state?: Range;
    store?: Range;
    types?: Range;
    events?: Range;
    commands?: Range;
    timers?: Range;
    setupBody?: Range;
  };
  warnings: Warning[];
  errors: string[];
  /** The parser did not answer (its error is in `errors`): the same text may be read later. */
  unread?: boolean;
  errorRanges: Range[];
};

// ------------------------------------------------------------------------------------------
// The ctx API, one entry per member. role: effect (does something), read (reads the outside),
// source (a stream), register (subscribes a handler), info (nothing to draw).
export const DYNAMIC = "any (dynamic)";
export type Evald = { values: string[]; exact: boolean } | null;
export type CtxCall = {
  args: any[];
  vals: Evald[];
  text: (n: any) => string;
  keys: (n: any) => string[] | null;
  /** A property of an object literal argument, as strings (a string, or an array of them). */
  prop: (n: any, key: string) => Evald;
};
export type CtxMember = {
  role: "effect" | "read" | "source" | "register" | "info";
  kind: string;
  icon?: string;
  /** What it acts on, from its arguments. */
  describe?: (c: CtxCall) => {
    target: string;
    label?: string;
    dynamic?: string | undefined;
    fields?: string[] | undefined;
    argsAt?: number;
    edge?: Edge | null;
    wiring?: string | null;
  };
};
const v0 = (e: Evald | undefined) => (e ? e.values[0] : null);
const dyn = (c: CtxCall, i: number) =>
  c.vals[i] ? undefined : c.args[i] ? c.text(c.args[i]) : "(missing)";
/** A topic as the runtime's $wiring names it: under the root without it, else mqtt:<topic>. */
export const localTopic = (t: string) => (t.startsWith("{root}/") ? t.slice(7) : `mqtt:${t}`);
const hostOf = (url: string) => {
  const m = /^[a-z]+:\/\/([^/?#{}]+)/i.exec(url);
  return m ? m[1] : null;
};
export const CTX: Record<string, CtxMember> = {
  call: {
    role: "effect",
    kind: "call",
    icon: "→",
    describe: (c) => {
      const s = v0(c.vals[0]) ?? DYNAMIC,
        k = v0(c.vals[1]) ?? `{${c.args[1] ? short(c.text(c.args[1]), 20) : "?"}}`;
      return {
        target: `${s}.${k}`,
        dynamic: dyn(c, 0) ?? dyn(c, 1),
        argsAt: 2,
        edge: { to: s, how: `call ${k}` },
        wiring: c.vals[0] && c.vals[1] ? `calls:${s}.${k}` : null,
      };
    },
  },
  emit: {
    role: "effect",
    kind: "emit",
    icon: "⚡",
    describe: (c) => {
      const e = v0(c.vals[0]) ?? DYNAMIC;
      return {
        target: e,
        label: `⚡ emit ${e}`,
        dynamic: dyn(c, 0),
        argsAt: 1,
        wiring: c.vals[0] ? `emits:${e}` : null,
      };
    },
  },
  setState: {
    role: "effect",
    kind: "set",
    icon: "✎",
    describe: (c) => {
      const f = c.keys(c.args[0]);
      return {
        target: f ? f.join(", ") : "…",
        label: `✎ state ${f ? f.join(", ") : "…"}`,
        fields: f || undefined,
        argsAt: 0,
      };
    },
  },
  setStore: {
    role: "effect",
    kind: "store",
    icon: "💾",
    describe: (c) => {
      const f = c.keys(c.args[0]);
      return {
        target: f ? f.join(", ") : "…",
        label: `💾 store ${f ? f.join(", ") : "…"}`,
        fields: f || undefined,
        argsAt: 0,
      };
    },
  },
  notify: {
    role: "effect",
    kind: "notify",
    icon: "✉",
    describe: (c) => {
      // `via: ["push"]`: that service, not any notifier
      const via = c.prop(c.args[1], "via");
      const to = (via?.exact && via.values.length === 1 && via.values[0]) || "notifier";
      return {
        target: to,
        label: `✉ notify ${c.args[0] ? short(c.text(c.args[0]), 40) : ""}${to !== "notifier" ? ` → ${to}` : ""}`,
        argsAt: 1,
        edge: { to, how: "notify" },
      };
    },
  },
  provide: { role: "effect", kind: "provide", icon: "＋" }, // target filled by the walker (the child's id)
  "mqtt.publish": {
    role: "effect",
    kind: "publish",
    icon: "📤",
    describe: (c) => {
      const t = v0(c.vals[0]) ?? DYNAMIC;
      return {
        target: t,
        label: `📤 MQTT ${t}`,
        dynamic: dyn(c, 0),
        argsAt: 1,
        edge: { to: c.vals[0] ? `mqtt:${t}` : DYNAMIC, how: "publish" },
        wiring: c.vals[0]?.exact ? `out:${localTopic(t)}` : null,
      };
    },
  },
  "http.request": {
    role: "effect",
    kind: "http",
    icon: "🌐",
    describe: (c) => {
      const h = (c.vals[0] && hostOf(c.vals[0].values[0]!)) || DYNAMIC;
      return {
        target: h,
        label: `🌐 HTTP ${h}`,
        dynamic: h === DYNAMIC ? c.text(c.args[0]) : undefined,
        argsAt: 1,
        edge: { to: h === DYNAMIC ? DYNAMIC : `http:${h}`, how: "http" },
        wiring: h === DYNAMIC ? null : `out:http:${h}`,
      };
    },
  },
  timer: { role: "effect", kind: "timer", icon: "⏱" }, // ctx.timer(name).in/at/cancel: handled by the walker
  get: {
    role: "read",
    kind: "get",
    icon: "👁",
    describe: (c) => {
      const s = v0(c.vals[0]) ?? DYNAMIC;
      return {
        target: s,
        label: `👁 reads ${s}`,
        dynamic: dyn(c, 0),
        edge: { from: s, how: "reads" },
      };
    },
  },
  secret: {
    role: "read",
    kind: "secret",
    icon: "🔑",
    describe: (c) => ({
      target: v0(c.vals[0]) ?? DYNAMIC,
      label: `🔑 secret ${v0(c.vals[0]) ?? DYNAMIC}`,
    }),
  },
  env: {
    role: "read",
    kind: "env",
    icon: "⚙",
    describe: (c) => ({
      target: v0(c.vals[0]) ?? DYNAMIC,
      label: `⚙ env ${v0(c.vals[0]) ?? DYNAMIC}`,
    }),
  },
  latest: {
    role: "read",
    kind: "get",
    icon: "👁",
    describe: (c) => {
      const s = v0(c.vals[0]) ?? DYNAMIC;
      return {
        target: s,
        label: `👁 reads ${s}`,
        dynamic: dyn(c, 0),
        edge: { from: s, how: "reads" },
      };
    },
  },
  until: {
    role: "read",
    kind: "get",
    icon: "⌛",
    describe: (c) => {
      const s = v0(c.vals[0]) ?? DYNAMIC;
      return {
        target: s,
        label: `⌛ waits for ${s}`,
        dynamic: dyn(c, 0),
        edge: { from: s, how: "waits for" },
      };
    },
  },
  ws: {
    role: "effect",
    kind: "ws",
    icon: "🔌",
    describe: (c) => {
      const h = (c.vals[0] && hostOf(c.vals[0].values[0]!)) || DYNAMIC;
      return {
        target: h,
        label: `🔌 WebSocket ${h}`,
        dynamic: h === DYNAMIC ? c.text(c.args[0]) : undefined,
        edge: { to: h === DYNAMIC ? DYNAMIC : `ws:${h}`, how: "ws" },
        wiring: h === DYNAMIC ? null : `out:ws:${h}`,
      };
    },
  },
  // where a socket sends is known when it sends ($wiring)
  udp: {
    role: "effect",
    kind: "udp",
    icon: "📡",
    describe: () => ({ target: "udp", label: "📡 UDP" }),
  },
  blob: {
    role: "effect",
    kind: "blob",
    icon: "📎",
    describe: () => ({ target: "blob", label: "📎 a file by URL" }),
  },
  beat: { role: "info", kind: "beat" },
  restart: { role: "info", kind: "restart" },
  provideAll: { role: "info", kind: "provide" }, // children from a list: drawn when they run
  unprovide: { role: "info", kind: "provide" },
  onStop: { role: "info", kind: "onStop" },
  settings: { role: "info", kind: "settings" },
  "notices.edit": {
    role: "effect",
    kind: "notify",
    icon: "✉",
    describe: () => ({ target: "notifier", label: "✉ edits a notice", argsAt: 1 }),
  },
  "notices.delete": {
    role: "effect",
    kind: "notify",
    icon: "✉",
    describe: () => ({ target: "notifier", label: "✉ takes a notice back", argsAt: 1 }),
  },
  "notices.answer": {
    role: "effect",
    kind: "notify",
    icon: "✉",
    describe: () => ({ target: "chat", label: "✉ answers a button", argsAt: 1 }),
  },
  // a loop and a link run their callbacks in the service's turns
  loop: { role: "register", kind: "loop" },
  link: { role: "register", kind: "link" },
  background: { role: "info", kind: "run" },
  sleep: { role: "info", kind: "sleep" },
  url: { role: "info", kind: "url" },
  local: { role: "info", kind: "local" },
  signal: { role: "info", kind: "signal" },
  alive: { role: "info", kind: "alive" },
  notices: { role: "info", kind: "notices" },
  state$: { role: "source", kind: "state" },
  states$: { role: "source", kind: "states" },
  event$: { role: "source", kind: "event" },
  mqtt$: { role: "source", kind: "mqtt" },
  on: { role: "register", kind: "on" },
  watch: { role: "register", kind: "watch" },
  react: { role: "register", kind: "react" },
  every: { role: "register", kind: "every" },
  log: { role: "info", kind: "log" },
  warn: { role: "info", kind: "log" },
  error: { role: "info", kind: "log" },
  services: { role: "info", kind: "services" },
  dryRun: { role: "info", kind: "dryRun" },
  // ctx.run(fn): fn runs later in the service's turn; its effects are drawn as "callback of ctx.run"
  run: { role: "info", kind: "run" },
  id: { role: "info", kind: "id" },
  root: { role: "info", kind: "root" },
  state: { role: "info", kind: "state" },
  store: { role: "info", kind: "store" },
};

const SPEC_KEYS = new Set([
  "id",
  "kind",
  "title",
  "doc",
  "provides",
  "state",
  "store",
  "types",
  "events",
  "commands",
  "timers",
  "schedules",
  "routes",
  "setup",
  "stop",
  "openState",
  "settings",
  "onSettings",
  "watchdogs",
  "local",
  "volatile",
  "alwaysPublish",
  "requires",
  "storeVersion",
  "migrate",
  "validateSettings",
  "changes",
  "summary",
]);
const CREATE = new Set(["combineLatest", "merge", "zip", "race", "concat", "forkJoin"]);
const ARRAY_ITER = new Set([
  "forEach",
  "map",
  "flatMap",
  "filter",
  "some",
  "every",
  "find",
  "findIndex",
  "reduce",
  "sort",
]);
const INLINE_CALLBACK = new Set(["then", "catch", "finally", "all", "allSettled", "race", "any"]);
const short = (s: string, n = 90) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

export function describeCron(cron: string): string {
  const named: Record<string, string> = {
    "@hourly": "every hour",
    "@daily": "every day at 00:00",
    "@midnight": "every day at 00:00",
    "@weekly": "every Sunday at 00:00",
    "@monthly": "on the 1st at 00:00",
    "@yearly": "every 1 January",
    "@annually": "every 1 January",
  };
  const shorthand = named[cron.trim()];
  if (shorthand) return shorthand;
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return `cron ${cron}`;
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  const num = (x: string) => /^\d+$/.test(x);
  const hm = () => `${h.padStart(2, "0")}:${mi.padStart(2, "0")}`;
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  if (/^\*\/\d+$/.test(mi) && h === "*" && dom === "*" && mon === "*" && dow === "*")
    return `every ${mi.slice(2)} min`;
  if (num(mi) && h === "*" && dom === "*" && mon === "*" && dow === "*")
    return `every hour at :${mi.padStart(2, "0")}`;
  if (num(mi) && /^\*\/\d+$/.test(h) && dom === "*" && mon === "*" && dow === "*")
    return `every ${h.slice(2)} h at :${mi.padStart(2, "0")}`;
  if (num(mi) && num(h) && dom === "*" && mon === "*") {
    if (dow === "*") return `every day at ${hm()}`;
    if (/^[\d,-]+$/.test(dow))
      return `${dow
        .split(",")
        .map((d) =>
          d.includes("-")
            ? d
                .split("-")
                .map((x) => DAYS[+x])
                .join("–")
            : DAYS[+d],
        )
        .join(", ")} at ${hm()}`;
  }
  if (num(mi) && num(h) && num(dom) && mon === "*" && dow === "*")
    return `day ${dom} of each month at ${hm()}`;
  return `cron ${cron}`;
}
const msText = (n: any, text: string) => {
  if (n?.type === "Literal" && typeof n.value === "number") {
    const ms = n.value;
    return ms % 3600000 === 0
      ? `${ms / 3600000} h`
      : ms % 60000 === 0
        ? `${ms / 60000} min`
        : ms % 1000 === 0
          ? `${ms / 1000} s`
          : `${ms} ms`;
  }
  return short(text.replace(/\bctx\./g, ""), 40);
};

type Scope = {
  ctx: Set<string>;
  fns: Map<string, any>;
  locals: Map<string, any>;
  gets: Map<string, string>;
  env: Map<string, any[]>;
};
type W = {
  mode: "setup" | "handler";
  effects: Effect[];
  reads: Set<string>;
  via: string[];
  stack: Set<any>;
  stmt?: any;
  owner: ServiceModel;
  index?: Map<string, Effect>;
};

const NOPE = Symbol("nope");

/** The model of a file's text. Only the parsing waits (syntax.ts). Never rejects: when the parser
 * fails, its error is the model's, so that one file does not take the others with it. */
export async function reflect(file: string, src: string): Promise<ServiceModel> {
  const m = emptyModel(file);
  let syntax: Syntax;
  try {
    syntax = await parse(src);
  } catch (e: any) {
    m.errors.push(`parser: ${String(e?.message || e).split("\n")[0]}`);
    m.errorRanges.push([0, 0]);
    m.unread = true;
    return m;
  }
  for (const e of syntax.errors) {
    m.errors.push(e.message);
    m.errorRanges.push([e.start, e.end]);
  }
  try {
    analyze(m, src, syntax);
  } catch (e: any) {
    m.errors.push(`studio: could not analyse this file (${e?.message || e})`);
    m.errorRanges.push([0, 0]);
  }
  return m;
}

function emptyModel(file: string): ServiceModel {
  return {
    file,
    provides: [],
    fields: {},
    state: {},
    store: {},
    types: {},
    events: {},
    commands: {},
    timers: {},
    schedules: {},
    routes: {},
    streams: {},
    handlers: [],
    helpers: {},
    consts: {},
    imports: [],
    children: [],
    objects: {},
    warnings: [],
    errors: [],
    errorRanges: [],
  };
}

function analyze(m: ServiceModel, src: string, { body }: Syntax) {
  const text = (n: any) => (n ? src.slice(n.start, n.end) : "");
  const code = (n: any): Code => ({ code: text(n), range: [n.start, n.end] });
  const warn = (message: string, n: any, severity: Warning["severity"] = "warning") => {
    const range: Range = Array.isArray(n) ? [n[0], n[1]] : [n.start, n.end];
    if (!m.warnings.some((w) => w.message === message && w.range[0] === range[0]))
      m.warnings.push({ message, range, severity });
  };
  // the comments between the code before and this; one that ends the line of that code is about it
  const comment = (n: any) => {
    const gap = src.slice(n.pos, n.start);
    const line = n.pos ? gap.indexOf("\n") : -1;
    return (
      [...gap.matchAll(/\/\*([\s\S]*?)\*\/|\/\/(.*)/g)]
        .filter((c) => c.index > line)
        .map(([, block, rest]) => (block ?? rest ?? "").replace(/^\*+/, "").trim())
        .join(" ") || undefined
    );
  };
  const unwrap = (n: any): any =>
    n &&
    [
      "TSAsExpression",
      "TSSatisfiesExpression",
      "ParenthesizedExpression",
      "TSNonNullExpression",
      "TSTypeAssertion",
    ].includes(n.type)
      ? unwrap(n.expression)
      : n;
  const isFn = (n: any) =>
    n &&
    (n.type === "ArrowFunctionExpression" ||
      n.type === "FunctionExpression" ||
      n.type === "FunctionDeclaration");
  const keyOf = (p: any): string | undefined =>
    p.computed
      ? p.key?.type === "Literal"
        ? String(p.key.value)
        : undefined
      : p.key?.type === "Identifier"
        ? p.key.name
        : p.key?.type === "Literal"
          ? String(p.key.value)
          : undefined;

  // ---- top level: imports, functions, constants
  const fnNodes = new Map<string, any>();
  const constInit = new Map<string, any>();
  const topDecls: any[] = [];
  for (const st of body) {
    if (st.type === "ImportDeclaration")
      m.imports.push({
        from: st.source.value,
        names: (st.specifiers || []).map((s: any) => s.local.name),
        code: code(st),
      });
    const decl = st.type === "ExportNamedDeclaration" ? st.declaration : st;
    if (decl?.type === "FunctionDeclaration" && decl.id) fnNodes.set(decl.id.name, decl);
    if (decl?.type === "VariableDeclaration") {
      topDecls.push(decl);
      for (const d of decl.declarations) {
        if (d.id.type !== "Identifier" || !d.init) continue;
        const init = unwrap(d.init);
        if (isFn(init)) fnNodes.set(d.id.name, init);
        else constInit.set(d.id.name, d.init);
      }
    }
  }
  for (const [k, n] of fnNodes) m.helpers[k] = code(n);
  const helperRanges = [...fnNodes].map(([k, n]) => ({ k, s: n.start, e: n.end }));
  const helperAt = (pos: number) => helperRanges.find((h) => pos >= h.s && pos < h.e)?.k;

  // ---- literal values (following constants, spreads, loop variables)
  const evalLit = (n0: any, sc?: Scope, depth = 0): any => {
    const n = unwrap(n0);
    if (!n || depth > 10) return NOPE;
    switch (n.type) {
      case "Literal":
        return n.value;
      case "UnaryExpression": {
        const v = evalLit(n.argument, sc, depth + 1);
        return n.operator === "-" && typeof v === "number"
          ? -v
          : n.operator === "!" && v !== NOPE
            ? !v
            : NOPE;
      }
      case "TemplateLiteral": {
        let s = "";
        for (let i = 0; i < n.quasis.length; i++) {
          s += n.quasis[i].value.cooked;
          if (i < n.expressions.length) {
            const v = evalLit(n.expressions[i], sc, depth + 1);
            if (v === NOPE) return NOPE;
            s += String(v);
          }
        }
        return s;
      }
      case "Identifier":
        if (n.name === "undefined") return undefined;
        if (sc?.locals.has(n.name)) return evalLit(sc.locals.get(n.name), sc, depth + 1);
        return constInit.has(n.name) ? evalLit(constInit.get(n.name), undefined, depth + 1) : NOPE;
      case "ArrayExpression": {
        const a = n.elements.map((e: any) => evalLit(e, sc, depth + 1));
        return a.includes(NOPE) ? NOPE : a;
      }
      case "ObjectExpression": {
        const o: any = {};
        for (const p of n.properties) {
          if (p.type === "SpreadElement") {
            const v = evalLit(p.argument, sc, depth + 1);
            if (v === NOPE || typeof v !== "object") return NOPE;
            Object.assign(o, v);
            continue;
          }
          const k = keyOf(p);
          if (k === undefined) return NOPE;
          const v = evalLit(p.value, sc, depth + 1);
          if (v === NOPE) return NOPE;
          o[k] = v;
        }
        return o;
      }
      case "BinaryExpression": {
        const a = evalLit(n.left, sc, depth + 1),
          b = evalLit(n.right, sc, depth + 1);
        if (a === NOPE || b === NOPE) return NOPE;
        switch (n.operator) {
          case "+":
            return a + b;
          case "-":
            return a - b;
          case "*":
            return a * b;
          case "/":
            return a / b;
        }
        return NOPE;
      }
    }
    return NOPE;
  };
  const lit = (n: any, sc?: Scope) => {
    const v = evalLit(n, sc);
    return v === NOPE ? undefined : v;
  };
  // A string argument: its possible values (a loop over a literal list gives several), exact
  // when fully known; parts only known at run time become {placeholders}. null: not a string.
  const evalStrs = (n0: any, sc?: Scope, depth = 0): Evald => {
    const n = unwrap(n0);
    if (!n || depth > 10) return null;
    if (n.type === "Literal")
      return typeof n.value === "string" ? { values: [n.value], exact: true } : null;
    if (n.type === "TemplateLiteral") {
      let acc = [""],
        exact = true;
      for (let i = 0; i < n.quasis.length; i++) {
        acc = acc.map((a) => a + n.quasis[i].value.cooked);
        if (i < n.expressions.length) {
          const e = n.expressions[i];
          const v =
            evalStrs(e, sc, depth + 1) ??
            (() => {
              const l = evalLit(e, sc);
              return l !== NOPE && l !== undefined ? { values: [String(l)], exact: true } : null;
            })();
          if (!v) {
            exact = false;
            acc = acc.map((a) => `${a}{${short(text(e), 30)}}`);
          } else {
            exact &&= v.exact;
            acc = acc.flatMap((a) => v.values.map((x) => a + x));
          }
        }
      }
      return { values: acc, exact };
    }
    if (n.type === "BinaryExpression" && n.operator === "+") {
      const a = evalStrs(n.left, sc, depth + 1),
        b = evalStrs(n.right, sc, depth + 1);
      if (!a || !b) return null;
      return {
        values: a.values.flatMap((x) => b.values.map((y) => x + y)),
        exact: a.exact && b.exact,
      };
    }
    if (n.type === "Identifier") {
      if (sc?.env.has(n.name)) {
        const vs = sc.env.get(n.name)!.map((x) => (typeof x === "string" ? x : null));
        if (vs.some((x) => x === null)) return null;
        return { values: vs as string[], exact: true };
      }
      if (sc?.locals.has(n.name)) return evalStrs(sc.locals.get(n.name), sc, depth + 1);
      if (constInit.has(n.name)) return evalStrs(constInit.get(n.name), undefined, depth + 1);
      return null;
    }
    if (
      n.type === "MemberExpression" &&
      !n.computed &&
      sc &&
      unwrap(n.object)?.type === "Identifier" &&
      sc.ctx.has(unwrap(n.object).name)
    ) {
      if (n.property.name === "root") return { values: ["{root}"], exact: true };
      if (n.property.name === "id" && m.id) return { values: [m.id], exact: true };
    }
    // ctx.env("X", "default"): the default
    if (n.type === "CallExpression" && sc && ctxPath(n.callee, sc) === "env" && n.arguments[1]) {
      const d = evalStrs(n.arguments[1], sc, depth + 1);
      return d ? { values: d.values, exact: false } : null;
    }
    return null;
  };
  // a literal list, also of strings only known as templates (`${ctx.root}/#`)
  const listOf = (n0: any, sc?: Scope): any => {
    const v = evalLit(n0, sc);
    if (v !== NOPE) return v;
    const n = unwrap(n0);
    if (n?.type !== "ArrayExpression") return NOPE;
    const out: any[] = [];
    for (const e of n.elements) {
      const s = evalStrs(e, sc);
      if (!s) return NOPE;
      out.push(...s.values);
    }
    return out;
  };
  const isPlain = (n0: any): boolean => {
    const n = unwrap(n0);
    if (!n) return false;
    if (n.type === "Literal") return true;
    if (n.type === "UnaryExpression") return n.operator === "-" && n.argument.type === "Literal";
    if (n.type === "TemplateLiteral") return n.expressions.length === 0;
    if (n.type === "ArrayExpression")
      return n.elements.every((e: any) => e && e.type !== "SpreadElement" && isPlain(e));
    if (n.type === "ObjectExpression")
      return n.properties.every(
        (p: any) =>
          p.type === "Property" &&
          !p.computed &&
          !p.method &&
          p.kind === "init" &&
          isPlain(p.value),
      );
    return false;
  };
  for (const [k, init] of constInit)
    m.consts[k] = { code: code(init), value: lit(init), editable: false };

  // ---- scopes
  const allCtx = new Set<string>(["ctx"]);
  const paramNames = (p: any): string[] => {
    if (!p) return [];
    if (p.type === "Identifier") return [p.name];
    if (p.type === "AssignmentPattern") return paramNames(p.left);
    if (p.type === "RestElement") return paramNames(p.argument);
    if (p.type === "ObjectPattern")
      return p.properties.flatMap((q: any) =>
        q.type === "RestElement" ? paramNames(q.argument) : paramNames(q.value),
      );
    if (p.type === "ArrayPattern") return p.elements.flatMap((e: any) => paramNames(e));
    if (p.type === "TSParameterProperty") return paramNames(p.parameter);
    return [];
  };
  const isCtxTyped = (p: any) => {
    const t = (p?.type === "AssignmentPattern" ? p.left : p)?.typeAnnotation?.typeAnnotation;
    return (
      t?.type === "TSTypeReference" &&
      t.typeName?.type === "Identifier" &&
      t.typeName.name === "Ctx"
    );
  };
  const top = (): Scope => ({
    ctx: new Set(),
    fns: new Map(fnNodes),
    locals: new Map(),
    gets: new Map(),
    env: new Map(),
  });
  // A function's own scope: params shadow names from outside; ctxIdx: params that are ctx.
  const fnScope = (outer: Scope, fn: any, ctxIdx: Set<number> = new Set()): Scope => {
    const sc: Scope = {
      ctx: new Set(outer.ctx),
      fns: new Map(outer.fns),
      locals: new Map(outer.locals),
      gets: new Map(outer.gets),
      env: new Map(outer.env),
    };
    (fn.params || []).forEach((p: any, i: number) => {
      for (const name of paramNames(p)) {
        sc.ctx.delete(name);
        sc.fns.delete(name);
        sc.locals.delete(name);
        sc.gets.delete(name);
        sc.env.delete(name);
      }
      if ((ctxIdx.has(i) || isCtxTyped(p)) && p.type !== "ObjectPattern")
        for (const name of paramNames(p)) {
          sc.ctx.add(name);
          allCtx.add(name);
        }
    });
    return sc;
  };
  const ctxPath = (callee: any, sc: Scope): string | null => {
    const parts: string[] = [];
    let o = unwrap(callee);
    while (o?.type === "MemberExpression" && !o.computed) {
      parts.unshift(o.property.name);
      o = unwrap(o.object);
    }
    return o?.type === "Identifier" && sc.ctx.has(o.name) && parts.length ? parts.join(".") : null;
  };
  const isCtxId = (n: any, sc: Scope) =>
    unwrap(n)?.type === "Identifier" && sc.ctx.has(unwrap(n).name);

  // ---- conditions
  const NEG: Record<string, string> = {
    "===": "!==",
    "!==": "===",
    "==": "!=",
    "!=": "==",
    "<": ">=",
    ">=": "<",
    ">": "<=",
    "<=": ">",
  };
  const negText = (n0: any): string => {
    const n = unwrap(n0);
    if (n.type === "UnaryExpression" && n.operator === "!") return text(unwrap(n.argument));
    if (n.type === "BinaryExpression" && NEG[n.operator])
      return `${text(n.left)} ${NEG[n.operator]} ${text(n.right)}`;
    if (n.type === "LogicalExpression" && n.operator === "||") {
      const part = (x: any) => {
        const t = negText(x);
        return unwrap(x).type === "LogicalExpression" && unwrap(x).operator === "&&" ? `(${t})` : t;
      };
      return `${part(n.left)} && ${part(n.right)}`;
    }
    const t = text(n0);
    return /^[\w$.?]+(\(.*\))?$/.test(t) ? `!${t}` : `!(${t})`;
  };
  const pretty = (s: string, sc: Scope) => {
    let out = s;
    for (const c of sc.ctx) out = out.replace(new RegExp(`\\b${c}\\.`, "g"), "");
    for (const [v, svc] of sc.gets)
      out = out
        .replace(new RegExp(`\\b${v}\\??\\.`, "g"), `${svc}.`)
        .replace(new RegExp(`\\b${v}\\b`, "g"), svc);
    return short(out);
  };
  const cond = (test: any, negate: boolean, kind: Cond["kind"], sc: Scope): Cond => {
    const t = unwrap(test);
    let label = negate ? negText(test) : text(t);
    // a bare local flag: show what it means
    const flag = /^!?([\w$]+)$/.exec(label)?.[1];
    if (
      flag &&
      sc.locals.has(flag) &&
      text(sc.locals.get(flag)).length <= 40 &&
      !/=>|function/.test(text(sc.locals.get(flag)))
    )
      label = `${label} (${flag} = ${text(sc.locals.get(flag))})`;
    return { kind, text: text(test), label: pretty(label, sc), range: [test.start, test.end] };
  };
  const loopCond = (n: any, label: string, sc: Scope): Cond => ({
    kind: "loop",
    text: text(n),
    label: pretty(label, sc),
    range: [n.start, n.end],
  });

  // ---- walking a function's body: effects with their conditions
  const visited = new Set<number>(); // starts of ctx calls attributed to something
  const exits = (s: any): boolean =>
    !!s &&
    (["ReturnStatement", "ThrowStatement", "ContinueStatement", "BreakStatement"].includes(
      s.type,
    ) ||
      (s.type === "BlockStatement" && s.body.length > 0 && exits(s.body[s.body.length - 1])));
  const hoist = (list: any[], sc: Scope) => {
    for (const s of list) {
      if (s.type === "FunctionDeclaration" && s.id) sc.fns.set(s.id.name, s);
      if (s.type === "VariableDeclaration")
        for (const d of s.declarations) {
          if (d.id.type === "Identifier" && d.init && isFn(unwrap(d.init)))
            sc.fns.set(d.id.name, unwrap(d.init));
        }
    }
  };
  const stmts = (list: any[], conds: Cond[], sc: Scope, w: W) => {
    hoist(list, sc);
    let cs = conds;
    for (const s of list) {
      stmt(s, cs, sc, w);
      if (s.type === "IfStatement" && !s.alternate && exits(s.consequent))
        cs = [...cs, cond(s.test, true, "guard", sc)];
    }
  };
  const stmt = (n: any, conds: Cond[], sc: Scope, w: W) => {
    if (!n) return;
    const prev = w.stmt;
    if (
      w.mode === "setup" &&
      (n.type === "ExpressionStatement" || n.type === "VariableDeclaration")
    )
      w.stmt = n;
    try {
      switch (n.type) {
        case "ExpressionStatement":
          expr(n.expression, conds, sc, w);
          break;
        case "VariableDeclaration":
          for (const d of n.declarations) {
            if (!d.init) continue;
            const init = unwrap(d.init);
            if (isFn(init)) continue; // a local function: followed where it is called
            if (d.id.type === "Identifier") {
              // const x$ = <stream>, in setup
              if (w.mode === "setup") {
                const s = streamOf(d.init, sc);
                if (looksLikeStream(s)) {
                  w.owner.streams[d.id.name] = { stream: s, code: code(n), comment: comment(n) };
                  continue;
                }
              }
              sc.locals.set(d.id.name, d.init);
              if (init.type === "CallExpression" && ctxPath(init.callee, sc) === "timer") {
                visited.add(init.start);
                continue;
              } // const t = ctx.timer("x")
              const g = unwrap(init.type === "AwaitExpression" ? init.argument : init);
              if (g?.type === "CallExpression" && ctxPath(g.callee, sc) === "get") {
                const t = evalStrs(g.arguments[0], sc);
                if (t) sc.gets.set(d.id.name, t.values[0]!);
              }
            } else for (const name of paramNames(d.id)) sc.locals.delete(name);
            expr(d.init, conds, sc, w);
          }
          break;
        case "IfStatement":
          expr(n.test, conds, sc, w);
          stmt(n.consequent, [...conds, cond(n.test, false, "if", sc)], sc, w);
          if (n.alternate) stmt(n.alternate, [...conds, cond(n.test, true, "else", sc)], sc, w);
          break;
        case "BlockStatement":
          stmts(n.body, conds, fork(sc), w);
          break;
        case "ForOfStatement":
        case "ForInStatement": {
          expr(n.right, conds, sc, w);
          const inner = fork(sc);
          const names =
            n.left.type === "VariableDeclaration"
              ? n.left.declarations.flatMap((d: any) => paramNames(d.id))
              : paramNames(n.left);
          for (const x of names) {
            inner.locals.delete(x);
            inner.ctx.delete(x);
          }
          // over a literal list: the loop variable takes each value (targets like `mqtt:${f}`)
          const list = n.type === "ForOfStatement" ? listOf(n.right, sc) : NOPE;
          if (Array.isArray(list) && names.length === 1) inner.env.set(names[0], list);
          stmt(
            n.body,
            [
              ...conds,
              loopCond(
                n.right,
                `for each ${names.join(", ")} ${n.type === "ForOfStatement" ? "of" : "in"} ${text(n.right)}`,
                sc,
              ),
            ],
            inner,
            w,
          );
          break;
        }
        case "ForStatement":
        case "WhileStatement":
        case "DoWhileStatement":
          if (n.init)
            n.init.type === "VariableDeclaration"
              ? stmt(n.init, conds, sc, w)
              : expr(n.init, conds, sc, w);
          expr(n.test, conds, sc, w);
          stmt(
            n.body,
            [
              ...conds,
              loopCond(
                n.test || n,
                n.type === "ForStatement"
                  ? `loop ${text(n)
                      .slice(0, text(n).indexOf(")") + 1)
                      .replace(/^for\s*/, "")}`
                  : `while ${text(n.test)}`,
                sc,
              ),
            ],
            fork(sc),
            w,
          );
          break;
        case "SwitchStatement":
          expr(n.discriminant, conds, sc, w);
          for (const c of n.cases) {
            const cc: Cond = c.test
              ? {
                  kind: "case",
                  text: text(c.test),
                  label: pretty(`${text(n.discriminant)} === ${text(c.test)}`, sc),
                  range: [c.test.start, c.test.end],
                }
              : {
                  kind: "case",
                  text: "default",
                  label: pretty(`${text(n.discriminant)}: other cases`, sc),
                  range: [c.start, c.start + 7],
                };
            stmts(c.consequent, [...conds, cc], fork(sc), w);
          }
          break;
        case "TryStatement":
          stmt(n.block, conds, sc, w);
          if (n.handler)
            stmt(
              n.handler.body,
              [
                ...conds,
                {
                  kind: "catch",
                  text: "catch",
                  label: "on error",
                  range: [n.handler.start, n.handler.start + 5],
                },
              ],
              fork(sc),
              w,
            );
          if (n.finalizer) stmt(n.finalizer, conds, sc, w);
          break;
        case "ReturnStatement":
        case "ThrowStatement":
          expr(n.argument, conds, sc, w);
          break;
        case "LabeledStatement":
          stmt(n.body, conds, sc, w);
          break;
        case "FunctionDeclaration":
        case "EmptyStatement":
        case "BreakStatement":
        case "ContinueStatement":
          break;
        default:
          generic(n, conds, sc, w);
      }
    } finally {
      w.stmt = prev;
    }
  };
  const fork = (sc: Scope): Scope => ({
    ctx: new Set(sc.ctx),
    fns: new Map(sc.fns),
    locals: new Map(sc.locals),
    gets: new Map(sc.gets),
    env: new Map(sc.env),
  });
  // any other node: look for calls inside, without entering function definitions
  const generic = (n: any, conds: Cond[], sc: Scope, w: W) => {
    for (const k in n) {
      if (k === "start" || k === "end" || k === "type") continue;
      const v = n[k];
      if (Array.isArray(v)) {
        for (const x of v) if (x && typeof x.type === "string") expr(x, conds, sc, w);
      } else if (v && typeof v.type === "string") expr(v, conds, sc, w);
    }
  };
  const expr = (n0: any, conds: Cond[], sc: Scope, w: W): void => {
    if (!n0) return;
    const n = n0.type === "ParenthesizedExpression" ? unwrap(n0) : n0;
    switch (n.type) {
      case "CallExpression":
        call(n, conds, sc, w);
        return;
      case "NewExpression": {
        expr(n.callee, conds, sc, w);
        for (const a of n.arguments) {
          const f = unwrap(a);
          if (isFn(f))
            inline(
              f,
              conds,
              sc,
              w,
              n.callee?.name === "Promise" ? null : `callback of new ${text(n.callee)}`,
            );
          else expr(a, conds, sc, w);
        }
        return;
      }
      case "ConditionalExpression":
        expr(n.test, conds, sc, w);
        expr(n.consequent, [...conds, cond(n.test, false, "if", sc)], sc, w);
        expr(n.alternate, [...conds, cond(n.test, true, "else", sc)], sc, w);
        return;
      case "LogicalExpression":
        expr(n.left, conds, sc, w);
        expr(
          n.right,
          [
            ...conds,
            n.operator === "&&"
              ? cond(n.left, false, "and", sc)
              : n.operator === "||"
                ? cond(n.left, true, "and", sc)
                : {
                    kind: "and",
                    text: text(n.left),
                    label: pretty(`${text(n.left)} is null or undefined`, sc),
                    range: [n.left.start, n.left.end],
                  },
          ],
          sc,
          w,
        );
        return;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "FunctionDeclaration":
      case "ClassExpression":
      case "ClassDeclaration":
        return; // a definition: it runs later, where it is called (or as a child service's code)
      case "MemberExpression": {
        let o = unwrap(n.object);
        if (
          o?.type === "Identifier" &&
          sc.locals.has(o.name) &&
          !n.computed &&
          n.property.name === "due"
        )
          o = unwrap(sc.locals.get(o.name));
        if (o?.type === "CallExpression" && ctxPath(o.callee, sc) === "timer") {
          // ctx.timer("x").due
          visited.add(o.start);
          w.reads.add(`timer.${evalStrs(o.arguments[0], sc)?.values[0] ?? DYNAMIC}`);
          for (const a of o.arguments) expr(a, conds, sc, w);
          return;
        }
        const p = ctxPath(n, sc);
        if (p && /^(state|store)\.[\w$]+/.test(p)) w.reads.add(p.split(".").slice(0, 2).join("."));
        generic(n, conds, sc, w);
        return;
      }
      case "ObjectExpression":
        for (const p of n.properties) {
          if (p.type === "SpreadElement") {
            expr(p.argument, conds, sc, w);
            continue;
          }
          if (p.computed) expr(p.key, conds, sc, w);
          if (!p.method && !isFn(unwrap(p.value))) expr(p.value, conds, sc, w);
        }
        return;
      default:
        generic(n, conds, sc, w);
    }
  };
  // a function that runs right here (a callback of forEach, then, new Promise, a local helper)
  const inline = (
    f: any,
    conds: Cond[],
    sc: Scope,
    w: W,
    label: string | null,
    kind: Cond["kind"] = "callback",
  ) => {
    if (w.stack.has(f)) return;
    w.stack.add(f);
    const fsc = fnScope(sc, f);
    const cs = label
      ? [
          ...conds,
          { kind, text: label, label: pretty(label, sc), range: [f.start, f.start] as Range },
        ]
      : conds;
    if (f.body.type === "BlockStatement") stmts(f.body.body, cs, fsc, w);
    else expr(f.body, cs, fsc, w);
    w.stack.delete(f);
  };
  const ctxArgIdx = (args: any[], sc: Scope) =>
    new Set(args.map((a, i) => (isCtxId(a, sc) ? i : -1)).filter((i) => i >= 0));
  const call = (n: any, conds: Cond[], sc: Scope, w: W) => {
    const callee = unwrap(n.callee);
    const args = n.arguments;
    // ctx.timer(name).in(ms) / .at(t) / .cancel()
    const timerCall = (o: any) => {
      o = unwrap(o);
      if (o?.type === "Identifier" && sc.locals.has(o.name)) o = unwrap(sc.locals.get(o.name));
      return o?.type === "CallExpression" && ctxPath(o.callee, sc) === "timer" ? o : null;
    };
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      ["in", "at", "cancel"].includes(callee.property.name) &&
      timerCall(callee.object)
    ) {
      const inner = timerCall(callee.object);
      const name = evalStrs(inner.arguments[0], sc)?.values[0] ?? DYNAMIC;
      const action = callee.property.name;
      const label =
        action === "in"
          ? `⏱ ${name} in ${msText(unwrap(args[0]), text(args[0]))}`
          : action === "cancel"
            ? `⏱ cancel ${name}`
            : `⏱ ${name} ${action} ${short(text(args[0]), 30)}`;
      pushEffect(
        {
          kind: "timer",
          icon: "⏱",
          target: `${name}.${action}`,
          label,
          range: [n.start, n.end],
          when: [],
          via: [],
        },
        n,
        conds,
        w,
        sc,
      );
      visited.add(inner.start);
      for (const a of args) expr(a, conds, sc, w);
      return;
    }
    const p = ctxPath(callee, sc);
    if (p) {
      const entry = CTX[p];
      if (!entry) {
        const head = p.split(".")[0]!;
        if (CTX[head]?.role !== "info")
          warn(
            `ctx.${p} is not known to the studio: add it to CTX in studio/reflect.ts so it is drawn`,
            n,
            "info",
          );
      } else if (entry.role === "register") {
        visited.add(n.start);
        register(entry.kind as any, n, conds, sc, w);
        return;
      } else if (entry.role === "effect" || entry.role === "read") {
        if (p === "provide") provide(n, conds, sc, w);
        else if (!entry.describe) {
          visited.add(n.start);
          warn(
            `ctx.${p}(…) kept in a variable: write ctx.${p}("name").in(…) / .cancel() so the studio can draw it`,
            n,
            "info",
          );
        } else {
          const vals = args.map((a: any) => evalStrs(a, sc));
          const d = entry.describe({
            args: args.map(unwrap),
            vals,
            text: (x) => text(x),
            keys: (x) => {
              const o = unwrap(x);
              return o?.type === "ObjectExpression"
                ? o.properties.map((q: any) =>
                    q.type === "Property"
                      ? (keyOf(q) ?? `[${text(q.key)}]`)
                      : `…${text(q.argument)}`,
                  )
                : null;
            },
            prop: (x, key) => {
              const o = unwrap(x);
              if (o?.type !== "ObjectExpression") return null;
              const q = o.properties.find((q: any) => q.type === "Property" && keyOf(q) === key);
              if (!q) return null;
              const v = unwrap(q.value);
              if (v?.type !== "ArrayExpression") return evalStrs(v, sc);
              const parts = v.elements.map((el: any) => evalStrs(el, sc));
              if (parts.some((x: Evald) => !x)) return null;
              return {
                values: parts.flatMap((x: any) => x.values),
                exact: parts.every((x: any) => x.exact),
              };
            },
          });
          const e: Effect = {
            kind: entry.kind,
            icon: entry.icon || "•",
            target: d.target,
            label: d.label ?? `${entry.icon} ${d.target}`,
            range: [n.start, n.end],
          } as Effect;
          if (d.dynamic) e.dynamic = d.dynamic;
          if (d.fields) e.fields = d.fields;
          if (d.edge) e.edge = d.edge;
          if (d.wiring) e.wiring = d.wiring;
          if (d.argsAt !== undefined && args[d.argsAt]) {
            e.args = code(args[d.argsAt]);
            const v = lit(args[d.argsAt], sc);
            if (v !== undefined) e.argsValue = v;
          }
          pushEffect(e, n, conds, w, sc);
        }
      }
      for (const a of args) {
        const f = unwrap(a);
        if (isFn(f)) inline(f, conds, sc, w, `callback of ctx.${p}`);
        else expr(a, conds, sc, w);
      }
      return;
    }
    if (callee?.type === "Identifier") {
      const name = callee.name;
      if (name === "setTimeout" || name === "setInterval")
        warn(
          `${name} is not durable and runs outside the service's turn: use ctx.timer("…") (survives restarts) or a schedule; RxJS timer() only to recognise something`,
          n,
        );
      if (name === "fetch")
        warn(
          "fetch: reach the outside world through ctx.http.request (tests answer it, dry runs block it)",
          n,
        );
      const local = sc.fns.get(name);
      if (local && local !== fnNodes.get(name)) {
        for (const a of args) expr(a, conds, sc, w);
        if (!w.stack.has(local)) {
          w.via.push(name);
          inline(local, conds, fnScopeLocal(sc, local, args), w, null);
          w.via.pop();
        }
        return;
      }
      const h = fnNodes.get(name);
      if (h) {
        for (const a of args) {
          const f = unwrap(a);
          if (isFn(f)) inline(f, conds, sc, w, `callback of ${name}()`);
          else expr(a, conds, sc, w);
        }
        if (w.stack.has(h)) return;
        // a top-level helper: its ctx is whatever this call passes as ctx
        const idx = ctxArgIdx(args, sc);
        const hs = fnScope(top(), h, idx);
        if (!hs.ctx.size) return;
        if (w.mode === "handler") {
          // once per helper (and ctx position): its effects, with conditions relative to it, are
          // reused at every call site (without this, helpers calling helpers multiply the paths)
          const key = `${h.start}:${[...idx].join(",")}`;
          let c = helperCache.get(key);
          if (!c) {
            if (computing.has(key)) return; // recursion
            computing.add(key);
            const hw: W = {
              mode: "handler",
              effects: [],
              reads: new Set(),
              via: [],
              stack: new Set([h]),
              owner: w.owner,
            };
            try {
              if (h.body.type === "BlockStatement") stmts(h.body.body, [], hs, hw);
              else expr(h.body, [], hs, hw);
            } finally {
              computing.delete(key);
            }
            c = { effects: hw.effects, reads: [...hw.reads] };
            helperCache.set(key, c);
          }
          for (const e of c.effects)
            addEffect(w, { ...e, when: [...conds, ...e.when], via: [...w.via, name, ...e.via] });
          for (const r of c.reads) w.reads.add(r);
          return;
        }
        w.stack.add(h);
        w.via.push(name);
        if (h.body.type === "BlockStatement") stmts(h.body.body, conds, hs, w);
        else expr(h.body, conds, hs, w);
        w.via.pop();
        w.stack.delete(h);
        return;
      }
    }
    // (async () => { ... })(): runs here
    if (isFn(callee)) {
      for (const a of args) expr(a, conds, sc, w);
      inline(callee, conds, sc, w, null);
      return;
    }
    // obj.method(...): array iteration and promise callbacks run here
    if (callee?.type === "MemberExpression") expr(callee.object, conds, sc, w);
    else expr(callee, conds, sc, w);
    const method =
      callee?.type === "MemberExpression" && !callee.computed
        ? callee.property.name
        : callee?.type === "Identifier"
          ? callee.name
          : "";
    for (const a of args) {
      const f = unwrap(a);
      if (!isFn(f)) {
        expr(a, conds, sc, w);
        continue;
      }
      if (ARRAY_ITER.has(method))
        inline(
          f,
          conds,
          sc,
          w,
          `for each ${paramNames(f.params[0]).join(", ") || "item"} of ${text(callee.object)}`,
          "loop",
        );
      else if (INLINE_CALLBACK.has(method)) inline(f, conds, sc, w, null);
      else if (w.mode === "setup") callbackHandler(f, `${text(callee)}(…)`, n, conds, sc);
      else inline(f, conds, sc, w, `callback of ${short(text(callee), 40)}`);
    }
  };
  const fnScopeLocal = (sc: Scope, f: any, args: any[]) => {
    const idx = ctxArgIdx(args, sc);
    return {
      ...fork(sc),
      ctx: new Set([...sc.ctx, ...[...idx].flatMap((i) => paramNames(f.params[i]))]),
    } as Scope;
  };
  const pushEffect = (e: Effect, n: any, conds: Cond[], w: W, sc: Scope) => {
    e.when = conds.slice();
    e.via = w.via.slice();
    const h = helperAt(n.start);
    if (h) e.helper = h;
    void sc;
    addEffect(w, e);
    visited.add(n.start);
  };
  // one effect per place in the code and handler: reached again by another path, it keeps the
  // conditions both paths share
  const addEffect = (w: W, e: Effect) => {
    w.index ??= new Map();
    const k = `${e.range[0]}:${e.range[1]}`;
    const old = w.index.get(k);
    if (!old) {
      w.index.set(k, e);
      w.effects.push(e);
      return;
    }
    let i = 0;
    while (i < old.when.length && i < e.when.length && old.when[i]!.label === e.when[i]!.label) i++;
    if (i < old.when.length) old.when = old.when.slice(0, i);
  };
  const helperCache = new Map<string, { effects: Effect[]; reads: string[] }>();
  const computing = new Set<string>();

  // ---- registrations: handlers
  const register = (
    how: "on" | "watch" | "react" | "every" | "loop" | "link",
    n: any,
    conds: Cond[],
    sc: Scope,
    w: W,
  ) => {
    const a = n.arguments;
    let triggers: Trigger[] = [];
    let stream: Stream | undefined;
    // ctx.loop(name, { work, run, … }) and ctx.link(name, { connect, up, down, … }): their
    // callbacks are the options' functions
    const options = how === "loop" || how === "link";
    if (options) {
      const name = evalStrs(a[0], sc)?.values[0] ?? text(a[0]);
      triggers = [
        {
          kind: how === "loop" ? "every" : "callback",
          target: name,
          label: how === "loop" ? `⟳ loop ${name}` : `🔌 link ${name}`,
          range: [a[0]?.start ?? n.start, a[0]?.end ?? n.end],
        },
      ];
    } else if (how === "react") {
      stream = streamOf(a[0], sc);
      triggers = sourcesOf(stream);
    } else if (how === "on") triggers = onTriggers(a[0], sc);
    else if (how === "watch") triggers = watchTriggers(a[0], sc);
    else
      triggers = [
        {
          kind: "every",
          target: text(a[0]),
          label: `⟳ every ${msText(unwrap(a[0]), text(a[0]))}`,
          range: [a[0]?.start ?? n.start, a[0]?.end ?? n.end],
        },
      ];
    const hw: W = {
      mode: "handler",
      effects: [],
      reads: new Set(),
      via: [],
      stack: new Set(w.stack),
      owner: w.owner,
    };
    const fns: any[] = options
      ? (unwrap(a[1])?.properties || [])
          .filter((p: any) => p.type !== "SpreadElement")
          .map((p: any) => (p.method ? (p.value ?? p) : resolveFn(p.value, sc)))
          .filter(Boolean)
      : [];
    for (const f of fns.slice(1)) {
      hw.stack.add(f);
      const fsc = fnScope(sc, f);
      if (f.body?.type === "BlockStatement") stmts(f.body.body, [], fsc, hw);
      else if (f.body) expr(f.body, [], fsc, hw);
    }
    const fnNode = options ? (fns[0] ?? null) : resolveFn(a[1], sc);
    if (fnNode) {
      hw.stack.add(fnNode);
      // a top-level function cannot see setup's ctx; a local one can
      const fsc = [...fnNodes.values()].includes(fnNode)
        ? fnScope(top(), fnNode)
        : fnScope(sc, fnNode);
      if (fnNode.body.type === "BlockStatement") stmts(fnNode.body.body, [], fsc, hw);
      else expr(fnNode.body, [], fsc, hw);
    } else if (a[1] && !options)
      warn(
        `the studio cannot follow this handler (${short(text(a[1]), 40)}): write it as a function here, or a local function`,
        a[1],
        "info",
      );
    if (stream) streamOps(stream, [], sc, hw);
    if (w.mode !== "setup")
      warn(
        `ctx.${how} inside a handler subscribes again every time it runs; subscribe in setup`,
        n,
      );
    const st = w.mode === "setup" && w.stmt ? w.stmt : n;
    w.owner.handlers.push({
      kind: how === "loop" ? "every" : how === "link" ? "react" : how,
      name: triggers.map((t) => t.label).join(" + "),
      label: triggers.map((t) => t.label).join(" + ") || `ctx.${how}`,
      triggers,
      fn: fnNode ? mkFn(fnNode, hw) : null,
      range: [st.start, n.end],
      when: conds.slice(),
      stream,
      comment: comment(st),
    });
  };
  const callbackHandler = (f: any, what: string, n: any, conds: Cond[], sc: Scope) => {
    const hw: W = {
      mode: "handler",
      effects: [],
      reads: new Set(),
      via: [],
      stack: new Set([f]),
      owner: curOwner,
    };
    const fsc = fnScope(sc, f);
    if (f.body.type === "BlockStatement") stmts(f.body.body, [], fsc, hw);
    else expr(f.body, [], fsc, hw);
    if (!hw.effects.length) return;
    warn(
      `effects in a callback of ${short(what, 40)}: the studio shows them, but cannot tell what triggers it`,
      n,
      "info",
    );
    curOwner.handlers.push({
      kind: "callback",
      name: what,
      label: `← callback of ${short(what, 40)}`,
      triggers: [{ kind: "callback", target: what, label: `← callback of ${short(what, 40)}` }],
      fn: mkFn(f, hw),
      range: [n.start, n.end],
      when: conds.slice(),
    });
  };
  const resolveFn = (n0: any, sc: Scope): any => {
    const n = unwrap(n0);
    if (isFn(n)) return n;
    if (n?.type === "Identifier") return sc.fns.get(n.name) || null;
    // a handler made by a factory: compat("cal") where compat = (key) => (m) => { ... }
    if (n?.type === "CallExpression") {
      const f = resolveFn(n.callee, sc);
      if (!f) return null;
      if (f.body.type !== "BlockStatement") return isFn(unwrap(f.body)) ? unwrap(f.body) : null;
      const ret = f.body.body.find(
        (x: any) => x.type === "ReturnStatement" && isFn(unwrap(x.argument)),
      );
      return ret ? unwrap(ret.argument) : null;
    }
    return null;
  };
  const mkFn = (f: any, w: W): Fn => ({
    params: (f.params || []).map((p: any) => text(p)),
    code: code(f),
    body: code(f.body),
    async: !!f.async,
    effects: w.effects,
    reads: [...w.reads],
  });

  const onTriggers = (a0: any, sc: Scope): Trigger[] => {
    if (!a0) return [];
    const p = evalStrs(a0, sc);
    if (!p)
      return [
        {
          kind: "mqtt",
          target: DYNAMIC,
          label: `← ${DYNAMIC}`,
          dynamic: text(a0),
          range: [a0.start, a0.end],
        },
      ];
    // a template (`mqtt:odd/${x}`) is computed at run time: drawn with its code (a provided
    // service's {name} is matched to each running instance by the server)
    const dynamic = p.exact ? undefined : text(a0);
    return p.values.map((v) => ({ ...trig(v), ...(dynamic ? { dynamic } : {}) }));
    function trig(v: string): Trigger {
      const range: Range = [a0.start, a0.end];
      if (v.startsWith("mqtt:")) {
        const t = v.slice(5);
        return {
          kind: "mqtt",
          target: t,
          label: `← MQTT ${t}`,
          wiring: `in:${localTopic(t)}`,
          from: `mqtt:${t}`,
          range,
        };
      }
      const ev = /^(.+)\/event\/([^/]+)$/.exec(v) as [string, string, string] | null;
      if (ev)
        return {
          kind: "event",
          target: `${ev[1]}/${ev[2]}`,
          label: `← ${ev[1]} ${ev[2]}`,
          wiring: `in:${v}`,
          from: ev[1],
          range,
        };
      const st = /^(.+)\/state$/.exec(v) as [string, string] | null;
      if (st)
        return {
          kind: st[1].includes("+") ? "states" : "state",
          target: st[1],
          label: `← ${st[1]} state`,
          wiring: `in:${v}`,
          from: st[1],
          range,
        };
      return { kind: "topic", target: v, label: `← ${v}`, wiring: `in:${v}`, range };
    }
  };
  const watchTriggers = (a0: any, sc: Scope): Trigger[] => {
    if (!a0) return [];
    const p = evalStrs(a0, sc);
    if (!p)
      return [
        {
          kind: "states",
          target: DYNAMIC,
          label: `← ${DYNAMIC} state`,
          dynamic: text(a0),
          range: [a0.start, a0.end],
        },
      ];
    return p.values.map((v) => ({
      kind: v.includes("+") ? "states" : "state",
      target: v,
      label: `← ${v} state`,
      wiring: `in:${v}/state`,
      from: v,
      range: [a0.start, a0.end],
    }));
  };

  // ---- streams
  const sourceOf = (n: any, sc: Scope): Trigger | null => {
    if (n?.type !== "CallExpression") return null;
    const p = ctxPath(n.callee, sc);
    const range: Range = [n.start, n.end];
    if (p && CTX[p]?.role === "source") {
      const a = n.arguments;
      const s0 = evalStrs(a[0], sc)?.values[0],
        s1 = evalStrs(a[1], sc)?.values[0];
      const d = s0 === undefined ? text(a[0]) : undefined;
      const t0 = s0 ?? DYNAMIC;
      visited.add(n.start);
      switch (p) {
        case "state$":
          return {
            kind: "state",
            target: t0,
            label: `← ${t0} state`,
            wiring: `in:${t0}/state`,
            from: t0,
            dynamic: d,
            range,
          };
        case "states$":
          return {
            kind: "states",
            target: t0,
            label: `← ${t0} state`,
            wiring: `in:${t0}/state`,
            from: t0,
            dynamic: d,
            range,
          };
        case "event$":
          return {
            kind: "event",
            target: `${t0}/${s1 ?? DYNAMIC}`,
            label: `← ${t0} ${s1 ?? DYNAMIC}`,
            wiring: s1 ? `in:${t0}/event/${s1}` : undefined,
            from: t0,
            dynamic: d ?? (s1 === undefined ? text(a[1]) : undefined),
            range,
          };
        case "mqtt$":
          return {
            kind: "mqtt",
            target: t0,
            label: `← MQTT ${t0}`,
            wiring: `in:${localTopic(t0)}`,
            from: `mqtt:${t0}`,
            dynamic: d,
            range,
          };
      }
    }
    // RxJS clocks as sources
    if (
      n.callee?.type === "Identifier" &&
      (n.callee.name === "interval" || (n.callee.name === "timer" && n.arguments.length === 2))
    )
      return {
        kind: "every",
        target: text(n),
        label: `⟳ every ${msText(unwrap(n.arguments.at(-1)), text(n.arguments.at(-1)))}`,
        range,
      };
    return null;
  };
  const streamOf = (n0: any, sc: Scope): Stream => {
    const n = unwrap(n0);
    const s = sourceOf(n, sc);
    if (s) return { kind: "source", trigger: s };
    if (n?.type === "Identifier") {
      if (curOwner.streams[n.name]) return { kind: "ref", name: n.name };
      if (sc.locals.has(n.name)) {
        const inner = streamOf(sc.locals.get(n.name), sc);
        if (looksLikeStream(inner)) return inner;
      }
    }
    if (
      n?.type === "CallExpression" &&
      unwrap(n.callee)?.type === "MemberExpression" &&
      unwrap(n.callee).property?.name === "pipe"
    )
      return {
        kind: "pipe",
        base: streamOf(unwrap(n.callee).object, sc),
        code: code(n),
        ops: n.arguments.map((o: any) => ({
          op: o.type === "CallExpression" && o.callee.type === "Identifier" ? o.callee.name : "?",
          args: o.type === "CallExpression" ? o.arguments.map(code) : [],
          code: code(o),
        })),
      };
    if (
      n?.type === "CallExpression" &&
      n.callee.type === "Identifier" &&
      CREATE.has(n.callee.name)
    ) {
      const ins =
        n.arguments.length === 1 && n.arguments[0].type === "ArrayExpression"
          ? n.arguments[0].elements
          : n.arguments;
      return {
        kind: "combine",
        fn: n.callee.name,
        inputs: ins.map((x: any) => streamOf(x, sc)),
        code: code(n),
      };
    }
    return { kind: "code", code: code(n) };
  };
  const looksLikeStream = (s: Stream): boolean =>
    s.kind === "source" ||
    s.kind === "combine" ||
    (s.kind === "pipe" &&
      (looksLikeStream(s.base) || (s.base.kind === "code" && /\$$/.test(s.base.code.code)))) ||
    (s.kind === "ref" && !!curOwner.streams[s.name]);
  const sourcesOf = (s: Stream, acc: Trigger[] = [], seen = new Set<string>()): Trigger[] => {
    if (s.kind === "source") acc.push(s.trigger);
    if (s.kind === "pipe") {
      sourcesOf(s.base, acc, seen);
      for (const o of s.ops)
        if (o.op === "withLatestFrom" || o.op === "switchMap" || o.op === "mergeMap")
          for (const a of o.args) nestedSources(a.range, acc);
    }
    if (s.kind === "combine") for (const i of s.inputs) sourcesOf(i, acc, seen);
    if (s.kind === "ref" && curOwner.streams[s.name] && !seen.has(s.name)) {
      seen.add(s.name);
      sourcesOf(curOwner.streams[s.name]!.stream, acc, seen);
    }
    if (s.kind === "code")
      acc.push({
        kind: "code",
        target: s.code.code,
        label: `← ${short(s.code.code, 30)}`,
        range: s.code.range,
      });
    return acc;
  };
  // ctx sources inside an operator's arguments (switchMap(() => ctx.event$(...)), withLatestFrom(...))
  const nestedSources = (range: Range, acc: Trigger[]) => {
    const sc = curSetupScope;
    if (!sc) return;
    const visit = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(visit);
      if (typeof n.type !== "string") return;
      if (n.type === "CallExpression") {
        const s = sourceOf(n, sc);
        if (s) {
          acc.push({ ...s, label: s.label.replace(/^←/, "+") });
          return;
        }
      }
      for (const k in n) if (k !== "start" && k !== "end") visit(n[k]);
    };
    visit(nodeAt(range));
  };
  // effects inside operators (tap(() => ctx.setState(...))): the react's, with the operator named
  const streamOps = (s: Stream, conds: Cond[], sc: Scope, w: W, seen = new Set<string>()) => {
    if (s.kind === "ref" && curOwner.streams[s.name] && !seen.has(s.name)) {
      seen.add(s.name);
      streamOps(curOwner.streams[s.name]!.stream, conds, sc, w, seen);
    }
    if (s.kind === "pipe") {
      streamOps(s.base, conds, sc, w, seen);
      for (const o of s.ops)
        for (const a of o.args) {
          const node = nodeAt(a.range);
          const f = unwrap(node);
          if (isFn(f)) {
            w.via.push(o.op);
            inline(f, conds, sc, w, null);
            w.via.pop();
          } else if (node) expr(node, conds, sc, w);
        }
    }
    if (s.kind === "combine") for (const i of s.inputs) streamOps(i, conds, sc, w, seen);
  };
  const nodeIndex = new Map<string, any>();
  const nodeAt = (range: Range) => {
    if (!nodeIndex.size) {
      const idx = (n: any) => {
        if (!n || typeof n !== "object") return;
        if (Array.isArray(n)) return n.forEach(idx);
        if (typeof n.type === "string") nodeIndex.set(`${n.start}:${n.end}`, n);
        for (const k in n) if (k !== "start" && k !== "end") idx(n[k]);
      };
      idx(body);
    }
    return nodeIndex.get(`${range[0]}:${range[1]}`);
  };

  // ---- ctx.provide(spec): a child service, with its own effects
  const provide = (n: any, conds: Cond[], sc: Scope, w: W) => {
    const obj = specObject(n.arguments[0], sc, 0);
    let target = DYNAMIC;
    if (obj) {
      let child = w.owner.children.find((c) => c.objects.spec?.[0] === obj.start);
      if (!child) {
        child = emptyModel(m.file);
        child.template = true;
        child.parent = w.owner.id;
        const saved = curOwner,
          savedScope = curSetupScope;
        curOwner = child;
        try {
          readSpec(obj, child);
        } finally {
          curOwner = saved;
          curSetupScope = savedScope;
        }
        w.owner.children.push(child);
      }
      target = child.id ?? DYNAMIC;
    } else
      warn(
        "ctx.provide with a spec the studio cannot read: the child service is not drawn",
        n,
        "info",
      );
    pushEffect(
      {
        kind: "provide",
        icon: "＋",
        target,
        label: `＋ provides ${target}`,
        range: [n.start, n.end],
        edge: { to: target, how: "provides" },
      } as Effect,
      n,
      conds,
      w,
      sc,
    );
    expr(n.arguments[0], conds, sc, w);
  };
  const specObject = (n0: any, sc: Scope, depth: number): any => {
    const n = unwrap(n0);
    if (!n || depth > 4) return null;
    if (n.type === "ObjectExpression") return n;
    if (n.type === "Identifier")
      return specObject(sc.locals.get(n.name) ?? constInit.get(n.name), sc, depth + 1);
    if (n.type === "CallExpression" && n.callee.type === "Identifier") {
      const f = fnNodes.get(n.callee.name) || sc.fns.get(n.callee.name);
      if (!f) return null;
      if (f.body.type !== "BlockStatement") return specObject(f.body, sc, depth + 1);
      const rets: any[] = [];
      const visit = (x: any) => {
        if (!x || typeof x !== "object") return;
        if (Array.isArray(x)) return x.forEach(visit);
        if (isFn(x) && x !== f) return;
        if (x.type === "ReturnStatement" && x.argument) rets.push(x.argument);
        for (const k in x) if (k !== "start" && k !== "end") visit(x[k]);
      };
      visit(f.body);
      for (const ret of rets) {
        const o = specObject(ret, sc, depth + 1);
        if (o) return o;
      }
    }
    if (
      n.type === "CallExpression" &&
      n.callee.type === "Identifier" &&
      n.callee.name === "defineService"
    )
      return specObject(n.arguments[0], sc, depth + 1);
    return null;
  };

  // ---- the spec
  let curOwner: ServiceModel = m;
  let curSetupScope: Scope | null = null;
  // properties of an object literal, also inside conditional spreads: ...(x ? { a } : {})
  const propsDeep = (obj: any, conds: Cond[] = [], sc: Scope = top()): [string, any, Cond[]][] => {
    const o = unwrap(obj);
    if (o?.type !== "ObjectExpression") return [];
    const out: [string, any, Cond[]][] = [];
    for (const p of o.properties) {
      if (p.type === "Property") {
        const k = keyOf(p);
        // no value: a method still being typed (`run(ctx)`, no body yet)
        if (k !== undefined && p.value) out.push([k, p, conds]);
        continue;
      }
      if (p.type !== "SpreadElement") continue;
      const a = unwrap(p.argument);
      if (a?.type === "ObjectExpression") out.push(...propsDeep(a, conds, sc));
      else if (a?.type === "ConditionalExpression") {
        out.push(
          ...propsDeep(a.consequent, [...conds, cond(a.test, false, "if", sc)], sc),
          ...propsDeep(a.alternate, [...conds, cond(a.test, true, "else", sc)], sc),
        );
      } else if (a?.type === "LogicalExpression" && a.operator === "&&")
        out.push(...propsDeep(a.right, [...conds, cond(a.left, false, "and", sc)], sc));
    }
    return out;
  };
  const specFn = (p: any): any => (p.method ? p.value : resolveFn(p.value, top()));
  const handlerOf = (
    owner: ServiceModel,
    kind: Handler["kind"],
    name: string,
    label: string,
    trig: Trigger,
    p: any,
    fnNode: any,
    when: Cond[],
    ctxIdx = new Set([0]),
  ): Fn | null => {
    if (!fnNode) {
      owner.handlers.push({
        kind,
        name,
        label,
        triggers: [trig],
        fn: null,
        range: [p.start, p.end],
        when,
      });
      return null;
    }
    const w: W = {
      mode: kind === "setup" ? "setup" : "handler",
      effects: [],
      reads: new Set(),
      via: [],
      stack: new Set([fnNode]),
      owner,
    };
    const sc = fnScope(top(), fnNode, ctxIdx);
    if (kind === "setup") curSetupScope = sc;
    if (fnNode.body.type === "BlockStatement") {
      if (kind === "setup") owner.objects.setupBody = [fnNode.body.start, fnNode.body.end];
      stmts(fnNode.body.body, [], sc, w);
    } else expr(fnNode.body, [], sc, w);
    const fn = mkFn(fnNode, w);
    if (kind !== "setup" || fn.effects.length)
      owner.handlers.push({
        kind,
        name,
        label,
        triggers: [trig],
        fn,
        range: [p.start, p.end],
        when,
        comment: comment(p),
      });
    return fn;
  };
  function readSpec(spec: any, model: ServiceModel) {
    model.objects.spec = [spec.start, spec.end];
    const sc0 = top();
    const all = propsDeep(spec);
    // id first: effects use it (ctx.id)
    for (const [k, p] of all)
      if (k === "id") {
        const v = evalStrs(p.value, sc0);
        model.id = v0(v) ?? DYNAMIC;
        model.fields.id = {
          code: code(p.value),
          value: model.id,
          prop: [p.start, p.end],
          editable: !model.template && isPlain(p.value),
          lit: [unwrap(p.value).start, unwrap(p.value).end],
        };
      }
    let setupP: any = null;
    for (const [k, p, conds] of all) {
      if (!SPEC_KEYS.has(k)) warn(`"${k}" is not part of a service spec`, p.key ?? p);
      const v = unwrap(p.value);
      switch (k) {
        case "kind":
        case "title":
        case "doc": {
          const val = lit(p.value) ?? evalStrs(p.value, sc0)?.values[0];
          model.fields[k] = {
            code: code(p.value),
            value: val,
            prop: [p.start, p.end],
            editable: isPlain(p.value),
            lit: [v.start, v.end],
            why: isPlain(p.value) ? undefined : "not a plain literal",
          };
          (model as any)[k] = val;
          break;
        }
        case "provides":
          model.provides = lit(p.value) || [];
          model.fields.provides = { code: code(p.value), value: model.provides, editable: false };
          break;
        case "state":
        case "store":
        case "types":
        case "events": {
          if (v?.type === "ObjectExpression") model.objects[k] = [v.start, v.end];
          const full = lit(p.value);
          const own = new Set<string>();
          for (const [f, fp] of propsDeep(v)) {
            own.add(f);
            const val = unwrap(fp.value);
            const plain = !fp.method && isPlain(fp.value);
            model[k][f] = {
              code: code(fp.value),
              value: lit(fp.value),
              comment: comment(fp),
              prop: [fp.start, fp.end],
              editable: plain && v?.type === "ObjectExpression",
              lit: plain ? [val.start, val.end] : undefined,
              why: plain
                ? undefined
                : `its default is code (${short(text(fp.value), 30)}), not a literal`,
            };
          }
          // fields that come from a constant or a spread: shown, not editable here
          if (full && typeof full === "object")
            for (const [f, val] of Object.entries(full))
              if (!own.has(f))
                model[k][f] = {
                  code: { code: JSON.stringify(val), range: [p.value.start, p.value.end] },
                  value: val,
                  editable: false,
                  why: `it comes from ${short(text(p.value), 30)}`,
                };
          if (v?.type !== "ObjectExpression" && !(full && typeof full === "object"))
            warn(`${k}: the studio cannot read ${short(text(p.value), 30)}`, p.value, "info");
          break;
        }
        case "commands":
          if (v?.type === "ObjectExpression") model.objects.commands = [v.start, v.end];
          for (const [c, cp, cc] of propsDeep(v, conds, sc0)) {
            const cv: any = {};
            for (const [ck, ckp] of propsDeep(cp.value)) cv[ck] = ckp;
            const args = cv.args ? (lit(cv.args.value) ?? {}) : {};
            const trig: Trigger = {
              kind: "command",
              target: `${model.id}.${c}`,
              label: `▶ ${c}(${Object.keys(args)
                .filter((a) => a !== "*")
                .join(", ")})`,
              range: [cp.key.start, cp.key.end],
            };
            const run = cv.run ? specFn(cv.run) : null;
            if (cv.run && !run)
              warn(
                `command ${c}: the studio cannot follow its run (${short(text(cv.run.value), 30)})`,
                cv.run,
                "info",
              );
            const fn = handlerOf(model, "command", c, trig.label, trig, cp, run, cc, new Set([0]));
            model.commands[c] = {
              doc: cv.doc && lit(cv.doc.value),
              args,
              argsCode: cv.args && code(cv.args.value),
              returns: cv.returns && lit(cv.returns.value),
              access: cv.access && lit(cv.access.value),
              run: fn,
              code: code(cp),
              key: code(cp.key),
            };
          }
          break;
        case "timers":
          if (v?.type === "ObjectExpression") model.objects.timers = [v.start, v.end];
          for (const [t, tp, tc] of propsDeep(v, conds, sc0)) {
            const trig: Trigger = {
              kind: "timer",
              target: t,
              label: `⏱ timer ${t}`,
              range: [tp.key.start, tp.key.end],
            };
            // { due, run }: the runtime arms it from due(); run is what it does
            let fnNode = specFn(tp);
            if (tp.value?.type === "ObjectExpression") {
              const tv: any = {};
              for (const [tk, tkp] of propsDeep(tp.value)) tv[tk] = tkp;
              fnNode = tv.run ? specFn(tv.run) : null;
              if (tv.due) trig.label = `⏱ timer ${t} (when due)`;
            }
            model.timers[t] = handlerOf(model, "timer", t, trig.label, trig, tp, fnNode, tc);
          }
          break;
        case "schedules":
          for (const [s, sp, scs] of propsDeep(v, conds, sc0)) {
            const sv: any = {};
            for (const [sk, skp] of propsDeep(sp.value)) sv[sk] = skp;
            const cron = sv.cron ? lit(sv.cron.value) : undefined;
            const label = `⏰ ${typeof cron === "string" ? describeCron(cron) : "cron (computed)"}`;
            const trig: Trigger = {
              kind: "cron",
              target: String(cron ?? DYNAMIC),
              label,
              range: [sp.key.start, sp.key.end],
            };
            const run = sv.run ? specFn(sv.run) : null;
            model.schedules[s] = {
              cron: String(cron ?? ""),
              doc: sv.doc && lit(sv.doc.value),
              label,
              run: handlerOf(model, "schedule", s, `${label} (${s})`, trig, sp, run, scs),
            };
          }
          break;
        case "routes":
          for (const [rk, rp, rc] of propsDeep(v, conds, sc0)) {
            const trig: Trigger = {
              kind: "http",
              target: rk,
              label: `🌐 ${rk}`,
              range: [rp.key.start, rp.key.end],
            };
            model.routes[rk] = handlerOf(model, "route", rk, trig.label, trig, rp, specFn(rp), rc);
          }
          break;
        case "setup":
          setupP = p;
          break;
        case "stop":
          handlerOf(
            model,
            "stop",
            "stop",
            "■ at stop",
            { kind: "stop", target: "stop", label: "■ at stop" },
            p,
            specFn(p),
            conds,
          );
          break;
      }
    }
    // setup last: its handlers come after the declarations
    if (setupP) {
      const f = specFn(setupP);
      if (!f)
        warn(`setup: the studio cannot follow ${short(text(setupP.value), 30)}`, setupP, "info");
      else
        handlerOf(
          model,
          "setup",
          "setup",
          "▶ at start",
          { kind: "start", target: "start", label: "▶ at start" },
          setupP,
          f,
          [],
        );
    }
  }

  let spec: any;
  for (const st of body) {
    if (st.type !== "ExportDefaultDeclaration") continue;
    const d = unwrap(st.declaration);
    if (
      d?.type === "CallExpression" &&
      d.callee.type === "Identifier" &&
      d.callee.name === "defineService"
    )
      spec = unwrap(d.arguments[0]);
    else if (d?.type === "ObjectExpression") spec = d;
    else if (d?.type === "Identifier") spec = specObject(d, top(), 0);
  }
  // `export { default } from "nodematron/integrations/sun.ts"` (or "../integrations/sun.ts"): this
  // file runs a service written elsewhere
  const re = body.find(
    (st) =>
      st.type === "ExportNamedDeclaration" &&
      st.source &&
      st.specifiers?.some((s: any) => (s.exported?.name ?? s.exported?.value) === "default"),
  );
  if (!spec && re) {
    m.reexport = re.source.value;
    return;
  }
  if (spec?.type !== "ObjectExpression") {
    if (!m.errors.length) {
      m.errors.push("no `export default defineService({ ... })` in this file");
      m.errorRanges.push([0, 0]);
    }
    return;
  }
  readSpec(spec, m);

  // ---- rules from AGENTS.md the studio can see
  for (const decl of topDecls)
    for (const d of decl.declarations) {
      if (d.id.type !== "Identifier") continue;
      const name = d.id.name,
        init = unwrap(d.init);
      if (isFn(init)) continue;
      const mutableInit =
        init &&
        ((init.type === "ArrayExpression" && init.elements.length === 0) ||
          (init.type === "ObjectExpression" && init.properties.length === 0) ||
          (init.type === "NewExpression" &&
            ["Map", "Set", "Array", "Subject", "BehaviorSubject"].includes(init.callee?.name)));
      if (decl.kind !== "const" || (mutableInit && isMutated(name))) {
        if (decl.kind === "const" || isAssigned(name))
          warn(
            `module-level ${decl.kind === "const" ? "" : decl.kind + " "}\`${name}\` changes at run time: every instance (reloads, tests) shares it and a restart loses it. Keep it in state/store, or per instance in a WeakMap keyed by ctx`,
            d.id,
          );
      }
    }
  // ctx calls nothing reaches: shown, never silently dropped
  const sweep = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(sweep);
    if (typeof n.type !== "string") return;
    if (n.type === "CallExpression" && !visited.has(n.start)) {
      const parts: string[] = [];
      let o = unwrap(n.callee);
      while (o?.type === "MemberExpression" && !o.computed) {
        parts.unshift(o.property.name);
        o = unwrap(o.object);
      }
      const p = parts.join(".");
      if (
        o?.type === "Identifier" &&
        allCtx.has(o.name) &&
        CTX[p] &&
        (CTX[p].role === "effect" || CTX[p].role === "register")
      )
        warn(
          `the studio cannot tell when this runs (not reached from setup, a command, a timer, a schedule or a route): ${short(text(n), 50)}`,
          n,
          "info",
        );
    }
    for (const k in n) if (k !== "start" && k !== "end") sweep(n[k]);
  };
  sweep(body);

  function isMutated(name: string) {
    let hit = false;
    const visit = (n: any) => {
      if (hit || !n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(visit);
      if (
        n.type === "CallExpression" &&
        n.callee?.type === "MemberExpression" &&
        unwrap(n.callee.object)?.type === "Identifier" &&
        unwrap(n.callee.object).name === name &&
        [
          "push",
          "pop",
          "shift",
          "unshift",
          "splice",
          "set",
          "delete",
          "add",
          "clear",
          "sort",
          "reverse",
          "fill",
          "next",
        ].includes(n.callee.property?.name)
      )
        hit = true;
      if (
        (n.type === "AssignmentExpression" || n.type === "UpdateExpression") &&
        rootName(n.type === "AssignmentExpression" ? n.left : n.argument) === name &&
        (n.type === "UpdateExpression" || n.left.type === "MemberExpression")
      )
        hit = true;
      for (const k in n) if (k !== "start" && k !== "end") visit(n[k]);
    };
    visit(body);
    return hit;
  }
  function isAssigned(name: string) {
    let hit = false;
    const visit = (n: any) => {
      if (hit || !n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(visit);
      if (
        (n.type === "AssignmentExpression" && rootName(n.left) === name) ||
        (n.type === "UpdateExpression" && rootName(n.argument) === name)
      )
        hit = true;
      for (const k in n) if (k !== "start" && k !== "end") visit(n[k]);
    };
    visit(body);
    return hit || isMutated(name);
  }
  function rootName(n: any): string | undefined {
    let o = unwrap(n);
    while (o?.type === "MemberExpression") o = unwrap(o.object);
    return o?.type === "Identifier" ? o.name : undefined;
  }
}

// ------------------------------------------------------------------------------------------
// The house as a graph: who listens to whom and who acts on whom, from the code. Each edge says
// which service's $wiring would confirm it (owner + wiring key), so the server can mark it as
// observed. Dynamic targets go to the node "any (dynamic)", never dropped.
export type GraphEdge = {
  from: string;
  to: string;
  how: string;
  owner: string;
  wiring?: string | undefined;
  dynamic?: string | undefined;
  kind: "in" | "out";
};
export function edges(models: ServiceModel[]): GraphEdge[] {
  const out: GraphEdge[] = [];
  const seen = new Set<string>();
  const add = (e: GraphEdge) => {
    const k = `${e.from}|${e.to}|${e.how}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(e);
    }
  };
  const visit = (m: ServiceModel) => {
    if (!m.id) return;
    for (const h of m.handlers) {
      for (const t of h.triggers)
        if (t.from)
          add({
            from: t.from,
            to: m.id,
            how:
              t.kind === "event"
                ? `event ${t.target.split("/").pop()}`
                : t.kind === "mqtt"
                  ? "mqtt"
                  : "state",
            owner: m.id,
            wiring: t.wiring,
            dynamic: t.dynamic,
            kind: "in",
          });
        else if (t.dynamic)
          add({
            from: DYNAMIC,
            to: m.id,
            how: h.kind,
            owner: m.id,
            dynamic: t.dynamic,
            kind: "in",
          });
      for (const e of h.fn?.effects || []) {
        if (!e.edge) continue;
        if (e.edge.to)
          add({
            from: m.id,
            to: e.edge.to,
            how: e.edge.how,
            owner: m.id,
            wiring: e.wiring,
            dynamic: e.dynamic,
            kind: "out",
          });
        if (e.edge.from)
          add({
            from: e.edge.from,
            to: m.id,
            how: e.edge.how,
            owner: m.id,
            dynamic: e.dynamic,
            kind: "in",
          });
      }
    }
    m.children.forEach(visit);
  };
  models.forEach(visit);
  return out;
}

/** Every handler of a model and of its children, with the service it belongs to. */
export function allHandlers(m: ServiceModel): { service: string; handler: Handler }[] {
  return [
    ...m.handlers.map((h) => ({ service: m.id ?? "?", handler: h })),
    ...m.children.flatMap(allHandlers),
  ];
}
