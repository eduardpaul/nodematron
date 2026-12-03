// Service host: the API services are written against (defineService, Ctx) and the Host that
// runs them on the bus (instance.ts runs one service).
//
// A service is a plain object (see defineService). Its state and private store live in MQTT
// as retained messages, so a restart (or another runtime) picks them up: there is no
// database. Handlers of one service run one at a time (an actor), in the order the messages
// arrive.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Bus, Msg } from "./bus.ts";
import { dryRun, type HttpClient, type HttpRequest, type HttpResponse, network } from "./http.ts";
import { Instance } from "./instance.ts";
import { logger } from "./log.ts";
import type { Observable as Obs } from "./rx.ts";
import { generateTypes, type Schema, type TypeSpec } from "./schema.ts";
import { secret as readSecret } from "./secrets.ts";

export type { Msg } from "./bus.ts";
export type { FilePart, HttpRequest, HttpResponse } from "./http.ts";
export { Instance } from "./instance.ts";
export type { Schema, TypeSpec } from "./schema.ts";
export type ArgSpec = TypeSpec;

// ---------------------------------------------------------------------------------------------
// Types of the other services: filled by the generated file (generateTypes, from $meta).
// Without it, every id is a string and every state any.
// biome-ignore lint/suspicious/noEmptyInterface: an interface, so the generated file can merge into it
export interface Services {}
type Known = keyof Services & string;
type Typed = [Known] extends [never] ? false : true;
type IsAny<T> = 0 extends 1 & T ? true : false;
type Loose = {
  kind: string;
  provides: string;
  state: any;
  commands: Record<string, { args: any; returns: any }>;
  events: Record<string, any>;
};
type Entry<K> = IsAny<K> extends true ? Loose : K extends Known ? Services[K] : Loose;
/** A service id known to the generated types (any string before they exist). Dynamic ids: `id as any`. */
export type ServiceId = Typed extends true ? Known : string;
type PrefixOf<K> = K extends `${infer A}/${string}` ? A : never;
type Prefix = PrefixOf<Known>;
/** A service id, or several: "device/+". */
export type Pattern = Typed extends true ? Known | `${Prefix}/+` : string;
type Matching<P> = Typed extends false
  ? string
  : P extends `${infer A}/+`
    ? Extract<Known, `${A}/${string}`>
    : P extends Known
      ? P
      : string;
export type StateOf<K> = Entry<K>["state"];
export type CommandsOf<K> = Entry<K>["commands"];
export type EventsOf<K> = Entry<K>["events"];
type ArgsOf<K, C> = C extends keyof CommandsOf<K>
  ? CommandsOf<K>[C] extends { args: infer A }
    ? A
    : any
  : any;
type ReturnsOf<K, C> = C extends keyof CommandsOf<K>
  ? CommandsOf<K>[C] extends { returns: infer R }
    ? R
    : any
  : any;
type ArgsParam<A> = {} extends A ? [args?: A] : [args: A];
/** One of the services a pattern matches, with its state: narrow on `id`. */
export type Each<P> = { [K in Matching<P>]: { id: K; state: StateOf<K> } }[Matching<P>];
/** Services that provide a contract ("light", "notifier"...). */
export type Providing<C extends string> = {
  [K in Known]: C extends Services[K]["provides"] ? K : never;
}[Known];

// ---------------------------------------------------------------------------------------------
// TypeSpec -> TypeScript, at the type level, for a service's own declarations (same meaning
// as schema.ts's tsType: args optional unless required; data present unless required: false).
type Base<T> = T extends { type: "number" }
  ? number
  : T extends { type: "string" }
    ? string
    : T extends { type: "boolean" }
      ? boolean
      : T extends { type: "enum"; values: readonly (infer V)[] }
        ? V
        : T extends { type: "enum" }
          ? string
          : T extends { type: "array"; of: infer O }
            ? Array<FromSpec<O>>
            : T extends { type: "array" }
              ? any[]
              : T extends { type: "object"; props: infer P }
                ? DataOf<P>
                : T extends { type: "object"; of: infer O }
                  ? Record<string, FromSpec<O>>
                  : T extends { type: "object" }
                    ? Record<string, any>
                    : any;
