// The studio: a web code editor for the services, served by the runtime under /studio.
//
//   GET  /studio/                  the page (studio/app), Monaco from node_modules (offline)
//   GET  /studio/api/services      files + running services (registry, $status, $health) + the graph
//                                   (static edges from the code merged with each service's $wiring)
//   GET  /studio/api/file?path=    a file, its hash and its analysis
//   PUT  /studio/api/file          { path, text, baseHash, force? }: 409 if the file changed since
//                                   baseHash; parse + typecheck first (422 with diagnostics unless
//                                   force); then written atomically and reloaded
//   DELETE /studio/api/file?path=&baseHash=
//   POST /studio/api/analyze       { path, text }: the analysis of unsaved text (annotations while typing)
//   POST /studio/api/new           { id, title, template: "automation" | "rule", rule? }
//   POST /studio/api/edit          { path, baseHash, edit }: a structured edit (edit.ts), checked and typechecked
//   POST /studio/api/settings      { service, values }: through the service's config command (live $store)
//   POST /studio/api/call          { service, command, args }: run a command
//   POST /studio/api/why           { service }: the trace service's answer, if there is one
//   GET  /studio/api/libs          the .d.ts the browser's TypeScript needs (runtime, generated types, rxjs)
//   GET  /studio/api/live          Server-Sent Events: state, store, status, health, wiring, meta,
//                                   events, log lines, reload results
//
// Security: the studio writes code that the runtime runs. On a loopback address (HTTP_HOST
// 127.0.0.1, the default) it needs no token, but only answers requests whose Host is loopback (no
// DNS rebinding). On any other address it needs STUDIO_TOKEN (env, or a secret file: see
// runtime/secrets.ts), sent as a Bearer header or the cookie set by /studio/?token=…; without one
// configured it stays locked. Every change (non-GET) needs the header `x-studio: 1` and a matching
// Origin (no cross-site requests). Paths outside the services directory, hidden files and anything
// but .ts/.js/.json are refused.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Stats } from "node:fs";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { gzip } from "node:zlib";
import type { Host } from "../runtime/host.ts";
import { type Entry, onLog, recent } from "../runtime/log.ts";
import { frameworkFile } from "../runtime/pin.ts";
import { secret } from "../runtime/secrets.ts";
import type { EditOp } from "./edit.ts";
import type { GraphEdge, ServiceModel } from "./reflect.ts";
import { type CheckResult, REPO, typecheck, typesFile } from "./typecheck.ts";

export type Mount = {
  prefix: string;
  handle: (req: IncomingMessage, res: ServerResponse, body: Buffer) => any;
};
export type StudioOptions = {
  host: Host;
  dir: string;
  prefix?: string;
  /** Address the HTTP server listens on (default: HTTP_HOST, else 127.0.0.1). */
  httpHost?: string;
  /** Token required for every request (default: STUDIO_TOKEN from the env or a secret file). */
  token?: string;
  /** The runtime reloads saved files itself (WATCH=1); otherwise the studio reloads them. */
  watch?: boolean;
};

const APP = join(REPO, "studio", "app");
const MONACO = join(REPO, "node_modules", "monaco-editor", "min", "vs");
const CACHE = join(REPO, ".run", "studio-cache");
const MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".map": "application/json",
};
const SAFE_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'";
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const isLoopback = (h: string) => /^(127\.\d+\.\d+\.\d+|localhost|::1|\[::1\])$/i.test(h);
const isServiceName = (name: string) =>
  /\.(ts|js)$/.test(name) &&
  !name.startsWith(".") &&
  !name.startsWith("_") &&
  !/\.test\.(ts|js)$/.test(name) &&
  !name.endsWith(".d.ts");
class HttpError extends Error {
  status: number;
  body?: any;
  constructor(status: number, msg: string, body?: any) {
    super(msg);
    this.status = status;
    this.body = body;
  }
}