export type FromSpec<T> = T extends { nullable: true } ? Base<T> | null : Base<T>;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type ArgsFromSpec<A> = Simplify<
  {
    [K in keyof A as K extends "*" ? never : A[K] extends { required: true } ? K : never]: FromSpec<
      A[K]
    >;
  } & {
    [K in keyof A as K extends "*"
      ? never
      : A[K] extends { required: true }
        ? never
        : K]?: FromSpec<A[K]>;
  } & ("*" extends keyof A ? Record<string, any> : {})
>;
export type DataOf<P> = Simplify<
  { [K in keyof P as P[K] extends { required: false } ? never : K]: FromSpec<P[K]> } & {
    [K in keyof P as P[K] extends { required: false } ? K : never]?: FromSpec<P[K]>;
  }
>;
type WithTypes<S, Ty> = Simplify<Omit<S, keyof Ty> & { [K in keyof Ty]: FromSpec<Ty[K]> }>;
type EventDef = string | { doc?: string; payload?: Schema };
/** A setting: its type (a TypeSpec, with a doc for whoever sets it) and its default. Without a
 * default (or with null) it is null until someone sets it. */
export type SettingSpec = TypeSpec & { doc: string; default?: any };
/** What "working" means for one of a service's links, and how the runtime recovers it (see
 * Instance.armWatchdogs). check: true = fine; a string (what is wrong), false or a throw = not.
 * staleMs: the service calls ctx.beat(name) at least this often once it has started to. */
export type WatchdogSpec<Cx = any> = {
  doc: string;
  check?: (ctx: Cx) => boolean | string | Promise<boolean | string>;
  /** How often the check runs (default 60 s). */
  everyMs?: number;
  /** A check longer than this fails (default 15 s). */
  timeoutMs?: number;
  /** Failed checks in a row before it recovers (default 2). */
  failures?: number;
  staleMs?: number;
  /** At most one recovery this often (default 10 min), also across restarts. */
  minRestartMs?: number;
  /** Instead of restarting the service. Runs in the service's turn. */
  recover?: (ctx: Cx, reason: string) => any;
};
/** A service's settings as it reads them: with a default, its type; without one, also null. */
export type SettingsOf<Se> = {
  readonly [K in keyof Se]: Se[K] extends { default: {} }
    ? FromSpec<Se[K]>
    : FromSpec<Se[K]> | null;
};
type PayloadsOf<E> = { [K in keyof E]: E[K] extends { payload: infer P } ? DataOf<P> : any };

export type Timer = {
  in(ms: number, data?: any): number;
  at(at: number, data?: any): number;
  cancel(): void;
  readonly due: number | null;
};

/** An HTTP request to one of a service's routes. */
export type HttpIn = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: any;
  text: string;
};
/** What a route answers: { status, body, headers }, or any value (200, JSON). */
export type HttpOut = { status?: number; body?: any; headers?: Record<string, string> } | any;

/** What a service sees. S: its state, St: its store, Ev: its events' payloads, Se: its settings. */
export interface Ctx<S = any, St = any, Ev = Record<string, any>, Se = Record<string, any>> {
  readonly id: string;
  readonly root: string;
  /** Its settings (declared in `settings`, set in the app: studio, chat, `ctl call <id> settings`).
   * A change restarts the service (or calls its onSettings). */
  readonly settings: Se;
  /** A sign of life for a watchdog with staleMs (a loop's each round): overdue, it recovers. */
  beat(name: string): void;
  /** Cleanup when the service stops (restart, reload, settings, watchdog): close a session
   * politely, then for good. May be async; the runtime runs them one after the other, the last
   * registered first, then the spec's stop(), at most Host.stopDeadlineMs (5 s) in all, then goes on. By then the service is
   * stopped: its state, store, events and publishes are ignored, its calls and HTTP fail. */
  onStop(fn: () => void | Promise<void>): void;
  readonly state: S;
  readonly store: St & { $timers: Record<string, { at: number; data: any }> };
  setState(patch: Partial<S>): void;
  setStore(patch: Partial<St>): void;
  // ---- streams: each ends when the service stops; state replays its current value first
  /** Another service's state, every time it changes. */
  state$<K extends ServiceId>(service: K): Obs<StateOf<K>>;
  /** Several services' state: ctx.states$("device/+") -> { id, state }. */
  states$<P extends Pattern>(pattern: P): Obs<Each<P>>;
  /** An event's payload: ctx.event$("doorbell", "press"). */
  event$<K extends ServiceId, E extends keyof EventsOf<K> & string>(
    service: K,
    event: E,
  ): Obs<EventsOf<K>[E]>;
  /** Anything on MQTT. */
  mqtt$(filter: string): Obs<Msg>;
  /** Where a stream acts: fn runs in the service's turn, with the right cause, while it runs. */
  react<T>(stream$: Obs<T>, fn: (value: T) => any): void;
  /** Simple forms: events ("doorbell/event/press") or raw MQTT ("mqtt:hap/#"). */
  on(pattern: string, fn: (m: Msg) => any): void;
  /** Simple form of states$: fn(state, id). */
  watch<P extends Pattern>(
    pattern: P,
    fn: (state: Each<P>["state"], id: Each<P>["id"]) => any,
  ): void;
  /** Another service's current state. */
  get<K extends ServiceId>(service: K): Promise<StateOf<K> | null>;
  /** Run another service's command; waits until it is running. */
  call<K extends ServiceId, C extends keyof CommandsOf<K> & string>(
    service: K,
    command: C,
    ...args: ArgsParam<ArgsOf<K, C>>
  ): Promise<ReturnsOf<K, C>>;
  /** One of its declared events; the payload is required when the event describes one. */
  emit<E extends keyof Ev & string>(
    event: E,
    ...payload: {} extends Ev[E] ? [payload?: Ev[E]] : [payload: Ev[E]]
  ): void;
  /** A durable timer: survives restarts (in $store). Its handler is `timers[name]`. */
  timer(name: string): Timer;
  /** A plain interval while the service runs (not durable: use timers or schedules for that). */
  every(ms: number, fn: () => any): void;
  /** Every service's $meta, or the ones that provide a contract. */
  services(contract?: string): any[];
  /** A message to the house (the first service that provides "notifier"). */
  notify(text: string, extra?: any): Promise<any>;
  /** Starts a child service (an integration's devices): stopped with its parent. */
  provide(spec: ServiceSpec): Promise<void>;
  mqtt: {
    publish(
      topic: string,
      payload: any,
      opts?: { retain?: boolean; qos?: 0 | 1; props?: Record<string, string> },
    ): string;
  };
  /** HTTP out (tests answer it; a dry run sends only GETs). */
  http: { request<T = any>(url: string, req?: HttpRequest): Promise<HttpResponse<T>> };
  /** A secret (token, key) from the environment or a credentials file; undefined if missing. */
  secret(name: string): string | undefined;
  /** True in a dry run: transports the runtime cannot intercept (UDP, WebSocket) must not send. */
  readonly dryRun: boolean;
  /** Runs fn in this service's turn, after the current one: for results that arrive later (a socket, a callback). */
  run<T>(fn: () => T | Promise<T>): Promise<T>;
  /** A process setting from the environment (the runtime's port...). The house's configuration
   * goes in `settings`, its secrets in `secret()`. */
  env(name: string): string | undefined;
  env(name: string, def: string): string;
  log(...a: any[]): void;
  warn(...a: any[]): void;
  error(...a: any[]): void;
}