export async function mountStudio(opts: StudioOptions): Promise<Mount> {
  const { host } = opts;
  const prefix = (opts.prefix ?? "/studio").replace(/\/$/, "");
  const dir = realpathSync(resolve(opts.dir));
  const root = host.root;
  const watching = opts.watch ?? process.env.WATCH === "1";
  const bindHost = opts.httpHost ?? process.env.HTTP_HOST ?? "127.0.0.1";
  const token = opts.token ?? process.env.STUDIO_TOKEN ?? secret("STUDIO_TOKEN");
  const needToken = !!token || !isLoopback(bindHost);
  const tokenHash = token ? createHash("sha256").update(token).digest() : null;
  // the analyzer (and TypeScript) is loaded when the studio is first used, not with the runtime
  let rx: typeof import("./reflect.ts") | null = null;
  const reflectMod = async () => (rx ??= await import("./reflect.ts"));

  // ---------------------------------------------------------------- files
  const relPath = (abs: string) => relative(dir, abs).split(sep).join("/");
  const uriOf = (abs: string) => {
    const r = relative(REPO, abs).split(sep).join("/");
    return r.startsWith("..") ? `file:///services/${relPath(abs)}` : `file:///${r}`;
  };
  function safePath(p: unknown): string {
    if (typeof p !== "string" || !p || p.length > 200) throw new HttpError(400, "a path is needed");
    const parts = p.split(/[\\/]+/);
    if (
      p.startsWith("/") ||
      parts.some((x) => !x || x === "." || x === ".." || x.startsWith(".")) ||
      parts.includes("node_modules")
    )
      throw new HttpError(400, `path not allowed: ${p}`);
    if (!/\.(ts|js|json)$/.test(p)) throw new HttpError(400, "only .ts, .js and .json files");
    const abs = resolve(dir, ...parts);
    if (!abs.startsWith(dir + sep)) throw new HttpError(400, "path outside the services directory");
    // the directory it is in must really be inside (no symlink out)
    let d = dirname(abs);
    while (!existsSync(d)) d = dirname(d);
    const real = realpathSync(d);
    if (real !== dir && !real.startsWith(dir + sep))
      throw new HttpError(400, "path outside the services directory");
    if (existsSync(abs) && !realpathSync(abs).startsWith(dir + sep))
      throw new HttpError(400, "path outside the services directory");
    return abs;
  }
  const readText = (abs: string) => (existsSync(abs) ? readFileSync(abs, "utf8") : null);
  const isService = (abs: string) => dirname(abs) === dir && isServiceName(basename(abs));
  const listFiles = (): string[] => {
    const out: string[] = [];
    const walk = (d: string, depth: number) => {
      for (const n of readdirSync(d).sort()) {
        if (n.startsWith(".") || n === "node_modules") continue;
        const p = join(d, n);
        let st: Stats;
        try {
          st = statSync(p);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (depth < 2) walk(p, depth + 1);
        } else if (/\.(ts|js|json)$/.test(n) && !n.endsWith(".d.ts")) out.push(p);
      }
    };
    walk(dir, 0);
    return out;
  };
  const cache = new Map<string, { key: string; model: ServiceModel }>();
  async function analyze(abs: string, text?: string): Promise<ServiceModel> {
    const { reflect } = await reflectMod();
    if (text !== undefined) return await reflect(abs, text);
    let st: Stats;
    try {
      st = statSync(abs);
    } catch {
      return reflect(abs, "");
    }
    const key = `${st.mtimeMs}:${st.size}`;
    const c = cache.get(abs);
    if (c?.key === key) return c.model;
    const model = await reflect(abs, readFileSync(abs, "utf8"));
    if (!model.unread) cache.set(abs, { key, model });
    return model;
  }

  // ---------------------------------------------------------------- live data (lazy)
  const SUFFIXES = ["state", "$store", "$status", "$health", "$wiring", "$meta"];
  const clients = new Set<ServerResponse>();
  const events: any[] = [];
  let live: Promise<void> | null = null,
    ping: any = null;
  const idOf = (topic: string, suffix: string) =>
    topic.slice(root.length + 1, -(suffix.length + 1));
  function broadcast(type: string, data: any) {
    if (!clients.size) return;
    const line = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) {
      try {
        c.write(line);
      } catch {
        clients.delete(c);
      }
    }
  }
  // subscribed on first use; resolves when what the broker retains has arrived (the bus's cache)
  function startLive(): Promise<void> {
    if (live) return live;
    for (const s of SUFFIXES)
      for (const f of [`${root}/+/${s}`, `${root}/+/+/${s}`]) {
        host.bus.subscribe(f, (m) => {
          const id = idOf(m.topic, s);
          const mid = id.split("/");
          if (mid.length > 1 && (mid[1] === "cmd" || mid[1] === "event")) return; // a command or event named like a suffix
          broadcast(s.replace("$", ""), { id, value: m.payload, at: Date.now() });
        });
      }
    for (const f of [`${root}/+/event/+`, `${root}/+/+/event/+`]) {
      host.bus.subscribe(f, (m) => {
        const i = m.topic.lastIndexOf("/event/");
        const e = {
          id: m.topic.slice(root.length + 1, i),
          event: m.topic.slice(i + 7),
          payload: m.payload,
          at: Date.now(),
          src: m.props?.["x-src"],
        };
        events.push(e);
        if (events.length > 300) events.splice(0, events.length - 300);
        broadcast("event", e);
      });
    }
    onLog((e: Entry) => {
      if (!clients.size) return;
      broadcast("log", e);
      if (e.scope === "host") {
        const r = reloadFromLog(e);
        if (r) broadcast("reload", r);
      }
    });
    return (live = host.bus.sync().catch(() => {}));
  }
  // The runtime's watcher says what happened to a saved file in its log (host.ts watchDir).
  function reloadFromLog(e: Entry) {
    let m = /^reloaded (\S+) \((\d+) ms\)/.exec(e.text);
    if (m) {
      const file = [...host.byFile].find(([, id]) => id === m![1])?.[0];
      return { file: file && relPath(file), id: m[1], ok: true, ms: +m[2]!, at: e.at };
    }
    m = /^reload (\S+) failed, the previous version keeps running: ([\s\S]*)$/.exec(e.text);
    if (m) return { file: m[1], ok: false, error: m[2], at: e.at };
    m = /^unloaded (\S+) \((\S+) is gone\)/.exec(e.text);
    if (m) return { file: m[2], id: m[1], ok: true, removed: true, at: e.at };
    m = /^helper (\S+) changed/.exec(e.text);
    if (m) return { file: m[1], ok: true, restart: true, at: e.at };
    return null;
  }
  function snapshot() {
    const out: Record<string, Record<string, any>> = {};
    for (const s of SUFFIXES) out[s.replace("$", "")] = {};
    for (const [topic, m] of host.bus.retained) {
      if (!topic.startsWith(root + "/")) continue;
      const s = SUFFIXES.find((x) => topic.endsWith("/" + x));
      if (!s) continue;
      const id = idOf(topic, s);
      const mid = id.split("/");
      if (!id || id.includes("$") || (mid.length > 1 && (mid[1] === "cmd" || mid[1] === "event")))
        continue;
      if (m.payload !== null && m.payload !== "") out[s.replace("$", "")]![id] = m.payload;
    }
    return {
      ...out,
      events: events.slice(-200),
      logs: recent.slice(-400),
      root,
      runtime: host.runtimeId,
      watch: watching,
    };
  }

  // ---------------------------------------------------------------- services + graph
  async function services() {
    const files = listFiles();
    const fileInfo: any[] = [];
    const models: ServiceModel[] = [];
    const byId = new Map<string, string>();
    for (const f of files) {
      const info: any = { path: relPath(f), service: isService(f) };
      if (info.service && /\.(ts|js)$/.test(f)) {
        let m = await analyze(f);
        // a re-export of an integration: its id, edges and title come from the code it runs
        const target = m.reexport
          ? (frameworkFile(m.reexport) ?? resolve(dirname(f), m.reexport))
          : null;
        if (target && /\.(ts|js)$/.test(target) && existsSync(target)) {
          m = { ...(await analyze(target)), file: m.file, reexport: m.reexport };
          info.runs = relative(REPO, target).split(sep).join("/");
        }
        models.push(m);
        Object.assign(info, {
          id: m.id,
          title: m.title,
          kind: m.kind,
          errors: m.errors.length,
          warnings: m.warnings.length,
          children: m.children.map((c) => c.id),
        });
        if (m.id) byId.set(m.id, info.path);
      }
      fileInfo.push(info);
    }
    for (const [f, id] of host.byFile)
      if (!byId.has(id) && f.startsWith(dir + sep)) byId.set(id, relPath(f));
    const ret = (id: string, s: string) => {
      const v = host.bus.retained.get(`${root}/${id}/${s}`)?.payload;
      return v === "" ? null : (v ?? null);
    };
    const ids = new Set<string>([...host.registry.keys(), ...byId.keys()]);
    const templates = models.flatMap((m) =>
      m.children
        .filter((c) => c.id)
        .map((c) => ({
          id: c.id!,
          parent: m.id,
          re: `^${c.id!.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\?\{[^}]*\\?\}|\{[^}]*\}/g, "[^/]+")}$`,
        })),
    );
    const list = [...ids]
      .filter((id) => !id.startsWith("$"))
      .sort()
      .map((id) => {
        const meta = host.registry.get(id);
        const model = models.find((m) => m.id === id);
        const tpl = templates.find((t) => new RegExp(t.re).test(id));
        return {
          id,
          title: meta?.title ?? model?.title ?? id,
          kind: meta?.kind ?? model?.kind ?? "service",
          provides: meta?.provides ?? model?.provides ?? [],
          runtime: meta?.runtime ?? null,
          file: byId.get(id) ?? null,
          parent: tpl && !byId.has(id) ? tpl.parent : null,
          status: ret(id, "$status") ?? (meta ? "unknown" : "not running"),
          health: ret(id, "$health"),
          commands: Object.keys(meta?.commands ?? model?.commands ?? {}),
        };
      });
    const { edges } = await reflectMod();
    return {
      root,
      runtime: host.runtimeId,
      watch: watching,
      dir: relative(REPO, dir).split(sep).join("/") || ".",
      files: fileInfo,
      services: list,
      templates,
      graph: graph(
        edges(models),
        list.map((s) => s.id),
        templates,
      ),
    };
  }
  // Static edges (code) merged with what each service was seen doing ($wiring).
  function graph(staticEdges: GraphEdge[], ids: string[], templates: { id: string; re: string }[]) {
    const sub = (s: string) => s.replaceAll("{root}", root);
    const wiring = new Map<string, Set<string>>();
    for (const id of ids) {
      // a service of this runtime: what it did so far (also the last second, not published yet)
      const w =
        host.instances.get(id)?.wiring ?? host.bus.retained.get(`${root}/${id}/$wiring`)?.payload;
      if (!w || typeof w !== "object") continue;
      wiring.set(
        id,
        new Set(
          Object.entries(w).flatMap(([k, v]: any) =>
            v && typeof v[Symbol.iterator] === "function" && typeof v !== "string"
              ? [...v].map((x: string) => `${k}:${x}`)
              : [],
          ),
        ),
      );
    }
    // the observed keys of a static edge's owner; a template owner (device/{name}) is every device
    const ownersOf = (owner: string) => {
      const t = templates.find((x) => x.id === owner);
      return t
        ? ids.filter((id) => new RegExp(t.re).test(id)).map((id) => ({ id, vars: id }))
        : [{ id: owner, vars: "" }];
    };
    const keyFor = (k: string, ownerTpl: string, id: string) => {
      if (!ownerTpl.includes("{")) return k;
      const name =
        new RegExp(
          `^${ownerTpl
            .split(/\{[^}]*\}/)
            .map((x) => x.replace(/[.*+?^$()|[\]\\]/g, "\\$&"))
            .join("([^/]+)")}$`,
        ).exec(id)?.[1] ?? "";
      return k.replace(/\{[^}]*\}/g, name);
    };
    const used = new Map<string, Set<string>>();
    const out: any[] = [];
    for (const e of staticEdges) {
      let observed = false;
      if (e.wiring)
        for (const o of ownersOf(e.owner)) {
          const k = sub(keyFor(e.wiring, e.owner, o.id));
          if (wiring.get(o.id)?.has(k)) {
            observed = true;
            if (!used.has(o.id)) used.set(o.id, new Set());
            used.get(o.id)!.add(k);
          }
        }
      out.push({
        from: sub(e.from),
        to: sub(e.to),
        how: e.how,
        owner: e.owner,
        dynamic: e.dynamic,
        state: observed ? "observed" : "static",
      });
    }
    // seen at run time, not written as such in the code (dynamic targets resolved, other runtimes)
    for (const [id, keys] of wiring) {
      const tpl = templates.find((t) => new RegExp(t.re).test(id));
      for (const k of keys) {
        if (used.get(id)?.has(k)) continue;
        const [kind, ...rest] = k.split(":");
        const what = rest.join(":");
        const owner = tpl?.id ?? id;
        let edge: any = null;
        if (kind === "calls") {
          const i = what.lastIndexOf(".");
          edge = { from: owner, to: what.slice(0, i), how: `call ${what.slice(i + 1)}` };
        } else if (kind === "in") {
          const ev = /^(.+)\/event\/([^/]+)$/.exec(what),
            st = /^(.+)\/state$/.exec(what);
          edge = what.startsWith("mqtt:")
            ? {
                from: tpl ? what.replace(id.split("/").pop()!, "{name}") : what,
                to: owner,
                how: "mqtt",
              }
            : ev
              ? { from: ev[1], to: owner, how: `event ${ev[2]}` }
              : st
                ? { from: st[1], to: owner, how: "state" }
                : { from: `${root}/${what}`, to: owner, how: "mqtt" };
        } else if (kind === "out")
          edge = {
            from: owner,
            to:
              what.startsWith("mqtt:") || what.startsWith("http:")
                ? tpl
                  ? what.replace(id.split("/").pop()!, "{name}")
                  : what
                : `mqtt:${root}/${what}`,
            how: what.startsWith("http:") ? "http" : "publish",
          };
        if (!edge) continue;
        const same = out.find(
          (x) => x.from === edge.from && x.to === edge.to && x.how === edge.how,
        );
        if (same) {
          if (same.state === "static") same.state = "observed";
          continue;
        }
        out.push({ ...edge, owner, state: "observed-only" });
      }
    }
    return { edges: out };
  }

  // ---------------------------------------------------------------- the analysis, for the page
  function clientModel(m: ServiceModel): any {
    const decls = (r: Record<string, any>) =>
      Object.fromEntries(
        Object.entries(r).map(([k, d]) => [
          k,
          {
            value: d.value,
            prop: d.prop,
            lit: d.lit,
            editable: d.editable,
            why: d.why,
            comment: d.comment,
          },
        ]),
      );
    const streamText = (s: any): string =>
      s.kind === "source"
        ? s.trigger.label.replace(/^← /, "")
        : s.kind === "ref"
          ? s.name
          : s.kind === "combine"
            ? `${s.fn}(${s.inputs.map(streamText).join(", ")})`
            : s.kind === "pipe"
              ? `${streamText(s.base)} → ${s.ops.map((o: any) => o.op).join(" → ")}`
              : "(code)";
    return {
      id: m.id,
      kind: m.kind,
      title: m.title,
      doc: m.doc,
      template: m.template,
      parent: m.parent,
      provides: m.provides,
      errors: m.errors,
      errorRanges: m.errorRanges,
      warnings: m.warnings,
      state: decls(m.state),
      store: decls(m.store),
      objects: m.objects,
      events: Object.fromEntries(
        Object.entries(m.events).map(([k, d]) => [k, { value: d.value, prop: d.prop }]),
      ),
      commands: Object.fromEntries(
        Object.entries(m.commands).map(([k, c]) => [
          k,
          { doc: c.doc, args: c.args, access: c.access, key: c.key.range },
        ]),
      ),
      schedules: Object.fromEntries(
        Object.entries(m.schedules).map(([k, s]) => [
          k,
          { cron: s.cron, label: s.label, doc: s.doc },
        ]),
      ),
      timers: Object.keys(m.timers),
      routes: Object.keys(m.routes),
      handlers: m.handlers.map((h) => ({
        kind: h.kind,
        name: h.name,
        label: h.label,
        range: h.range,
        when: h.when,
        comment: h.comment,
        triggers: h.triggers,
        stream: h.stream ? streamText(h.stream) : undefined,
        reads: h.fn?.reads ?? [],
        effects: (h.fn?.effects || []).map((e) => ({
          kind: e.kind,
          icon: e.icon,
          label: e.label,
          target: e.target,
          dynamic: e.dynamic,
          range: e.range,
          when: e.when,
          via: e.via,
          // the conditions written where the effect is (inside its helper), for the annotation on that line
          localWhen:
            e.helper && m.helpers[e.helper]
              ? e.when.filter(
                  (c) =>
                    c.range[0] >= m.helpers[e.helper!]!.range[0] &&
                    c.range[1] <= m.helpers[e.helper!]!.range[1],
                )
              : e.when,
          helper: e.helper,
          args: e.args?.code,
          argsRange: e.args?.range,
          argsValue: e.argsValue,
          wiring: e.wiring,
        })),
      })),
      children: m.children.map(clientModel),
    };
  }

  // ---------------------------------------------------------------- writing
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = lock.then(fn);
    lock = p.catch(() => {});
    return p;
  };
  async function reload(abs: string) {
    if (!isService(abs) || watching) return watching && isService(abs) ? { pending: true } : null;
    const t = performance.now();
    try {
      const r = await host.loadFile(abs);
      const out = {
        file: relPath(abs),
        id: r.id,
        ok: true,
        ms: Math.round(performance.now() - t),
        at: Date.now(),
      };
      broadcast("reload", out);
      return out;
    } catch (e: any) {
      const out = {
        file: relPath(abs),
        ok: false,
        error: e?.stack || e?.message || String(e),
        at: Date.now(),
      };
      broadcast("reload", out);
      return out;
    }
  }
  async function check(abs: string, text: string): Promise<CheckResult & { parse: string[] }> {
    const m = await analyze(abs, text);
    const parse = /\.(ts|js)$/.test(abs) ? m.errors : [];
    if (/\.json$/.test(abs)) {
      try {
        JSON.parse(text);
        return { ok: true, diagnostics: [], others: [], ms: 0, tool: "json", parse };
      } catch (e: any) {
        return {
          ok: false,
          diagnostics: [{ line: 1, col: 1, code: 0, severity: "error", message: e.message }],
          others: [],
          ms: 0,
          tool: "json",
          parse,
        };
      }
    }
    if (parse.length)
      return { ok: false, diagnostics: [], others: [], ms: 0, tool: "parser", parse };
    const tsconfig = join(dir, "tsconfig.json");
    try {
      const checked = await typecheck(abs, text, {
        types: typesFile(dir),
        tsconfig: existsSync(tsconfig) ? tsconfig : undefined,
      });
      return { ...checked, parse };
    } catch (e: any) {
      // the compiler crashed or took too long: said as an error, so "Save anyway" is still offered
      const message = `could not be type-checked: ${e?.message || e}`;
      return {
        ok: false,
        diagnostics: [{ line: 1, col: 1, code: 0, severity: "error", message }],
        others: [],
        ms: 0,
        tool: "tsc",
        parse,
      };
    }
  }
  function write(abs: string, text: string) {
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = join(dirname(abs), `.${basename(abs)}.studio-${randomBytes(3).toString("hex")}`);
    writeFileSync(tmp, text);
    renameSync(tmp, abs); // atomic: the watcher never reads half a file
  }
  async function save(
    path: unknown,
    text: unknown,
    baseHash: unknown,
    force: boolean,
    by = "editor",
  ) {
    if (typeof text !== "string") throw new HttpError(400, "text is needed");
    const abs = safePath(path);
    return serial(async () => {
      const cur = readText(abs);
      if (cur !== null && hash(cur) !== baseHash)
        throw new HttpError(409, "the file changed since you opened it", {
          hash: hash(cur),
          text: cur,
        });
      if (cur === null && baseHash)
        throw new HttpError(409, "the file was deleted since you opened it", {
          hash: null,
          text: null,
        });
      if (cur === text)
        return { saved: true, unchanged: true, hash: hash(text), diagnostics: [], reload: null };
      const c = await check(abs, text);
      if (!c.ok && !force)
        throw new HttpError(
          422,
          c.parse.length
            ? `it does not parse: ${c.parse[0]}`
            : `${c.diagnostics.filter((d) => d.severity === "error").length} type error(s)`,
          { saved: false, check: c },
        );
      const again = readText(abs); // nobody wrote while it was being checked
      if (again !== cur)
        throw new HttpError(409, "the file changed while it was being checked", {
          hash: again === null ? null : hash(again),
          text: again,
        });
      write(abs, text);
      cache.delete(abs);
      broadcast("file", { path: relPath(abs), hash: hash(text), by });
      const model = await analyze(abs);
      return {
        saved: true,
        hash: hash(text),
        check: c,
        model: /\.(ts|js)$/.test(abs) ? clientModel(model) : null,
        reload: await reload(abs),
      };
    });
  }

  // ---------------------------------------------------------------- libs for the browser's TypeScript
  let libsCache: { etag: string; gz: Buffer } | null = null;
  async function libs() {
    const files: Record<string, string> = {};
    for (const n of readdirSync(join(REPO, "runtime")).sort())
      if (n.endsWith(".ts") && !n.endsWith(".test.ts"))
        files[`file:///runtime/${n}`] = readFileSync(join(REPO, "runtime", n), "utf8");
    const types = typesFile(dir);
    if (types) files["file:///types/services.d.ts"] = readFileSync(types, "utf8");
    for (const f of listFiles())
      if (dirname(f) !== dir && /\.ts$/.test(f)) files[uriOf(f)] = readFileSync(f, "utf8"); // helpers (lib/)
    // the integrations a services file can re-export or import (read-only here)
    const integrations = join(REPO, "integrations");
    const walkIntegrations = (d: string) => {
      if (!existsSync(d)) return;
      for (const n of readdirSync(d).sort()) {
        const p = join(d, n);
        if (n.startsWith(".")) continue;
        if (statSync(p).isDirectory()) walkIntegrations(p);
        else if (n.endsWith(".ts") && !n.endsWith(".test.ts") && !n.includes("-fake."))
          files[`file:///${relative(REPO, p).split(sep).join("/")}`] = readFileSync(p, "utf8");
      }
    };
    walkIntegrations(integrations);
    const rxBase = join(REPO, "node_modules", "rxjs", "dist", "types");
    const seen = new Set<string>();
    const follow = (abs: string) => {
      if (seen.has(abs) || !existsSync(abs)) return;
      seen.add(abs);
      const t = readFileSync(abs, "utf8");
      files[`file:///node_modules/rxjs/dist/types/${relative(rxBase, abs).split(sep).join("/")}`] =
        t;
      for (const m of t.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const p = resolve(dirname(abs), m[1]!);
        follow(existsSync(p + ".d.ts") ? p + ".d.ts" : join(p, "index.d.ts"));
      }
    };
    follow(join(rxBase, "index.d.ts"));
    files["file:///node_modules/rxjs/index.d.ts"] = `export * from "./dist/types/index";\n`;
    files["file:///node_modules/@types/studio-shims/index.d.ts"] = SHIMS;
    const json = JSON.stringify({ files });
    const etag = `"${hash(json)}"`;
    if (libsCache?.etag !== etag) libsCache = { etag, gz: await gz(Buffer.from(json)) };
    return libsCache;
  }

  // ---------------------------------------------------------------- static files
  const gz = (b: Buffer) =>
    new Promise<Buffer>((res, rej) => gzip(b, { level: 6 }, (e, out) => (e ? rej(e) : res(out))));
  const gzPending = new Map<string, Promise<string>>();
  const monacoVersion = (() => {
    try {
      return JSON.parse(readFileSync(join(REPO, "node_modules/monaco-editor/package.json"), "utf8"))
        .version;
    } catch {
      return "0";
    }
  })();
  // a compressed copy on disk (made once, off the event loop): the TS worker is 7 MB, 1.5 MB gzipped
  async function gzFile(abs: string, key: string): Promise<string> {
    const out = join(CACHE, key + ".gz");
    if (existsSync(out) && statSync(out).mtimeMs >= statSync(abs).mtimeMs) return out;
    if (!gzPending.has(out))
      gzPending.set(
        out,
        (async () => {
          mkdirSync(dirname(out), { recursive: true });
          const tmp = `${out}.${randomBytes(3).toString("hex")}`;
          writeFileSync(tmp, await gz(readFileSync(abs)));
          renameSync(tmp, out);
          return out;
        })().finally(() => gzPending.delete(out)),
      );
    return gzPending.get(out)!;
  }
  async function sendFile(
    req: IncomingMessage,
    res: ServerResponse,
    abs: string,
    cacheKey: string,
    immutable: boolean,
  ) {
    let st: Stats;
    try {
      st = statSync(abs);
    } catch {
      throw new HttpError(404, "not found");
    }
    if (!st.isFile()) throw new HttpError(404, "not found");
    const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    const headers: Record<string, string> = {
      ...SAFE_HEADERS,
      "content-type": MIME[extname(abs)] || "application/octet-stream",
      etag,
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const wantsGz =
      /\bgzip\b/.test(String(req.headers["accept-encoding"] || "")) &&
      st.size > 1024 &&
      /\.(js|css|json|html|svg)$/.test(abs);
    const file = wantsGz ? await gzFile(abs, cacheKey) : abs;
    if (wantsGz) {
      headers["content-encoding"] = "gzip";
      headers.vary = "accept-encoding";
    }
    headers["content-length"] = String(statSync(file).size);
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    await new Promise<void>((ok, fail) =>
      createReadStream(file).on("error", fail).on("end", ok).pipe(res),
    );
  }

  // ---------------------------------------------------------------- HTTP
  const json = (
    res: ServerResponse,
    status: number,
    body: any,
    extra: Record<string, string> = {},
  ) => {
    res.writeHead(status, {
      ...SAFE_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    });
    res.end(JSON.stringify(body));
  };
  const cookie = (req: IncomingMessage, name: string) =>
    String(req.headers.cookie || "")
      .split(/;\s*/)
      .map((c) => c.split("="))
      .find(([k]) => k === name)
      ?.slice(1)
      .join("=");
  const tokenOk = (t: string | undefined) => {
    if (!t || !tokenHash) return false;
    return timingSafeEqual(createHash("sha256").update(decodeURIComponent(t)).digest(), tokenHash);
  };
  function authorize(req: IncomingMessage, url: URL): string | null {
    const hostHeader = String(req.headers.host || "");
    const hostname = hostHeader.replace(/:\d+$/, "");
    if (needToken) {
      if (!token)
        return "locked: the studio listens on a network address and needs STUDIO_TOKEN (environment or secret file)";
      const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""))?.[1];
      if (
        !tokenOk(bearer) &&
        !tokenOk(cookie(req, "studio_token")) &&
        !tokenOk(url.searchParams.get("token") ?? undefined)
      )
        return "a token is needed (open /studio/?token=…)";
    } else if (!isLoopback(hostname))
      return `the studio answers on loopback only (Host: ${hostHeader})`;
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (req.headers["x-studio"] !== "1") return "missing x-studio header";
      const origin = req.headers.origin;
      if (origin && origin !== "null") {
        try {
          if (new URL(String(origin)).host !== hostHeader) return "cross-site request refused";
        } catch {
          return "bad origin";
        }
      } else if (origin === "null") return "cross-site request refused";
    }
    return null;
  }

  async function api(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
    body: Buffer,
  ) {
    const method = req.method || "GET";
    let input: any = {};
    if (body.length) {
      try {
        input = JSON.parse(body.toString("utf8"));
      } catch {
        throw new HttpError(400, "the body must be JSON");
      }
    }
    await startLive();
    switch (`${method} ${path}`) {
      case "GET services":
        return json(res, 200, await services());
      case "GET file": {
        const abs = safePath(url.searchParams.get("path"));
        const text = readText(abs);
        if (text === null) throw new HttpError(404, `no file ${url.searchParams.get("path")}`);
        const m = /\.(ts|js)$/.test(abs) ? clientModel(await analyze(abs)) : null;
        return json(res, 200, {
          path: relPath(abs),
          uri: uriOf(abs),
          text,
          hash: hash(text),
          service: isService(abs),
          model: m,
        });
      }
      case "POST analyze": {
        const abs = safePath(input.path);
        if (typeof input.text !== "string") throw new HttpError(400, "text is needed");
        return json(res, 200, clientModel(await analyze(abs, input.text)));
      }
      case "POST check": {
        const abs = safePath(input.path);
        if (typeof input.text !== "string") throw new HttpError(400, "text is needed");
        return json(res, 200, await check(abs, input.text));
      }
      case "PUT file":
        return json(
          res,
          200,
          await save(input.path, input.text, input.baseHash ?? null, !!input.force),
        );
      case "DELETE file": {
        const abs = safePath(url.searchParams.get("path"));
        return json(
          res,
          200,
          await serial(async () => {
            const cur = readText(abs);
            if (cur === null) throw new HttpError(404, "no such file");
            if (hash(cur) !== url.searchParams.get("baseHash"))
              throw new HttpError(409, "the file changed since you opened it", {
                hash: hash(cur),
                text: cur,
              });
            unlinkSync(abs);
            cache.delete(abs);
            broadcast("file", { path: relPath(abs), deleted: true });
            if (!watching && isService(abs)) {
              await host.unloadFile(abs);
              broadcast("reload", { file: relPath(abs), ok: true, removed: true, at: Date.now() });
            }
            return { deleted: true };
          }),
        );
      }
      case "POST new": {
        const id = String(input.id || "");
        if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(id))
          throw new HttpError(400, "the id: lowercase letters, digits and dashes");
        if (host.registry.has(id)) throw new HttpError(409, `a service "${id}" already runs`);
        const rel = `${id}.ts`,
          abs = safePath(rel);
        if (existsSync(abs)) throw new HttpError(409, `${rel} already exists`);
        const { templateCode, ruleToCode } = await import("./generate.ts");
        const title = String(input.title || id);
        if (
          input.template === "rule" &&
          (!input.rule?.when || !Array.isArray(input.rule?.then) || !input.rule.then.length)
        )
          throw new HttpError(400, "a rule needs when and then");
        const text =
          input.template === "rule"
            ? ruleToCode({ ...input.rule, id, title })
            : templateCode(id, title);
        return json(res, 200, {
          path: rel,
          ...(await save(rel, text, null, !!input.force, "new")),
        });
      }
      case "POST edit": {
        const abs = safePath(input.path);
        const { edit, EditRefused } = await import("./edit.ts");
        const cur = readText(abs);
        if (cur === null) throw new HttpError(404, "no such file");
        if (hash(cur) !== input.baseHash)
          throw new HttpError(409, "the file changed since you opened it", {
            hash: hash(cur),
            text: cur,
          });
        let r: Awaited<ReturnType<typeof edit>>;
        try {
          r = await edit(abs, cur, input.edit as EditOp);
        } catch (e: any) {
          if (e instanceof EditRefused) throw new HttpError(422, e.message, { refused: true });
          throw e;
        }
        return json(res, 200, {
          ...(await save(input.path, r.src, input.baseHash, false, "edit")),
          text: r.src,
          changedLines: r.changedLines,
          notes: r.notes,
        });
      }
      case "POST settings": {
        const { settingRoute } = await import("./edit.ts");
        const meta = host.registry.get(String(input.service));
        if (!meta) throw new HttpError(404, `${input.service} is not running`);
        const route = settingRoute(meta, input.values || {});
        if ("refused" in route) throw new HttpError(422, route.refused, { refused: true });
        return json(res, 200, {
          via: route.command,
          ...(await command(meta.id, route.command, route.args)),
        });
      }
      case "POST call":
        return json(
          res,
          200,
          await command(String(input.service || ""), String(input.command || ""), input.args ?? {}),
        );
      case "POST why": {
        const trace = host.registry.get("trace");
        if (!trace?.commands?.why)
          throw new HttpError(404, "no trace service with a why command is running");
        return json(
          res,
          200,
          await command("trace", "why", { service: String(input.service || "") }),
        );
      }
      case "GET libs": {
        const l = await libs();
        if (req.headers["if-none-match"] === l.etag) {
          res.writeHead(304, { etag: l.etag });
          return res.end();
        }
        res.writeHead(200, {
          ...SAFE_HEADERS,
          "content-type": "application/json",
          "content-encoding": "gzip",
          etag: l.etag,
          "cache-control": "no-cache",
          vary: "accept-encoding",
        });
        return res.end(l.gz);
      }
      case "GET live": {
        res.writeHead(200, {
          ...SAFE_HEADERS,
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.write(`retry: 2000\nevent: hello\ndata: ${JSON.stringify(snapshot())}\n\n`);
        clients.add(res);
        if (!ping) {
          ping = setInterval(() => {
            for (const c of clients) {
              try {
                c.write(": ping\n\n");
              } catch {
                clients.delete(c);
              }
            }
          }, 25000);
          ping.unref?.();
        }
        const done = () => {
          clients.delete(res);
          if (!clients.size && ping) {
            clearInterval(ping);
            ping = null;
          }
        };
        req.on("close", done);
        res.on("close", done);
        return;
      }
    }
    throw new HttpError(404, `no ${method} ${path}`);
  }
  async function command(service: string, cmd: string, args: any) {
    if (!/^[\w.-]+(\/[\w.-]+)?$/.test(service) || !/^[\w.-]+$/.test(cmd))
      throw new HttpError(400, "service and command names only");
    if (args === null || typeof args !== "object" || Array.isArray(args))
      throw new HttpError(400, "args must be an object");
    const declared = host.registry.get(service)?.commands?.[cmd]?.timeoutMs;
    const t = performance.now();
    try {
      const r = await host.bus.request(`${root}/${service}/cmd/${cmd}`, args, {
        timeoutMs: (declared ?? 10000) + 1000,
        src: "studio",
        props: { "x-by": "studio", "x-via": "studio" },
      });
      return {
        ...(r.payload ?? { ok: false, error: "no answer" }),
        ms: Math.round(performance.now() - t),
      };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e), ms: Math.round(performance.now() - t) };
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, body: Buffer) {
    const url = new URL(req.url || "/", "http://x");
    const path = url.pathname;
    try {
      if (path === prefix) {
        res.writeHead(302, { location: `${prefix}/${url.search}` });
        return res.end();
      }
      const denied = authorize(req, url);
      if (denied) {
        const locked = denied.startsWith("locked");
        if (path.startsWith(`${prefix}/api/`))
          return json(res, locked ? 503 : 403, { error: denied });
        res.writeHead(locked ? 503 : 403, {
          ...SAFE_HEADERS,
          "content-type": "text/plain; charset=utf-8",
        });
        return res.end(
          `Studio: ${denied}\n${locked ? "" : "Add ?token=<STUDIO_TOKEN> to the address; in Docker, `docker compose exec nodematron studio-url` prints it.\n"}`,
        );
      }
      // ?token=… once: kept as a cookie for this path, and taken out of the address bar
      if (url.searchParams.has("token") && needToken) {
        res.writeHead(302, {
          "set-cookie": `studio_token=${encodeURIComponent(url.searchParams.get("token")!)}; Path=${prefix}/; HttpOnly; SameSite=Strict${req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`,
          location: `${prefix}/`,
        });
        return res.end();
      }
      const rest = path.slice(prefix.length + 1);
      if (rest === "" || rest === "index.html") {
        const html = readFileSync(join(APP, "index.html"), "utf8");
        res.writeHead(200, {
          ...SAFE_HEADERS,
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          "content-security-policy": CSP,
        });
        return res.end(html);
      }
      if (rest.startsWith("api/")) return await api(req, res, rest.slice(4), url, body);
      if (rest.startsWith("vs/") || rest.startsWith("app/")) {
        const base = rest.startsWith("vs/") ? MONACO : APP;
        const sub = decodeURIComponent(rest.slice(rest.indexOf("/") + 1));
        const abs = resolve(base, sub);
        if (
          !abs.startsWith(base + sep) ||
          sub.split("/").some((x) => x === ".." || x.startsWith("."))
        )
          throw new HttpError(400, "bad path");
        const immutable = rest.startsWith("vs/") && /-[\w-]{8}\.js$/.test(sub);
        return await sendFile(
          req,
          res,
          abs,
          rest.startsWith("vs/") ? `vs-${monacoVersion}/${sub}` : `app/${sub}`,
          immutable,
        );
      }
      throw new HttpError(404, "not found");
    } catch (e: any) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {}
        return;
      }
      if (e instanceof HttpError)
        return json(res, e.status, { error: e.message, ...(e.body || {}) });
      return json(res, 500, { error: e?.message || String(e) });
    }
  }
  return { prefix, handle };
}

// What the browser's TypeScript needs to know about Node and the runtime's dependencies, without
// shipping @types/node: services reach the outside world through ctx.
const SHIMS = `declare module "node:*";
declare module "mqtt";
declare module "mqtt-packet";
declare var process: any;
declare var Buffer: any;
type Buffer = Uint8Array & { toString(encoding?: string): string };
interface ImportMeta { main?: boolean; dirname?: string; filename?: string }
`;