export type CommandSpec = {
  doc: string;
  args?: Schema;
  returns?: TypeSpec;
  /** How long a caller waits for the answer (default 10 s); also how long its turn may take. */
  timeoutMs?: number;
  /** Who it is for: "household" (any surface) or "owner" (hidden from the house chat). */
  access?: "household" | "owner";
  /** Runs at once, not queued behind the service's other turns: for commands that mostly wait
   * on something outside (a speaker saying a sentence, an answer by voice). Its code must not
   * assume nothing else ran while it awaited. */
  concurrent?: boolean;
  run: (ctx: any, args: any, meta: { by?: string; via?: string; from?: string }) => any;
};
export type ScheduleSpec = {
  /** "m h dom mon dow" in local time (TZ), or @hourly, @daily… */
  cron: string;
  doc?: string;
  /** Run once at start when a run was missed while the runtime was down (default true). */
  catchUp?: boolean;
  run: (ctx: any) => any;
};
/** A service, as the runtime keeps it (untyped). */
export type ServiceSpec = {
  id: string;
  kind?: string;
  title?: string;
  doc?: string;
  provides?: string[];
  state?: Record<string, any>;
  store?: Record<string, any>;
  /** Types of state fields whose default says too little (null, {}, []). */
  types?: Schema;
  /** The state may carry fields not listed (a device mirrors what it reports). */
  openState?: boolean;
  commands?: Record<string, CommandSpec>;
  events?: Record<string, EventDef>;
  timers?: Record<string, (ctx: any, data: any) => any>;
  schedules?: Record<string, ScheduleSpec>;
  /** HTTP routes on the runtime's server: "POST /hooks/diun": (ctx, req) => answer. */
  routes?: Record<string, (ctx: any, req: HttpIn) => HttpOut | Promise<HttpOut>>;
  /** Configuration set in the app, typed, with defaults: ctx.settings; a `settings` command. */
  settings?: Record<string, SettingSpec>;
  /** Called after settings changed (names of the changed ones); without it, the service restarts. */
  onSettings?: (ctx: any, changed: string[]) => any;
  /** Links the runtime watches and recovers (a poll that went deaf, a session that hangs). */
  watchdogs?: Record<string, WatchdogSpec>;
  setup?: (ctx: any) => any;
  stop?: (ctx: any) => any;
};

type C<S, St, Ty, E, Se = {}> = Ctx<WithTypes<S, Ty>, St, PayloadsOf<E>, SettingsOf<Se>>;
/** Declares a service; types its ctx from its state, store, `types` and events, and each
 * command's arguments from their specs. */
export function defineService<
  S extends Record<string, any> = {},
  St extends Record<string, any> = {},
  const Ty extends Schema = {},
  const A extends Record<string, Schema> = {},
  const E extends Record<string, EventDef> = {},
  const Se extends Record<string, SettingSpec> = {},
>(spec: {
  id: string;
  kind?: string;
  title?: string;
  doc?: string;
  provides?: string[];
  state?: S;
  store?: St;
  types?: Ty;
  openState?: boolean;
  events?: E;
  settings?: Se;
  onSettings?: (ctx: C<S, St, Ty, E, Se>, changed: (keyof Se & string)[]) => any;
  watchdogs?: Record<string, WatchdogSpec<C<S, St, Ty, E, Se>>>;
  commands?: {
    [K in keyof A]: {
      doc: string;
      args?: A[K];
      returns?: TypeSpec;
      timeoutMs?: number;
      access?: "household" | "owner";
      concurrent?: boolean;
      run: (
        ctx: C<S, St, Ty, E, Se>,
        args: ArgsFromSpec<A[K]>,
        meta: { by?: string; via?: string; from?: string },
      ) => any;
    };
  };
  timers?: Record<string, (ctx: C<S, St, Ty, E, Se>, data: any) => any>;
  schedules?: Record<
    string,
    { cron: string; doc?: string; catchUp?: boolean; run: (ctx: C<S, St, Ty, E, Se>) => any }
  >;
  routes?: Record<string, (ctx: C<S, St, Ty, E, Se>, req: HttpIn) => HttpOut | Promise<HttpOut>>;
  setup?: (ctx: C<S, St, Ty, E, Se>) => any;
  stop?: (ctx: C<S, St, Ty, E, Se>) => any;
}): ServiceSpec {
  return spec as ServiceSpec;
}

// Writes the generated types to `out` if they changed; true when written.
export function writeTypes(metas: any[], out: string): boolean {
  let hostModule = relative(dirname(resolve(out)), fileURLToPath(import.meta.url)).replaceAll(
    "\\",
    "/",
  );
  if (!hostModule.startsWith(".")) hostModule = "./" + hostModule;
  // runtimes are processes, not services to write code against: their id (runtime/<RUNTIME_ID>)
  // depends on who runs, so the file would change with it (a dev runtime vs `gen-types`)
  const text = generateTypes(
    metas.filter((m) => m?.kind !== "runtime"),
    hostModule,
  );
  let old = "";
  try {
    old = readFileSync(out, "utf8");
  } catch {}
  if (old === text) return false;
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, text);
  return true;
}

/** What services reach the outside world through: swapped by tests, wrapped by a dry run. */
export type HostIO = {
  http: HttpClient;
  secret(name: string): string | undefined;
  env(name: string): string | undefined;
};

const log = logger("host");

/** A service file: top-level .ts/.js, not hidden (.x), not private (_x), not a test (x.test.ts). */
export const isServiceFile = (name: string) =>
  /\.(ts|js)$/.test(name) &&
  !name.startsWith(".") &&
  !name.startsWith("_") &&
  !/\.test\.(ts|js)$/.test(name) &&
  !name.endsWith(".d.ts");

/** What hot reload does when a file under the services directory changes: reload its service, restart
 * the runtime (a helper the services import), or nothing. Nothing for tests, hidden files, generated
 * types (.d.ts), installed packages (node_modules) and the directory's package.json, lockfiles and
 * tsconfig.json: `bun add x` or a types file rewritten by TYPES_OUT must not restart the runtime. */
export function watchAction(dir: string, file: string): "reload" | "helper" | "ignore" {
  const rel = relative(resolve(dir), resolve(file)).split(sep);
  const base = rel[rel.length - 1];
  if (rel[0] === ".." || rel.some((p) => p.startsWith(".") || p === "node_modules"))
    return "ignore";
  if (!/\.(ts|js|json)$/.test(base) || /\.test\.(ts|js)$/.test(base) || base.endsWith(".d.ts"))
    return "ignore";
  if (rel.length === 1 && /^(package(-lock)?|tsconfig|jsconfig)\.json$/.test(base)) return "ignore";
  return rel.length === 1 && isServiceFile(base) ? "reload" : "helper";
}

export class Host {
  bus: Bus;
  root: string;
  runtimeId: string;
  instances = new Map<string, Instance>();
  byFile = new Map<string, string>();
  registry = new Map<string, any>();
  onServices: (() => void) | null = null; // a service started or went away here
  runtimes = new Map<string, string>();
  routes = new Map<string, Instance>();
  io: HostIO;
  dryRun: boolean;
  /** A handler running longer than this is logged and the service's queue moves on. */
  turnLimitMs = 30000;
  /** How long a stopping service's cleanup (ctx.onStop, stop()) may take before it goes on. */
  stopDeadlineMs = 5000;
  /** How long ctx.call waits when the command declares nothing. */
  callTimeoutMs = 10000;
  /** First values for settings nobody has set yet (SETTINGS_FILE, tests): per service id. Once
   * written to the service's $store they are the app's, and changed there. */
  presets: Record<string, Record<string, any>> = {};
  private clockTimer: any;

  constructor(
    bus: Bus,
    root: string,
    runtimeId: string,
    opts: { io?: Partial<HostIO>; dryRun?: boolean } = {},
  ) {
    this.bus = bus;
    this.root = root;
    this.runtimeId = runtimeId;
    this.dryRun = !!opts.dryRun;
    const env = (name: string) => process.env[name];
    const base: HostIO = { http: network, secret: (n) => readSecret(n), env, ...(opts.io || {}) };
    this.io = opts.dryRun ? { ...base, http: dryRun(base.http, (l) => log.info(l)) } : base;
    // every service's description, from any runtime (ids of one or two levels)
    for (const f of [`${root}/+/$meta`, `${root}/+/+/$meta`]) {
      bus.subscribe(f, (m) => {
        if (m.payload && typeof m.payload === "object" && m.payload.id)
          this.registry.set(m.payload.id, m.payload);
        else this.registry.delete(m.topic.slice(root.length + 1, -"/$meta".length));
        this.scheduleTypes();
      });
    }
    bus.subscribe(`${root}/$runtime/+/status`, (m) =>
      this.runtimes.set(m.topic.split("/")[2], m.text),
    );
    // after a reconnection: say again that our services take commands (a last will may have
    // been published while we were away)
    bus.onConnect(() => {
      for (const i of this.instances.values()) if (i.status === "online") i.setStatus("online");
    });
  }

  /** Waits until the registry and runtimes reflect the broker. */
  async init() {
    await this.bus.sync();
  }

  /** The other runtime that runs a service now, if any. */
  ownerOf(id: string): string | null {
    const meta = this.registry.get(id);
    return meta?.runtime &&
      meta.runtime !== this.runtimeId &&
      this.runtimes.get(meta.runtime) === "online"
      ? meta.runtime
      : null;
  }

  /** Throws if another process with this runtime id is alive (it would run every service twice). */
  async claim() {
    const topic = `${this.root}/$runtime/${this.runtimeId}/status`;
    const off = this.bus.subscribe(topic, () => {});
    await this.bus.sync();
    const status = this.bus.retained.get(topic)?.text;
    off();
    if (status !== "online") return;
    try {
      await this.bus.request(
        `${this.root}/runtime/${this.runtimeId}/cmd/stats`,
        {},
        { timeoutMs: 3000 },
      );
    } catch {
      log.warn(`runtime ${this.runtimeId} was marked online but does not answer: taking over`);
      return;
    }
    throw new Error(
      `runtime "${this.runtimeId}" is already running on this broker (two would run every service twice). Stop it, or use another RUNTIME_ID.`,
    );
  }

  // Types for the editor: rewrites `out` (only when it changes) whenever a service starts,
  // changes or goes away, in any runtime on this broker.
  typesOut: string | null = null;
  typesDue: any;
  watchTypes(out: string) {
    this.typesOut = resolve(out);
    this.scheduleTypes();
  }
  scheduleTypes() {
    if (!this.typesOut) return;
    clearTimeout(this.typesDue);
    this.typesDue = setTimeout(() => {
      const metas = [...this.registry.values()];
      try {
        if (writeTypes(metas, this.typesOut!))
          log.info(
            `types: ${this.typesOut} (${metas.filter((m: any) => m?.kind !== "runtime").length} services)`,
          );
      } catch (e) {
        log.error("writing types:", e);
      }
    }, 300);
  }

  /** Watches the wall clock: when it jumps (NTP after boot, a wrong RTC), timers are planned again. */
  watchClock(everyMs = 30000) {
    let wall = Date.now(),
      mono = performance.now();
    this.clockTimer = setInterval(() => {
      const w = Date.now(),
        m = performance.now();
      const drift = w - wall - (m - mono);
      wall = w;
      mono = m;
      if (Math.abs(drift) > 2000) {
        log.warn(`the clock jumped ${(drift / 1000).toFixed(1)} s: planning every timer again`);
        for (const i of this.instances.values()) i.rearm();
      }
    }, everyMs);
  }

  // Resolves when a service can take commands: started here, or described by a runtime that is online.
  async ready(service: string, timeoutMs = 10000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (this.instances.get(service)?.started && !this.instances.get(service)?.stopped) return;
      const meta = this.registry.get(service);
      if (meta && meta.runtime !== this.runtimeId && this.runtimes.get(meta.runtime) === "online")
        return;
      if (Date.now() > until) throw new Error(`service ${service} is not running`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async startSpec(spec: ServiceSpec, version = "") {
    // two running instances of one id would both answer its commands and act twice
    const running = this.instances.get(spec.id);
    if (running && !running.stopped)
      throw new Error(`${spec.id} already runs here (two files with the same id?)`);
    const i = new Instance(this, spec, version);
    this.instances.set(spec.id, i);
    try {
      await i.start();
    } catch (e) {
      if (this.instances.get(spec.id) === i) this.instances.delete(spec.id);
      this.onServices?.();
      throw e;
    }
    return i;
  }

  /** Stops a service and starts it again with the same code (its settings changed, a watchdog). */
  async restart(id: string, why = "settings changed") {
    const old = this.instances.get(id);
    if (!old || old.stopped) return;
    await old.stop();
    if (this.instances.get(id) !== old) return; // reloaded or unloaded meanwhile
    try {
      await this.startSpec(old.spec, old.version);
      log.info(`restarted ${id} (${why})`);
    } catch (e) {
      log.error(`${id} did not start again (${why}):`, e);
    }
  }

  addRoute(key: string, i: Instance) {
    const k = normRoute(key);
    const other = this.routes.get(k);
    if (other && other !== i && !other.stopped)
      throw new Error(`route ${k} is already served by ${other.id}`);
    this.routes.set(k, i);
  }
  removeRoute(key: string, i: Instance) {
    const k = normRoute(key);
    if (this.routes.get(k) === i) this.routes.delete(k);
  }
  /** The service and route key that answer a request, if any. */
  route(method: string, path: string): { instance: Instance; key: string } | null {
    for (const k of [`${method.toUpperCase()} ${path}`, `* ${path}`]) {
      const i = this.routes.get(k);
      if (i)
        return {
          instance: i,
          key: Object.keys(i.spec.routes || {}).find((r) => normRoute(r) === k)!,
        };
    }
    return null;
  }

  async loadFile(file: string) {
    const version = String(statSync(file).mtimeMs);
    // A new path each time: Bun's module cache ignores query strings (Node's does not).
    // The copy sits next to the file so its relative imports still resolve.
    const copy = join(
      dirname(file),
      `.${basename(file)}.${version.replace(".", "_")}${file.slice(file.lastIndexOf("."))}`,
    );
    copyFileSync(file, copy);
    let mod: any;
    try {
      mod = await import(pathToFileURL(copy).href);
    } catch (e) {
      throw importError(e, copy, file);
    } finally {
      try {
        unlinkSync(copy);
      } catch {}
    }
    const spec: ServiceSpec = mod.default;
    if (!spec?.id)
      throw new Error(
        `${file}: default export is not a service (export default defineService({...}))`,
      );
    const oldId = this.byFile.get(file),
      old = oldId ? this.instances.get(oldId) : undefined;
    // another file's service: refused before anything is stopped or remembered for this file
    const other = this.instances.get(spec.id);
    if (other && other !== old && !other.stopped)
      throw new Error(`${file}: ${spec.id} already runs here (from another file)`);
    if (old) {
      await old.stop();
      this.instances.delete(oldId!);
      this.onServices?.();
    }
    this.byFile.set(file, spec.id);
    const t = performance.now();
    try {
      await this.startSpec(spec, version);
    } catch (e) {
      // the new version does not start: the previous one goes back to work
      if (old) {
        this.byFile.set(file, old.id);
        await this.startSpec(old.spec, old.version).then(
          () => log.warn(`${old.id}: the previous version is running again`),
          (e2) => log.error(`${old.id}: the previous version did not start either:`, e2),
        );
      }
      throw e;
    }
    return { id: spec.id, ms: performance.now() - t };
  }

  /** Loads every service file of a directory (concurrently). only/skip: service file names without extension. */
  async loadDir(dir: string, opts: { only?: string[]; skip?: string[] } = {}) {
    const files = readdirSync(dir)
      .filter(isServiceFile)
      .filter((f) => {
        const name = f.replace(/\.(ts|js)$/, "");
        return (!opts.only?.length || opts.only.includes(name)) && !opts.skip?.includes(name);
      })
      .sort();
    const failed: string[] = [];
    await Promise.all(
      files.map(async (f) => {
        try {
          const r = await this.loadFile(resolve(dir, f));
          log.info(`started ${r.id} (${r.ms.toFixed(0)} ms)`);
        } catch (e: any) {
          failed.push(f);
          log.error(`${f} did not start:`, e);
        }
      }),
    );
    return { files, failed };
  }

  /** Stops the service a file ran and stops advertising it. */
  async unloadFile(file: string) {
    const id = this.byFile.get(file);
    if (!id) return;
    this.byFile.delete(file);
    const i = this.instances.get(id);
    if (i) {
      await i.stop();
      this.instances.delete(id);
    }
    for (const t of ["$meta", "$status"])
      this.bus.publish(`${this.root}/${id}/${t}`, null, { retain: true });
    this.onServices?.();
    log.info(`unloaded ${id} (${basename(file)} is gone)`);
  }

  // Hot reload: a changed file restarts only its service; state and timers carry over (MQTT).
  // A deleted file stops its service. A changed helper (a file the services import, in a
  // subdirectory or named _x.ts) cannot be reloaded in place (the module cache keeps it):
  // onHelperChange is called, and the runtime restarts itself.
  watchDir(dir: string, onHelperChange?: (file: string) => void) {
    const due = new Map<string, any>();
    const w = watch(dir, { recursive: true }, (_ev, name) => {
      if (!name) return;
      const file = resolve(join(dir, name.toString()));
      const base = basename(file);
      const action = watchAction(dir, file);
      if (action === "ignore") return;
      clearTimeout(due.get(file));
      due.set(
        file,
        setTimeout(async () => {
          if (action === "helper") {
            log.info(`helper ${relative(resolve(dir), file)} changed`);
            onHelperChange?.(file);
            return;
          }
          if (!existsSync(file))
            return this.unloadFile(file).catch((e) => log.error(`unload ${base}:`, e));
          try {
            const r = await this.loadFile(file);
            log.info(`reloaded ${r.id} (${r.ms.toFixed(0)} ms)`);
          } catch (e: any) {
            log.error(
              `reload ${base} failed, the previous version keeps running:`,
              e?.message || e,
            );
          }
        }, 150),
      );
    });
    w.on("error", (e) => log.error("watching services:", e));
    return w;
  }

  /** Stops every service (state written). */
  async stopAll() {
    clearInterval(this.clockTimer);
    clearTimeout(this.typesDue);
    // all together: a shutdown takes as long as the slowest service, not the sum (systemd and
    // Docker give it ~10 s before SIGKILL)
    await Promise.all([...this.instances.values()].map((i) => i.stop()));
  }
}

/** Why a file did not load, saying where, about the file itself (not the copy loadFile
 * imported). Bun gathers syntax errors in an AggregateError of BuildMessages with a position;
 * Node puts "file:line" on the first line of the stack. Other errors are kept as they are. */
export function importError(e: any, copy: string, file: string): Error {
  const fix = (s: string) => s.split(copy).join(file);
  const show = (f: string) => (f.startsWith(process.cwd() + "/") ? relative(process.cwd(), f) : f);
  const rel = show(file);
  const where = (f: string | undefined, line?: number, col?: number) =>
    `${f ? show(fix(f)) : rel}${line ? `:${line}${col !== undefined ? `:${col}` : ""}` : ""}`;
  let text: string | null = null;
  // Bun: one syntax error is a BuildMessage with a position; several, an AggregateError of them
  const errors = Array.isArray(e?.errors) ? e.errors : e?.position ? [e] : [];
  if (errors.some((x: any) => x?.position)) {
    text =
      errors
        .slice(0, 3)
        .map(
          (x: any) =>
            `${where(x.position?.file, x.position?.line, x.position?.column)}: ${x.message}`,
        )
        .join("\n") + (errors.length > 3 ? `\n(${errors.length - 3} more)` : "");
  } else if (e instanceof SyntaxError || /SyntaxError/.test(e?.name || "")) {
    const m = /^(file:\/\/)?(\/.+?):(\d+)\n/.exec(String(e.stack || ""));
    text = `${m ? where(m[1] ? fileURLToPath("file://" + m[2]) : m[2], +m[3]) : rel}: ${e.name}: ${fix(e.message)}`;
  }
  if (text === null) {
    if (e && typeof e.message === "string") e.message = fix(e.message);
    return e;
  }
  const err = new Error(text, { cause: e });
  err.stack = text; // the loader's stack says nothing useful
  return err;
}

const normRoute = (key: string) => {
  const m = /^\s*(\*|[A-Za-z]+)\s+(\/\S*)\s*$/.exec(key);
  if (!m) throw new Error(`route "${key}": write it as "METHOD /path", e.g. "POST /hooks/diun"`);
  return `${m[1] === "*" ? "*" : m[1].toUpperCase()} ${m[2]}`;
};
