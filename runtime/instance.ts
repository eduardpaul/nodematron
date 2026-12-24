// A running service: its state and store (retained on MQTT), its commands, durable timers and
// schedules, streams, routes, and the queue that runs its handlers one at a time (an actor).
//
// Rules the runtime keeps so services don't have to:
// - One turn at a time, in arrival order. A turn that takes longer than host.turnLimitMs is
//   logged and the queue moves on, so one stuck handler cannot freeze a service forever.
// - State and store are published at the end of each turn, and before anything the turn sends out
//   (an event, a call, an MQTT message), when they changed: whoever reacts sees the state that
//   caused it. Changed means changed: an equal patch publishes nothing, and a store changed in
//   place is saved too.
// - A setup that throws leaves nothing behind: what its streams queued does not run, and what it
//   wrote is not published.
// - Calls carry the chain of services waiting for them (x-chain). A command whose chain already
//   holds this service runs at once, inside the waiting turn (re-entrant), instead of queueing
//   behind it: A → B → A cannot deadlock.
// - Commands that arrive retained are refused and cleared; a repeated delivery of the same
//   request (QoS 1 redelivery, a retry with the same correlation id) gets the first answer
//   again instead of running twice.
// - Durable timers survive restarts; a failing one is retried with backoff (5 s doubling to
//   5 min); timers due beyond setTimeout's 24.8-day limit wait in steps.
import { type Bus, type Cause, causeStore, type Msg, newId } from "./bus.ts";
import { contractProblems } from "./contracts.ts";
import { nextCron, parseCron } from "./cron.ts";
import { CallError, CodedError, errorText } from "./errors.ts";
import type {
  Ctx,
  Host,
  HttpIn,
  HttpOut,
  LinkOptions,
  LoopOptions,
  NotifyOptions,
  RouteSpec,
  Sent,
  ServiceSpec,
} from "./host.ts";
import { type Entry, logger } from "./log.ts";
import { Observable } from "./rx.ts";
import { check, inferSpec, normalise, validate, withDefaults } from "./schema.ts";
import type { UdpSocket, WsConn } from "./transports.ts";

const MAX_DELAY = 2 ** 31 - 1;
const PENDING = Symbol("pending");
const T = (root: string, id: string, rest: string) => `${root}/${id}/${rest}`;
const OUTBOX = "$outbox";
/** A timer that says when it is due: the runtime arms it after every turn (see armDue). */
type DueTimer = { due: (ctx: any) => number | null | undefined | false; run: (ctx: any) => any };
/** A timer's handler: the function itself, or the run of a { due, run }. */
const timerFn = (t: any): ((ctx: any, data?: any, key?: string) => any) | undefined =>
  typeof t === "function" ? t : typeof t?.run === "function" ? t.run : undefined;
/** A spec's description as text (its functions left out): to tell whether a child changed. */
const specText = (spec: ServiceSpec) => JSON.stringify(spec);
const empty = (v: any) =>
  v === null ||
  v === undefined ||
  v === "" ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0);
/** A field of an object by dotted path ("zones.hall.on"). */
export const at = (o: any, path: string) =>
  path.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);

export type Status = "starting" | "online" | "offline" | "error";

export class Instance {
  spec: ServiceSpec;
  id: string;
  host: Host;
  bus: Bus;
  root: string;
  state: any = {};
  store: any = {};
  settings: Readonly<Record<string, any>> = {};
  local: any = {};
  offs: (() => void)[] = [];
  timers = new Map<string, any>();
  intervals: any[] = [];
  children: Instance[] = [];
  queue: Promise<void> = Promise.resolve();
  dirtyState = false;
  dirtyStore = false;
  stateCause: any;
  storeCause: any;
  flushScheduled = false;
  stopped = false;
  started = false;
  /** Its setup threw: nothing it queued runs, nothing it wrote is published. */
  aborted = false;
  /** Why it is idle (a required setting or secret is missing), or null. */
  idle: string | null = null;
  version = "";
  status: Status = "starting";
  /** Cancels this instance's HTTP requests when it stops (a hung request ends with it). */
  private abort = new AbortController();
  /** ctx.onStop cleanups, run (last registered first) when it stops. */
  private disposers: (() => void | Promise<void>)[] = [];
  private ignored = 0;
  /** What was last published (or found retained): a write that changes nothing is not sent. */
  private stateText: string | null = null;
  private storeText: string | null = null;
  private summaryText: string | null = null;
  private sockets = new Set<{ close(): void }>();
  private kept = new Set<string>();
  lastInput: Cause | undefined; // the last message that entered one of this service's streams
  ctx!: Ctx;
  log: ReturnType<typeof logger>;
  health = {
    turns: 0,
    errors: 0,
    slow: 0,
    lastError: null as null | { at: string; where: string; message: string },
  };
  /** What it actually does, as observed while it runs (for the studio). */
  wiring = {
    in: new Set<string>(),
    calls: new Set<string>(),
    emits: new Set<string>(),
    out: new Set<string>(),
  };
  private seen = new Map<string, any>();
  private wiringDue: any;
  private wiringSent = "";
  private healthDue: any;

  constructor(host: Host, spec: ServiceSpec, version = "") {
    this.host = host;
    this.spec = spec;
    this.id = spec.id;
    this.bus = host.bus;
    this.root = host.root;
    this.version = version;
    this.log = logger(this.id, (e) => this.publishLog(e));
  }

  /** Its log lines, also on MQTT (home/<id>/$log, not retained), for any client: the studio, ctl. */
  private publishLog(e: Entry) {
    if (e.level === "debug" || !this.bus.connected) return;
    this.bus.publish(
      T(this.root, this.id, "$log"),
      { at: new Date(e.at).toISOString(), level: e.level, text: e.text.slice(0, 2000) },
      { qos: 0, src: this.id },
    );
  }

  // ------------------------------------------------------------------ turns
  /** Runs fn after everything queued before it, keeping the message's cause. */
  enqueue(fn: () => any, where = "handler", limitMs?: number): Promise<any> {
    const cause = causeStore.getStore();
    const p = this.queue.then(() =>
      this.stopped || this.aborted
        ? undefined
        : causeStore.run(cause as any, () => this.turn(fn, where, limitMs)),
    );
    this.queue = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  /** The turns that run now, each with when it is late. One timer watches them (set for the
   * earliest end) instead of one timer per turn: a house runs thousands of turns a minute, and
   * almost none is ever late. */
  private running = new Set<{ until: number; late: () => void }>();
  private guardTimer: any;
  private guardAt = Number.POSITIVE_INFINITY;
  private guardBy(until: number) {
    if (until >= this.guardAt) return; // the timer that is set fires first, and sets the next
    clearTimeout(this.guardTimer);
    this.guardAt = until;
    this.guardTimer = setTimeout(
      () => {
        this.guardAt = Number.POSITIVE_INFINITY;
        const now = performance.now();
        let next = Number.POSITIVE_INFINITY;
        for (const r of [...this.running]) {
          if (r.until <= now) {
            this.running.delete(r);
            r.late();
          } else next = Math.min(next, r.until);
        }
        if (next < Number.POSITIVE_INFINITY) this.guardBy(next);
      },
      Math.max(0, until - performance.now()),
    );
    this.guardTimer?.unref?.(); // nothing to watch once the process has nothing else to do
  }

  private async turn(fn: () => any, where: string, limitMs?: number) {
    this.health.turns++;
    const limit = Math.max(this.host.turnLimitMs, limitMs ?? 0);
    let late = false;
    const work = Promise.resolve().then(fn);
    const mine = { until: performance.now() + limit, late: () => {} };
    const guard = new Promise<void>((r) => {
      mine.late = () => {
        late = true;
        this.health.slow++;
        this.log.warn(`${where} still running after ${limit / 1000} s: the next messages go ahead`);
        r();
      };
    });
    this.running.add(mine);
    this.guardBy(mine.until);
    try {
      return await Promise.race([work, guard]);
    } catch (e) {
      if (where === "setup") this.aborted = true;
      this.fail(where, e);
      throw e;
    } finally {
      this.running.delete(mine);
      this.armDue();
      this.flush();
      if (late)
        work.then(
          () => {
            this.armDue();
            this.flush();
          },
          (e) => this.fail(where, e),
        );
    }
  }

  fail(where: string, e: any) {
    this.health.errors++;
    this.health.lastError = {
      at: new Date().toISOString(),
      where,
      message: e?.message || String(e),
    };
    this.log.error(`${where}:`, e);
    this.publishHealth();
  }

  /** $health (retained), a second after the last change. */
  publishHealth() {
    clearTimeout(this.healthDue);
    this.healthDue = setTimeout(
      () =>
        this.bus.publish(
          T(this.root, this.id, "$health"),
          { ...this.health, ...this.watchdogHealth() },
          { retain: true, src: this.id },
        ),
      1000,
    );
  }

  // ------------------------------------------------------------------ watchdogs
  // A service declares what "working" means for each of its links (`watchdogs`): a check the
  // runtime runs every everyMs (true = fine; a string, false, a throw or no answer in timeoutMs =
  // what is wrong), and/or a beat the service gives with ctx.beat(name) at least every staleMs
  // (counted from its first beat). After `failures` failed checks in a row, or a beat overdue, the
  // runtime recovers it: restarts the service (everything torn down, started clean), or calls the
  // watchdog's recover(). At most once per minRestartMs, also across those restarts ($store
  // .$watchdogs). Checks run outside the service's turns (they wait on the network), so a check
  // never holds the service. Each trip is a `watchdog` event and is in $health.watchdogs.
  private dogs = new Map<
    string,
    {
      failures: number;
      lastCheck: number | null;
      lastOk: number | null;
      lastBeat: number | null;
      checking: boolean;
      problem: string | null;
    }
  >();

  private armWatchdogs() {
    if (!Object.keys(this.spec.watchdogs || {}).length) return;
    this.store.$watchdogs = { ...(this.store.$watchdogs || {}) };
    for (const [name, w] of Object.entries(this.spec.watchdogs || {})) {
      if (!w.check && !w.staleMs)
        throw new Error(`watchdog ${name}: give it a check, a staleMs (with ctx.beat), or both`);
      this.dogs.set(name, {
        failures: 0,
        lastCheck: null,
        lastOk: null,
        lastBeat: null,
        checking: false,
        problem: null,
      });
      const every =
        w.everyMs ??
        (w.check ? 60000 : Math.min(60000, Math.max(1000, Math.floor(w.staleMs! / 2))));
      this.intervals.push(setInterval(() => this.watch(name), every));
    }
    // after a watchdog's restart the retained $health is the old instance's: say how it is now
    if (this.dogs.size) this.publishHealth();
  }

  beat(name: string) {
    const d = this.dogs.get(name);
    if (!d) throw new Error(`${this.id}: no watchdog ${name} (declare it in watchdogs)`);
    const first = d.lastBeat === null;
    d.lastBeat = Date.now();
    // the first beat since the start or a trip: $health says the link works
    if (first) this.publishHealth();
  }

  private async watch(name: string) {
    const w = this.spec.watchdogs![name]!,
      d = this.dogs.get(name)!;
    if (this.stopped || !this.started) return;
    const now = Date.now();
    if (w.staleMs && d.lastBeat !== null && now - d.lastBeat > w.staleMs) {
      return this.trip(name, `no beat for ${Math.round((now - d.lastBeat) / 1000)} s`);
    }
    if (!w.check || d.checking) return;
    d.checking = true;
    let problem: string | null = null,
      timer: any;
    try {
      const limit = w.timeoutMs ?? 15000;
      const r = await Promise.race([
        Promise.resolve().then(() => w.check!(this.ctx)),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`no answer in ${limit / 1000} s`)), limit);
        }),
      ]);
      if (r !== true) problem = typeof r === "string" && r ? r : "check failed";
    } catch (e: any) {
      problem = e?.message || String(e);
    } finally {
      clearTimeout(timer);
      d.checking = false;
    }
    if (this.stopped) return;
    d.lastCheck = Date.now();
    if (!problem) {
      // a good check after failures, or the first since the start (a restart): told in $health
      const news = d.failures || d.problem || d.lastOk === null;
      d.failures = 0;
      d.problem = null;
      d.lastOk = d.lastCheck;
      if (news) this.publishHealth();
      return;
    }
    const same = d.failures > 0 && d.problem === problem;
    d.failures++;
    d.problem = problem;
    // said once, and again when the reason changes; the count is in $health
    (same ? this.log.debug : this.log.warn).call(
      this.log,
      `watchdog ${name}: ${problem} (${d.failures}/${w.failures ?? 2})`,
    );
    this.publishHealth();
    if (d.failures >= (w.failures ?? 2)) this.trip(name, problem);
  }

  private trip(name: string, reason: string) {
    const w = this.spec.watchdogs![name]!,
      d = this.dogs.get(name)!;
    const rec = this.store.$watchdogs[name] || { restarts: 0, lastRestart: null, lastReason: null };
    const now = Date.now(),
      wait = w.minRestartMs ?? 600000;
    if (rec.lastRestart && now - rec.lastRestart < wait) {
      if (!d.problem?.startsWith("(waiting)"))
        this.log.warn(
          `watchdog ${name}: ${reason}; recovered ${Math.round((now - rec.lastRestart) / 60000)} min ago, not again before ${wait / 60000} min`,
        );
      d.problem = `(waiting) ${reason}`;
      this.publishHealth();
      return;
    }
    d.failures = 0;
    d.lastBeat = null;
    d.problem = reason;
    const action = w.recover ? "recover" : "restart";
    this.store.$watchdogs = {
      ...this.store.$watchdogs,
      [name]: { restarts: rec.restarts + 1, lastRestart: now, lastReason: reason },
    };
    this.dirtyStore = true;
    this.log.warn(
      `watchdog ${name}: ${reason}: ${action === "restart" ? "restarting the service" : "recovering"}`,
    );
    causeStore.run({ id: `watchdog-${newId()}`, src: `${this.id}:watchdog:${name}` }, () => {
      this.flush();
      this.bus.publish(
        T(this.root, this.id, "event/watchdog"),
        { name, reason, action, restarts: rec.restarts + 1 },
        { src: this.id },
      );
      this.publishHealth();
      if (w.recover) this.enqueue(() => w.recover!(this.ctx, reason), `watchdog ${name}`);
      else setTimeout(() => this.host.restart(this.id, `watchdog ${name}: ${reason}`), 0);
    });
  }

  /** For $health: each watchdog as it is now. */
  watchdogHealth() {
    if (!this.dogs.size) return {};
    const iso = (t: number | null) => (t ? new Date(t).toISOString() : null);
    return {
      watchdogs: Object.fromEntries(
        [...this.dogs].map(([name, d]) => {
          const rec = this.store.$watchdogs?.[name] || {};
          return [
            name,
            {
              ok: !d.problem,
              problem: d.problem,
              failures: d.failures,
              lastCheck: iso(d.lastCheck),
              lastOk: iso(d.lastOk),
              lastBeat: iso(d.lastBeat),
              restarts: rec.restarts || 0,
              lastRestart: iso(rec.lastRestart || null),
              lastReason: rec.lastReason || null,
            },
          ];
        }),
      ),
    };
  }

  // ------------------------------------------------------------------ lifecycle
  async start() {
    const owner = this.host.ownerOf(this.id);
    if (owner)
      throw new Error(`${this.id} already runs in runtime "${owner}" (stop it there first)`);
    // 1. hydrate state and store from their retained messages
    let st: any, sto: any;
    const offA = this.bus.subscribe(T(this.root, this.id, "state"), (m) => {
      st = m.payload;
    });
    const offB = this.bus.subscribe(T(this.root, this.id, "$store"), (m) => {
      sto = m.payload;
    });
    await this.bus.sync();
    offA();
    offB();
    this.stateText = st && typeof st === "object" ? JSON.stringify(st) : null;
    this.storeText = sto && typeof sto === "object" ? JSON.stringify(sto) : null;
    this.state = {
      ...structuredClone(this.spec.state || {}),
      ...(st && typeof st === "object" ? st : {}),
    };
    // what holds only while it runs (a link's `connected`): not what a crash left retained
    if (this.spec.volatile) Object.assign(this.state, structuredClone(this.spec.volatile));
    const retainedStore = sto && typeof sto === "object" ? sto : null;
    this.store = {
      ...structuredClone(this.spec.store || {}),
      ...(retainedStore || {}),
    };
    // an older store: migrated once (a new one starts at the current version)
    if (this.spec.storeVersion !== undefined) {
      const from = retainedStore ? (retainedStore.$version ?? 0) : this.spec.storeVersion;
      if (from < this.spec.storeVersion) {
        if (!this.spec.migrate)
          throw new Error(`storeVersion ${this.spec.storeVersion} without migrate()`);
        const { $timers, $settings, $seeded, $watchdogs, $outbox, $children } = this.store;
        const migrated = this.spec.migrate(structuredClone(this.store), from) || {};
        // a migration may move a store value into a setting (tuning that was kept in the store)
        const moved = migrated.$settings && typeof migrated.$settings === "object";
        this.store = {
          ...migrated,
          $timers,
          $settings: moved ? migrated.$settings : $settings,
          $seeded,
          $watchdogs,
          $outbox,
          $children,
        };
        for (const k of Object.keys(this.store))
          if (this.store[k] === undefined) delete this.store[k];
        this.log.info(`store migrated from version ${from} to ${this.spec.storeVersion}`);
      }
      this.store.$version = this.spec.storeVersion;
    }
    this.store.$timers = { ...(this.store.$timers || {}) };
    this.store.$settings = { ...(this.store.$settings || {}) };
    // a new service's store is published when something is written to it, not as it starts
    if (this.storeText === null) this.storeText = JSON.stringify(this.store);
    // settings: what was set in the app ($store.$settings), else a preset, else the house's fact
    // (fromHome), else the default. A preset is applied once ($seeded remembers it): after that
    // the value is the app's, also when someone puts the default back (null)
    const seeded = new Set<string>(this.store.$seeded || []);
    for (const [k, v] of Object.entries(this.host.presets[this.id] || {})) {
      if (!this.spec.settings?.[k] || seeded.has(k)) continue;
      seeded.add(k);
      if (!Object.hasOwn(this.store.$settings, k)) this.store.$settings[k] = v;
      this.store.$seeded = [...seeded];
    }
    this.settings = this.computeSettings();
    this.local = this.spec.local ? this.spec.local() : {};
    this.idle = this.whyIdle();
    // 2. describe itself (what it promises to provide is checked first) and listen for commands
    const meta = this.meta();
    const problems = contractProblems(meta);
    if (problems.length) {
      this.setStatus("error");
      throw new Error(`${this.id}: ${problems.join("; ")}`);
    }
    this.bus.publish(T(this.root, this.id, "$meta"), meta, { retain: true, src: this.id });
    this.flush();
    this.offs.push(this.bus.subscribe(T(this.root, this.id, "cmd/+"), (m) => this.onCommand(m)));
    this.ctx = this.makeCtx();
    if (this.idle) {
      // no setup, timers, schedules, routes or watchdogs: commands (but `settings`) say why
      this.started = true;
      this.setStatus("online");
      this.host.onServices?.();
      this.log.warn(`idle: ${this.idle}`);
      if (this.state.error !== this.idle || this.store.$idle !== this.idle) {
        this.state.error = this.idle;
        this.store.$idle = this.idle;
      }
      this.flush();
      return;
    }
    if (this.store.$idle) {
      // it was idle last time: the reason is gone
      if (this.state.error === this.store.$idle) this.state.error = null;
      delete this.store.$idle;
    }
    try {
      for (const key of this.routeKeys()) this.host.addRoute(key, this);
      this.armSchedules(); // a wrong cron expression fails here, with the reason
      this.checkDueTimers(); // a timer { due } without run fails here
      this.armWatchdogs();
      // online = it takes commands (same connection, so the broker has the subscription first);
      // they queue behind setup
      this.started = true;
      this.setStatus("online");
      this.host.onServices?.();
      // 3. durable timers (overdue ones fire now), then the service's own setup
      for (const [name, t] of Object.entries<any>(this.store.$timers))
        this.schedule(name, t.at, t.data);
      await this.enqueue(() => this.spec.setup?.(this.ctx), "setup");
      if (this.aborted) throw this.health.lastError?.message || "setup failed";
    } catch (e) {
      this.aborted = true;
      await this.stop({ status: "error" });
      throw e;
    }
  }

  /** Why it cannot work (a required setting or secret is missing), or null. */
  private whyIdle(): string | null {
    const r = this.spec.requires;
    if (!r) return null;
    const settings = (r.settings || []).filter((k) => empty(this.settings[k]));
    const secrets = (r.secrets || []).filter((k) => empty(this.host.io.secret(k)));
    if (!settings.length && !secrets.length) return null;
    return [
      settings.length
        ? `missing setting${settings.length > 1 ? "s" : ""} ${settings.join(", ")}`
        : "",
      secrets.length ? `missing secret${secrets.length > 1 ? "s" : ""} ${secrets.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("; ");
  }

  setStatus(s: Status) {
    this.status = s;
    this.host.holdWill(this.id);
    this.bus.publish(T(this.root, this.id, "$status"), s, { retain: true, src: this.id });
  }

  /** Defaults, then the house's facts (fromHome), then what was set; frozen (only the settings
   * command, or a change of the house's facts, changes them). */
  computeSettings() {
    const out: Record<string, any> = {};
    for (const [k, spec] of Object.entries(this.spec.settings || {})) {
      let v = Object.hasOwn(this.store.$settings || {}, k) ? this.store.$settings[k] : undefined;
      if (v === undefined && spec.fromHome) {
        const h = at(this.host.home, spec.fromHome);
        if (h !== undefined && h !== null) v = h;
      }
      if (v === undefined) v = spec.default;
      out[k] = v === undefined ? null : normalise(spec, structuredClone(v));
    }
    return Object.freeze(out);
  }

  /** The settings command's arguments: every setting, optional; null puts back its default. */
  settingsArgs() {
    return Object.fromEntries(
      Object.entries(this.spec.settings || {}).map(
        ([k, { default: _d, required: _r, live: _l, fromHome: _h, ...spec }]) => [
          k,
          { ...spec, nullable: true },
        ],
      ),
    );
  }

  /** The `settings` command the runtime adds: sets some, answers all. */
  async setSettings(args: Record<string, any>) {
    const set = { ...(this.store.$settings || {}) };
    for (const [k, v] of Object.entries(args)) {
      if (v === null) delete set[k];
      else set[k] = normalise(this.spec.settings?.[k], v);
    }
    const before = this.settings,
      beforeStore = this.store.$settings;
    this.store.$settings = set;
    const next = this.computeSettings();
    const bad = this.spec.validateSettings?.(next);
    if (typeof bad === "string" && bad) {
      this.store.$settings = beforeStore;
      throw new CodedError("invalid", bad);
    }
    this.dirtyStore = true;
    await this.settingsChanged(before, next);
    return { ...this.settings };
  }

  /** The house's facts changed: settings that follow them may have. */
  async homeChanged() {
    if (this.stopped || !this.started) return;
    if (!Object.values(this.spec.settings || {}).some((s) => s.fromHome)) return;
    await this.settingsChanged(this.settings, this.computeSettings());
  }

  private async settingsChanged(before: Record<string, any>, next: Readonly<Record<string, any>>) {
    this.settings = next;
    const changed = Object.keys(next).filter(
      (k) => JSON.stringify(next[k]) !== JSON.stringify(before[k]),
    );
    if (!changed.length) return;
    this.log.info(`settings changed: ${changed.join(", ")}`);
    const live = changed.every((k) => this.spec.settings?.[k]?.live);
    const wasIdle = this.idle;
    if (wasIdle || this.whyIdle()) {
      // what it needs came (or went): start it again
      setTimeout(() => this.host.restart(this.id), 0);
      return;
    }
    if (this.spec.onSettings) await this.spec.onSettings(this.ctx, changed);
    else if (!live) setTimeout(() => this.host.restart(this.id), 0); // after this turn and its answer
  }

  meta() {
    const s = this.spec;
    const changesEvent = s.changes?.length
      ? {
          changed: {
            doc: `One of ${s.changes.join(", ")} changed`,
            payload: {
              field: { type: "string" },
              value: { type: "any" },
              before: { type: "any" },
            },
          },
        }
      : {};
    const stateSchema: Record<string, any> = {
      ...Object.fromEntries(Object.entries(s.state || {}).map(([k, v]) => [k, inferSpec(v)])),
      ...(s.types || {}),
    };
    if (s.requires && !stateSchema.error)
      stateSchema.error = {
        type: "string",
        nullable: true,
        required: false,
        doc: "why it does not work",
      };
    return {
      id: s.id,
      kind: s.kind || "service",
      title: s.title || s.id,
      doc: s.doc || "",
      provides: s.provides || [],
      commands: Object.fromEntries(
        Object.entries(this.commands()).map(([k, c]) => [
          k,
          {
            doc: c.doc,
            args: c.args || {},
            ...(c.returns ? { returns: c.returns } : {}),
            ...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}),
            ...(c.access ? { access: c.access } : {}),
            ...(c.kind ? { kind: c.kind } : {}),
            ...(c.confirm ? { confirm: c.confirm } : {}),
            ...(c.hint ? { hint: c.hint } : {}),
            ...(c.route ? { route: c.route } : {}),
          },
        ]),
      ),
      ...(this.hasSettingsCommand() ? { settings: s.settings } : {}),
      ...(s.requires
        ? {
            requires: s.requires,
            ...(s.requires.secrets?.length ? { secrets: s.requires.secrets } : {}),
          }
        : {}),
      events: {
        ...Object.fromEntries(
          Object.entries(s.events || {}).map(([k, e]) => [
            k,
            typeof e === "string" ? { doc: e } : e,
          ]),
        ),
        ...changesEvent,
        ...(s.watchdogs
          ? {
              watchdog: {
                doc: "A watchdog found a link not working and recovered it (restart: the service was restarted)",
                payload: {
                  name: { type: "string" },
                  reason: { type: "string" },
                  action: { type: "enum", values: ["restart", "recover"] },
                  restarts: { type: "number" },
                },
              },
            }
          : {}),
      },
      ...(s.watchdogs
        ? {
            watchdogs: Object.fromEntries(
              Object.entries(s.watchdogs).map(([k, w]) => [
                k,
                {
                  doc: w.doc,
                  check: !!w.check,
                  everyMs: w.everyMs ?? 60000,
                  failures: w.failures ?? 2,
                  ...(w.staleMs ? { staleMs: w.staleMs } : {}),
                  minRestartMs: w.minRestartMs ?? 600000,
                },
              ]),
            ),
          }
        : {}),
      // the state's schema: inferred from the defaults, corrected by `types`
      state: stateSchema,
      ...(s.openState ? { openState: true } : {}),
      ...(s.volatile ? { volatile: Object.keys(s.volatile) } : {}),
      ...(s.changes?.length ? { changes: s.changes } : {}),
      ...(s.summary ? { summary: true } : {}),
      ...(s.schedules
        ? {
            schedules: Object.fromEntries(
              Object.entries(s.schedules).map(([k, v]) => [
                k,
                { cron: v.cron, ...(v.doc ? { doc: v.doc } : {}) },
              ]),
            ),
          }
        : {}),
      ...(s.routes ? { routes: Object.keys(s.routes) } : {}),
      runtime: this.host.runtimeId,
      version: this.version,
    };
  }

  /** A clean stop: pending work finishes (up to the turn limit), state is written. */
  private stopping: Promise<void> | null = null;
  /** Stops it (once: a second call, e.g. its parent and stopAll together, waits for the first). */
  stop(opts: { status?: Status } = {}): Promise<void> {
    if (this.stopped && !this.stopping) return Promise.resolve();
    return (this.stopping ??= this.doStop(opts));
  }

  private async doStop(opts: { status?: Status }) {
    let t: any;
    await Promise.race([
      this.queue,
      new Promise((r) => {
        t = setTimeout(r, this.host.turnLimitMs);
      }),
    ]);
    clearTimeout(t);
    this.flush();
    // From here its ctx writes nothing: an answer that arrives late (a hung request, a dead link)
    // in this instance cannot overwrite the state, store or timers of the one that follows.
    this.stopped = true;
    for (const key of this.routeKeys()) this.host.removeRoute(key, this);
    for (const off of this.offs.slice()) off();
    this.offs = [];
    for (const t of this.timers.values()) clearTimeout(t);
    for (const i of this.intervals) clearInterval(i);
    clearTimeout(this.wiringDue);
    clearTimeout(this.healthDue);
    clearTimeout(this.guardTimer);
    this.guardAt = Number.POSITIVE_INFINITY;
    this.abort.abort(new Error(`${this.id} stopped`));
    for (const c of this.children) {
      await c.stop(opts);
      this.host.instances.delete(c.id);
    }
    await this.dispose();
    for (const s of [...this.sockets]) {
      try {
        s.close();
      } catch {}
    }
    this.sockets.clear();
    if (this.spec.volatile && !this.aborted)
      Object.assign(this.state, structuredClone(this.spec.volatile));
    this.flush(true);
    if (opts.status) this.setStatus(opts.status);
    else this.status = "offline";
  }

  /** ctx.onStop cleanups (last first), then the spec's stop(), within Host.stopDeadlineMs: a cleanup
   * that hangs (closing a dead link) must not keep the service from starting again. */
  private async dispose() {
    const jobs: [string, () => any][] = [
      ...this.disposers
        .splice(0)
        .reverse()
        .map((fn, i) => [`onStop #${i + 1}`, fn] as [string, () => any]),
    ];
    if (this.spec.stop && this.started && !this.idle)
      jobs.push(["stop()", () => this.spec.stop!(this.ctx)]);
    if (!jobs.length) return;
    // one after the other, the last registered first (what depends on something closes before it)
    const pending = new Set(jobs.map(([name]) => name));
    const all = (async () => {
      for (const [name, fn] of jobs) {
        try {
          await fn();
        } catch (e) {
          this.log.error(`${name}:`, e);
        }
        pending.delete(name);
      }
    })();
    let t: any;
    const limit = this.host.stopDeadlineMs;
    const timedOut = await Promise.race([
      all.then(() => false),
      new Promise<boolean>((r) => {
        t = setTimeout(() => r(true), limit);
      }),
    ]);
    clearTimeout(t);
    if (timedOut)
      this.log.warn(
        `stopping: ${[...pending].join(", ")} still running after ${limit / 1000} s: going on without ${pending.size > 1 ? "them" : "it"}`,
      );
  }

  /** Stops a child it provided and stops advertising it ($meta, $status cleared, its will ended);
   * its state and $store stay. Also for a child of an earlier run that is not running now. */
  async dropChild(id: string, o: { keepAdvertised?: boolean } = {}) {
    const i = this.children.findIndex((c) => c.id === id);
    if (i >= 0) {
      const child = this.children.splice(i, 1)[0]!;
      await child.stop();
      if (this.host.instances.get(id) === child) this.host.instances.delete(id);
      if (o.keepAdvertised) return; // started again at once
    } else if (this.host.instances.get(id)) return; // someone else's service now: not ours to clear
    this.host.endWill(id);
    for (const t of ["$meta", "$status"])
      this.bus.publish(T(this.root, id, t), null, { retain: true, src: this.id });
    this.host.onServices?.();
    this.log.info(`no longer provides ${id}`);
  }

  /** The process died (tests): nothing is written, nothing more runs. */
  kill() {
    this.stopped = true;
    this.abort.abort(new Error(`${this.id} died`));
    this.disposers = [];
    for (const off of this.offs.slice()) off();
    for (const t of this.timers.values()) clearTimeout(t);
    for (const i of this.intervals) clearInterval(i);
    clearTimeout(this.wiringDue);
    clearTimeout(this.healthDue);
    clearTimeout(this.guardTimer);
    for (const s of [...this.sockets]) {
      try {
        s.close();
      } catch {}
    }
    for (const c of this.children) c.kill();
  }

  // ------------------------------------------------------------------ commands
  private hasSettingsCommand() {
    return (
      !!this.spec.settings &&
      Object.keys(this.spec.settings).length > 0 &&
      !this.spec.commands?.settings
    );
  }
  /** Its commands, with the runtime's `settings` when it declares settings. */
  commands(): Record<string, any> {
    const out: Record<string, any> = { ...(this.spec.commands || {}) };
    if (this.hasSettingsCommand())
      out.settings = {
        doc: "Settings: give the ones to change (null: back to the default); answers them all. A change restarts the service, unless the setting is live.",
        args: this.settingsArgs(),
        access: "owner",
        kind: "config",
        run: (_ctx: any, a: any) => this.setSettings(a),
      };
    return out;
  }

  onCommand(m: Msg) {
    const name = m.topic.slice(m.topic.lastIndexOf("/") + 1);
    if (m.retain) {
      if (m.text === "") return; // the clearing below, coming back
      this.log.warn(
        `ignored a retained command on ${m.topic}, and cleared it: commands must not be retained`,
      );
      this.bus.publish(m.topic, null, { retain: true });
      return;
    }
    const corr: string | undefined = m.packet.properties?.correlationData?.toString();
    if (corr) {
      const prev = this.seen.get(corr);
      if (prev !== undefined) {
        if (prev !== PENDING) this.bus.reply(m, prev, this.id);
        return;
      }
      this.seen.set(corr, PENDING);
      if (this.seen.size > 500) this.seen.delete(this.seen.keys().next().value!);
    }
    const chain = causeStore.getStore()?.chain || [];
    if (chain.includes(this.id) || this.commands()[name]?.concurrent) {
      // re-entrant (this service waits, further up the chain, for the answer of a call that led
      // here) or concurrent (declared so): now, not behind the queue
      this.health.turns++;
      this.command(m, name, corr).finally(() => {
        this.armDue(); // no turn ends here: what it changed moves the timers that follow from it
        this.flush();
      });
      return;
    }
    this.enqueue(
      () => this.command(m, name, corr),
      `command ${name}`,
      this.commands()[name]?.timeoutMs,
    );
  }

  /** Runs one command with its arguments: { ok, value } or { ok: false, error, code }. */
  async runCommand(
    name: string,
    payload: any,
    meta: { by?: string; via?: string; from?: string },
  ): Promise<
    { ok: true; value: any } | { ok: false; error: string; code: string; status?: number }
  > {
    const c = this.commands()[name];
    if (!c) return { ok: false, error: `${this.id} has no command ${name}`, code: "unknown" };
    if (this.idle && name !== "settings")
      return { ok: false, error: `${this.id} is idle: ${this.idle}`, code: "idle" };
    const err = validate(c.args, payload);
    if (err) return { ok: false, error: err, code: "invalid" };
    try {
      const value = await c.run(this.ctx, withDefaults(c.args, payload), meta);
      this.flush();
      return { ok: true, value: value === undefined ? null : value };
    } catch (e: any) {
      this.flush();
      this.log.warn(`command ${name} failed: ${e?.message || e}`);
      return {
        ok: false,
        error: e?.message || String(e),
        code: typeof e?.code === "string" ? e.code : "failed",
        ...(typeof e?.status === "number" ? { status: e.status } : {}),
      };
    }
  }

  async command(m: Msg, name: string, corr?: string) {
    const body = await this.runCommand(name, m.payload || {}, {
      ...(m.props["x-by"] ? { by: m.props["x-by"] } : {}),
      ...(m.props["x-via"] ? { via: m.props["x-via"] } : {}),
      ...(m.props["x-src"] ? { from: m.props["x-src"] } : {}),
    });
    if (corr) this.seen.set(corr, body);
    this.bus.reply(m, body, this.id);
  }

  // ------------------------------------------------------------------ HTTP
  /** Route keys it serves: its routes, and its commands offered as routes. */
  routeKeys(): string[] {
    const cmds = Object.values<any>(this.commands())
      .map((c) => c.route)
      .filter(Boolean);
    return [...Object.keys(this.spec.routes || {}), ...cmds];
  }
  /** The largest body a route reads (bytes). */
  maxBytes(key: string): number {
    const r = this.spec.routes?.[key];
    if (r && typeof r === "object") return r.maxBytes ?? 1024 * 1024;
    return 10 * 1024 * 1024;
  }

  async http(key: string, req: HttpIn): Promise<HttpOut> {
    const cause = { id: `http-${newId()}`, src: `http:${req.method} ${req.path}` };
    const r = this.spec.routes?.[key];
    if (r) {
      const spec: RouteSpec | null = typeof r === "function" ? null : r;
      if (spec) {
        const e =
          (spec.query ? validate(spec.query, req.query) : null) ??
          (spec.body
            ? req.body && typeof req.body === "object"
              ? validate(spec.body, req.body)
              : "the body must be a JSON object"
            : null);
        if (e) return { status: 400, body: { error: e } };
      }
      const fn = spec ? spec.run : (r as any);
      return causeStore.run(cause, () => this.enqueue(() => fn(this.ctx, req), `route ${key}`));
    }
    // a command offered as a route
    const name = Object.entries<any>(this.commands()).find(([, c]) => c.route === key)?.[0];
    if (!name) return { status: 404, body: { error: `no route ${key}` } };
    const args =
      req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : req.query;
    const out = await causeStore.run(cause, () =>
      this.enqueue(
        () => this.runCommand(name, args, { via: "http", from: `http:${req.path}` }),
        `route ${key}`,
      ),
    );
    if (out?.ok) return { status: 200, body: out.value };
    const status =
      out?.status ??
      (out?.code === "invalid" || out?.code === "unknown" ? 400 : out?.code === "idle" ? 503 : 500);
    return { status, body: { error: out?.error ?? "failed", code: out?.code } };
  }

  // ------------------------------------------------------------------ timers and schedules
  schedule(name: string, at: number, data: any) {
    clearTimeout(this.timers.get(name));
    const delay = Math.min(Math.max(0, at - Date.now()), MAX_DELAY);
    this.timers.set(
      name,
      setTimeout(() => {
        if (this.stopped) return;
        // a timer beyond setTimeout's limit, or the wall clock moved back: not yet
        if (Date.now() < at - 2) return this.schedule(name, at, data);
        // the timer acts on behalf of what armed it (kept in $store, so also after a restart):
        // `why` follows a light switched off by a timer back to the press that armed it
        const armed = this.store.$timers[name]?.cause;
        causeStore.run({ id: armed || `timer-${newId()}`, src: `${this.id}:timer:${name}` }, () =>
          this.enqueue(async () => {
            const t = this.store.$timers[name];
            if (t?.at !== at) return; // cancelled or moved
            const fn = this.timerHandler(name);
            if (!fn) {
              this.log.warn(`timer ${name} has no handler any more: dropped`);
              delete this.store.$timers[name];
              this.dirtyStore = true;
              return;
            }
            try {
              await fn(this.ctx, data);
            } catch (e: any) {
              // at least once: a timer whose handler fails is tried again, with backoff
              const tries = (t.tries || 0) + 1,
                wait = Math.min(5000 * 2 ** (tries - 1), 300000);
              this.fail(`timer ${name} (again in ${wait / 1000} s)`, e);
              const again = Date.now() + wait;
              this.store.$timers[name] = { ...t, at: again, tries };
              this.dirtyStore = true;
              this.schedule(name, again, data);
              return;
            }
            if (this.store.$timers[name]?.at === at) {
              delete this.store.$timers[name];
              this.dirtyStore = true;
              if (name.startsWith("@")) this.armSchedule(name.slice(1));
            }
          }, `timer ${name}`),
        );
      }, delay),
    );
  }

  private timerHandler(name: string): ((ctx: any, data: any) => any) | undefined {
    if (name.startsWith("@")) {
      const s = this.spec.schedules?.[name.slice(1)];
      return s && ((ctx: any) => s.run(ctx));
    }
    if (name === OUTBOX) return () => this.drainOutbox();
    const slash = name.indexOf("/");
    if (slash > 0) {
      const fn = this.spec.timers?.[name.slice(0, slash)];
      const key = name.slice(slash + 1);
      return fn && ((ctx: any, data: any) => timerFn(fn)?.(ctx, data, key));
    }
    const fn = timerFn(this.spec.timers?.[name]);
    const due = this.dueTimers().get(name);
    if (fn && due)
      return async (ctx: any, data: any) => {
        // the time it fires for: what due() said, or the time of a timer armed by hand before
        // it had a due() (an older version's, still in the store)
        const firedFor = data?.due ?? this.store.$timers[name]?.at;
        await fn(ctx);
        this.dueFired.set(name, firedFor);
      };
    return fn;
  }

  // ------------------------------------------------------------------ timers that say when
  // A timer declared as { due(ctx), run(ctx) } is armed by the runtime: after every turn it asks
  // due() and arms, moves or cancels the timer to match (null: none). One that fired is not armed
  // again for the time it fired for (run should change what due() answers); a run that failed
  // waits for its retry. A restart may fire it once more for a time it already ran (at least once).
  private dueFired = new Map<string, number>();
  private dueSpecs?: Map<string, DueTimer>;
  private dueTimers(): Map<string, DueTimer> {
    if (!this.dueSpecs) {
      this.dueSpecs = new Map();
      for (const [name, t] of Object.entries<any>(this.spec.timers || {}))
        if (t && typeof t === "object" && typeof t.due === "function") this.dueSpecs.set(name, t);
    }
    return this.dueSpecs;
  }
  private checkDueTimers() {
    for (const [name, t] of Object.entries<any>(this.spec.timers || {})) {
      if (typeof t === "function") continue;
      if (!t || typeof t !== "object" || typeof t.run !== "function")
        throw new Error(`timer ${name}: give it a function, or { due, run }`);
      if (typeof t.due !== "function")
        throw new Error(`timer ${name}: { run } without due: use a function`);
    }
  }
  private armDue() {
    const specs = this.dueTimers();
    // an idle service has no timers: only its refusals and the settings command run in it
    if (!specs.size || this.stopped || this.aborted || !this.started || this.idle) return;
    for (const [name, spec] of specs) {
      let at: any;
      try {
        at = spec.due(this.ctx);
      } catch (e) {
        this.fail(`timer ${name}: due`, e);
        continue;
      }
      const t = this.store.$timers[name];
      if (t?.tries) continue; // a run that failed: its retry stands
      const none = typeof at !== "number" || !Number.isFinite(at) || at === this.dueFired.get(name);
      if (none) {
        if (t) this.cancelTimer(name);
      } else if (t?.at !== at) this.setTimer(name, at, { due: at });
    }
  }

  private armSchedule(name: string) {
    const s = this.spec.schedules![name]!;
    const at = nextCron(s.cron, Date.now());
    this.store.$timers["@" + name] = { at, data: { cron: s.cron } };
    this.dirtyStore = true;
    if (this.started) this.schedule("@" + name, at, { cron: s.cron });
  }

  // At start: keep a schedule's pending run (an overdue one runs once now, unless catchUp is
  // false), arm new or changed ones, drop the ones that are gone.
  private armSchedules() {
    const specs = this.spec.schedules || {};
    for (const key of Object.keys(this.store.$timers)) {
      if (key.startsWith("@") && !specs[key.slice(1)]) {
        delete this.store.$timers[key];
        this.dirtyStore = true;
      }
    }
    for (const [name, s] of Object.entries(specs)) {
      parseCron(s.cron); // a wrong expression fails the start, with the reason
      const t = this.store.$timers["@" + name];
      const keep =
        t && t.data?.cron === s.cron && !(s.catchUp === false && t.at < Date.now() - 60000);
      if (!keep) {
        const at = nextCron(s.cron, Date.now());
        this.store.$timers["@" + name] = { at, data: { cron: s.cron } };
        this.dirtyStore = true;
      }
    }
  }

  /** The wall clock jumped: plan every timer again from its due time. */
  rearm() {
    for (const [name, t] of Object.entries<any>(this.store.$timers || {}))
      this.schedule(name, t.at, t.data);
  }

  /** Arms (or moves) a durable timer from inside the runtime. */
  private setTimer(name: string, at: number, data: any = null) {
    const cause = causeStore.getStore()?.id;
    this.store.$timers[name] = { at, data, ...(cause ? { cause } : {}) };
    this.dirtyStore = true;
    this.scheduleFlush();
    this.schedule(name, at, data);
  }
  private cancelTimer(name: string) {
    clearTimeout(this.timers.get(name));
    if (this.store.$timers[name]) {
      delete this.store.$timers[name];
      this.dirtyStore = true;
      this.scheduleFlush();
    }
  }

  // ------------------------------------------------------------------ notices
  /** Whether a service has a command its contract leaves optional (edit, delete, answer): one
   * that is known to lack it is not asked. A service not known yet is asked, and says so. */
  private takes(service: string, command: string): boolean {
    const meta = this.host.registry.get(service);
    return !meta || !!meta.commands?.[command];
  }

  /** Sends to the notifiers (ctx.notify). */
  private async notify(text: string, opts: NotifyOptions = {}): Promise<Sent> {
    const { to, via, durable, per, ...extra } = opts;
    const targets: string[] = via ?? this.ctx.services("notifier").map((m: any) => m.id as string);
    // what every notifier takes, then what only this one does (`per`)
    const args = (id: string) => ({
      text,
      ...extra,
      ...(to !== undefined ? { chat: to } : {}),
      ...(per?.[id] || {}),
    });
    const results = await Promise.all(
      targets.map(async (id) => {
        try {
          return { id, ok: true as const, value: await this.ctx.call(id as any, "send", args(id)) };
        } catch (e) {
          return { id, ok: false as const, error: errorText(e) };
        }
      }),
    );
    const sent: Sent["sent"] = [],
      failed: Sent["failed"] = [];
    for (const r of results) {
      if (r.ok)
        sent.push({
          service: r.id,
          chat: r.value?.chat ?? per?.[r.id]?.chat ?? (to === undefined ? null : to),
          message_id: r.value?.message_id ?? null,
        });
      else failed.push({ service: r.id, error: r.error });
    }
    if (!targets.length) failed.push({ service: "notifier", error: "no notifier service" });
    if (failed.length && durable) {
      this.queueNotice(text, {
        ...opts,
        via: failed.map((f) => f.service).filter((s) => s !== "notifier").length
          ? failed.map((f) => f.service).filter((s) => s !== "notifier")
          : via,
      });
      if (!sent.length) return { sent, failed, queued: true };
    } else if (failed.length && !sent.length)
      throw new Error(`notify: ${failed.map((f) => `${f.service}: ${f.error}`).join("; ")}`);
    else if (failed.length)
      this.log.warn(`notify: ${failed.map((f) => `${f.service}: ${f.error}`).join("; ")}`);
    const first = results.find((r) => r.ok) as any;
    const v = first?.value && typeof first.value === "object" ? first.value : {};
    return { ...v, sent, failed };
  }

  /** A notice that failed, kept to be tried again ($store.$outbox), across restarts. */
  private queueNotice(text: string, opts: NotifyOptions) {
    const box = { ...(this.store.$outbox || {}) };
    const key = opts.durable?.key || `n-${newId()}`;
    const now = Date.now();
    box[key] = {
      text,
      opts: { ...opts, durable: undefined },
      tries: 1,
      next: now + 5000,
      deadline: now + (opts.durable?.deadlineMs ?? 24 * 3600 * 1000),
    };
    this.store.$outbox = box;
    this.dirtyStore = true;
    this.armOutbox();
  }
  private armOutbox() {
    const box = this.store.$outbox || {};
    const next = Math.min(...Object.values<any>(box).map((n) => n.next));
    if (Number.isFinite(next)) {
      if (this.store.$timers[OUTBOX]?.at !== next) this.setTimer(OUTBOX, next);
    } else this.cancelTimer(OUTBOX);
  }
  private async drainOutbox() {
    const box = { ...(this.store.$outbox || {}) };
    const now = Date.now();
    for (const [key, n] of Object.entries<any>(box)) {
      if (n.next > now) continue;
      if (now > n.deadline) {
        this.log.warn(`notify: gave up after ${n.tries} tries: ${String(n.text).slice(0, 80)}`);
        delete box[key];
        continue;
      }
      try {
        const r = await this.notify(n.text, n.opts);
        if (r.failed.length && r.sent.length)
          box[key] = { ...n, opts: { ...n.opts, via: r.failed.map((f) => f.service) } };
        else {
          delete box[key];
          continue;
        }
      } catch {}
      const tries = n.tries + 1;
      box[key] = { ...box[key], tries, next: now + Math.min(5000 * 2 ** (tries - 1), 300000) };
    }
    this.store.$outbox = box;
    if (!Object.keys(box).length) delete this.store.$outbox;
    this.dirtyStore = true;
    this.armOutbox();
  }

  // ------------------------------------------------------------------ publishing
  /** Publishes state and store if they changed since they were last published (also when they
   * were changed in place). `final`: the last flush of a stopped instance. */
  flush(final = false) {
    if (this.aborted || (this.stopped && !final)) {
      this.dirtyState = this.dirtyStore = false;
      return;
    }
    const st = JSON.stringify(this.state);
    if (st !== this.stateText || (this.dirtyState && this.spec.alwaysPublish)) {
      const before = this.stateText;
      this.stateText = st;
      causeStore.run(this.stateCause || causeStore.getStore(), () => {
        this.bus.publish(T(this.root, this.id, "state"), st, { retain: true, src: this.id });
        if (before !== st) this.announceChanges(before);
      });
      this.publishSummary();
    }
    this.dirtyState = false;
    this.stateCause = undefined;
    const sto = JSON.stringify(this.store);
    if (sto !== this.storeText) {
      this.storeText = sto;
      causeStore.run(this.storeCause || causeStore.getStore(), () =>
        this.bus.publish(T(this.root, this.id, "$store"), sto, { retain: true, src: this.id }),
      );
    }
    this.dirtyStore = false;
    this.storeCause = undefined;
  }

  /** `changes`: a changed field is a `changed` event (not for a field that had no value yet). */
  private announceChanges(beforeText: string | null) {
    const fields = this.spec.changes;
    if (!fields?.length || !beforeText) return;
    let before: any;
    try {
      before = JSON.parse(beforeText);
    } catch {
      return;
    }
    for (const f of fields) {
      const was = at(before, f),
        now = at(this.state, f);
      if (was === undefined || was === null) continue;
      if (JSON.stringify(was) === JSON.stringify(now)) continue;
      this.bus.publish(
        T(this.root, this.id, "event/changed"),
        { field: f, value: now ?? null, before: was },
        { src: this.id },
      );
    }
  }

  private publishSummary() {
    if (!this.spec.summary) return;
    let text: string;
    try {
      text = String(this.spec.summary(this.state) ?? "");
    } catch (e) {
      this.log.warn(`summary: ${errorText(e)}`);
      return;
    }
    if (text === this.summaryText) return;
    this.summaryText = text;
    this.bus.publish(T(this.root, this.id, "$summary"), text, { retain: true, src: this.id });
  }

  scheduleFlush() {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setTimeout(() => {
      this.flushScheduled = false;
      this.flush();
    }, 0);
  }

  private observe(kind: keyof Instance["wiring"], what: string) {
    const set = this.wiring[kind];
    if (set.has(what)) return;
    set.add(what);
    clearTimeout(this.wiringDue);
    this.wiringDue = setTimeout(() => {
      const w = Object.fromEntries(Object.entries(this.wiring).map(([k, v]) => [k, [...v].sort()]));
      const text = JSON.stringify(w);
      if (text === this.wiringSent || this.stopped) return;
      this.wiringSent = text;
      this.bus.publish(T(this.root, this.id, "$wiring"), w, { retain: true, src: this.id });
    }, 1000);
  }

  // ------------------------------------------------------------------ loops and links
  private loop(name: string, o: LoopOptions): import("./host.ts").LoopHandle {
    let timer: any,
      failures = 0,
      error: string | null = null,
      running = false,
      ended = false,
      asked = false,
      notBefore = 0,
      last: any;
    const every = () =>
      Math.max(0, typeof o.every === "function" ? o.every(last) : (o.every as number));
    const backoff = () => {
      if (o.backoff === false) return every();
      const base = o.backoff?.min ?? Math.max(1000, typeof o.every === "number" ? o.every : 1000);
      return Math.min(o.backoff?.max ?? 300000, base * 2 ** Math.max(0, failures - 1));
    };
    const plan = (ms: number) => {
      clearTimeout(timer);
      if (!ended && !this.stopped) timer = setTimeout(round, ms);
    };
    const round = async () => {
      if (ended || this.stopped || this.aborted) return;
      running = true;
      try {
        let v: any;
        if (o.work) v = await o.work(this.abort.signal);
        if (ended || this.stopped) return;
        if (o.run) {
          const out = await this.enqueue(async () => {
            try {
              await o.run!(v);
              return null;
            } catch (e) {
              return { failed: e };
            }
          }, `loop ${name}`);
          if (out?.failed) throw out.failed;
        }
        last = v;
        if (error) this.log.info(`loop ${name}: works again`);
        failures = 0;
        error = null;
        if (o.beat) this.beat(o.beat);
      } catch (e: any) {
        if (ended || this.stopped) return;
        failures++;
        const text = errorText(e);
        if (text !== error) this.log.warn(`loop ${name}: ${text}`);
        else this.log.debug(`loop ${name}: ${text} (${failures} in a row)`);
        error = text;
        // the other side says how long to wait (a Retry-After, a 409): at least that
        notBefore = typeof e?.retryAfterMs === "number" ? Date.now() + e.retryAfterMs : 0;
        if (o.beat && o.beatAlways) this.beat(o.beat);
        if (o.failed) {
          const n = failures;
          await this.enqueue(async () => {
            try {
              await o.failed!(text, n);
            } catch (e2) {
              this.log.error(`loop ${name} failed():`, e2);
            }
          }, `loop ${name} failed`);
        }
      } finally {
        running = false;
        if (!ended && !this.stopped) {
          const wait = failures ? Math.max(backoff(), notBefore - Date.now()) : every();
          plan(asked ? Math.max(0, notBefore - Date.now()) : wait);
          asked = false;
        }
      }
    };
    this.offs.push(() => {
      ended = true;
      clearTimeout(timer);
    });
    // armed at the start: a first round that hangs is overdue too
    if (o.beat) this.beat(o.beat);
    plan(o.now === false ? every() : 0);
    return {
      now() {
        if (running) asked = true;
        else plan(0);
      },
      in(ms: number) {
        if (!running) plan(Math.max(0, ms));
      },
      stop() {
        ended = true;
        clearTimeout(timer);
      },
      get failures() {
        return failures;
      },
      get error() {
        return error;
      },
    };
  }

  private link<C>(name: string, o: LinkOptions<C>): import("./host.ts").Link<C> {
    const self = this;
    // the state fields it writes: a name, or none (false); `state: false` writes neither
    const field = (k: "connected" | "error") => {
      if (o.state === false) return null;
      const v = typeof o.state === "object" ? o.state[k] : undefined;
      return v === false ? null : v || k;
    };
    const fields = { connected: field("connected"), error: field("error") };
    let conn: C | null = null,
      error: string | null = null,
      failures = 0,
      timer: any,
      checkTimer: any,
      ended = false,
      epoch = 0,
      connecting = false,
      asked = false;
    const show = (connected: boolean, err: string | null) => {
      if (self.stopped) return;
      const patch: any = {};
      if (fields.connected && self.state[fields.connected] !== connected)
        patch[fields.connected] = connected;
      if (fields.error && (self.state[fields.error] ?? null) !== err) patch[fields.error] = err;
      if (Object.keys(patch).length) self.ctx.setState(patch);
    };
    const expected = (text: string) =>
      typeof o.quiet === "function" ? !!o.quiet(text) : !!o.quiet;
    const say = (text: string) => {
      if (text !== error) {
        if (expected(text)) self.log.debug(`${name}: ${text}`);
        else self.log.warn(`${name}: ${text}`);
      }
      error = text;
    };
    const close = async (c: C) => {
      try {
        await o.close?.(c);
      } catch (e) {
        self.log.debug(`${name}: close: ${errorText(e)}`);
      }
    };
    const plan = (ms: number) => {
      clearTimeout(timer);
      if (!ended && !self.stopped) timer = setTimeout(connect, ms);
    };
    const backoff = () =>
      Math.min(o.backoff?.max ?? 300000, (o.backoff?.min ?? 5000) * 2 ** Math.max(0, failures - 1));
    const dropped = (reason: string) => {
      if (!conn || ended) return;
      const c = conn;
      conn = null;
      epoch++;
      clearTimeout(checkTimer);
      void close(c);
      say(reason);
      show(false, reason);
      if (o.down) self.enqueue(() => o.down!(reason), `link ${name} down`).catch(() => {});
      failures = 1;
      plan(backoff());
    };
    const scheduleCheck = (c: C, e: number) => {
      if (!o.check) return;
      clearTimeout(checkTimer);
      checkTimer = setTimeout(async () => {
        if (e !== epoch || ended) return;
        let t: any;
        try {
          const limit = o.timeoutMs ?? 15000;
          const r = await Promise.race([
            Promise.resolve().then(() => o.check!(c)),
            new Promise((_, rej) => {
              t = setTimeout(() => rej(new Error(`no answer in ${limit / 1000} s`)), limit);
            }),
          ]);
          clearTimeout(t);
          if (r === false) throw new Error("check failed");
          if (e === epoch) scheduleCheck(c, e);
        } catch (err) {
          clearTimeout(t);
          if (e === epoch) dropped(`check: ${errorText(err)}`);
        }
      }, o.checkEveryMs ?? 60000);
    };
    async function connect() {
      if (ended || self.stopped || conn) return;
      if (self.ctx.dryRun && !o.dryRun) {
        say("dry run: not connected");
        show(false, "dry run: not connected");
        return;
      }
      const ac = new AbortController();
      const signal = AbortSignal.any([ac.signal, self.abort.signal]);
      const limit = o.timeoutMs ?? 15000;
      let t: any;
      connecting = true;
      try {
        const c = (await Promise.race([
          o.connect(signal),
          new Promise((_, rej) => {
            t = setTimeout(() => {
              ac.abort(new Error("timeout"));
              rej(new Error(`no connection in ${limit / 1000} s`));
            }, limit);
          }),
        ]).finally(() => {
          connecting = false;
        })) as C;
        clearTimeout(t);
        if (ended || self.stopped) {
          await close(c);
          return;
        }
        conn = c;
        const e = ++epoch;
        if (error) self.log.info(`${name}: connected again`);
        failures = 0;
        error = null;
        show(true, null);
        o.watch?.(c, (reason) => {
          if (e === epoch) dropped(reason || "closed");
        });
        scheduleCheck(c, e);
        if (o.up) self.enqueue(() => o.up!(c), `link ${name} up`).catch(() => {});
      } catch (err) {
        clearTimeout(t);
        if (ended || self.stopped) return;
        failures++;
        const text = errorText(err);
        say(text);
        show(false, text);
        // now() during this try (a device just woken up): try again at once, backoff afresh
        if (asked) failures = 0;
        plan(asked ? 0 : backoff());
        asked = false;
      }
    }
    // retained from a crash: not connected until it is
    show(false, fields.error ? (self.state[fields.error] ?? null) : null);
    this.disposers.push(async () => {
      ended = true;
      clearTimeout(timer);
      clearTimeout(checkTimer);
      const c = conn;
      conn = null;
      epoch++;
      if (fields.connected) Object.assign(self.state, { [fields.connected]: false });
      if (c) await close(c);
    });
    plan(0);
    return {
      get current() {
        return conn;
      },
      get up() {
        return conn !== null;
      },
      get error() {
        return error;
      },
      require() {
        if (!conn)
          throw new CodedError(
            "not_connected",
            `${name}: not connected${error ? ` (${error})` : ""}`,
          );
        return conn;
      },
      drop(reason = "dropped") {
        dropped(reason);
      },
      now() {
        // down and waiting for its next try (a device just woken): try at once, backoff afresh;
        // during a try, again as soon as it fails
        if (conn || ended || self.stopped) return;
        if (connecting) {
          asked = true;
          return;
        }
        failures = 0;
        plan(0);
      },
    };
  }

  // ------------------------------------------------------------------ what a service sees
  makeCtx(): Ctx {
    const self = this,
      bus = this.bus,
      root = this.root,
      host = this.host;
    const resolveFilter = (p: string) => (p.startsWith("mqtt:") ? p.slice(5) : `${root}/${p}`);
    const local = (topic: string) =>
      topic.startsWith(root + "/") ? topic.slice(root.length + 1) : `mqtt:${topic}`;
    // An observable over a bus subscription; torn down with the service, whoever subscribed.
    const stream = <T>(filter: string, emit: (m: Msg, next: (v: T) => void) => void) =>
      new Observable<T>((sub) => {
        if (self.stopped) {
          sub.complete();
          return;
        }
        self.observe("in", local(filter));
        const off = bus.subscribe(filter, (m) => {
          self.lastInput = { id: m.props["x-id"], src: m.props["x-src"] };
          emit(m, (v) => sub.next(v));
        });
        const end = () => sub.complete(); // runs the teardown below
        self.offs.push(end);
        return () => {
          off();
          const i = self.offs.indexOf(end);
          if (i >= 0) self.offs.splice(i, 1);
        };
      });
    // A stopped instance's ctx: writes are ignored (said once in the log), calls and HTTP fail.
    const ignored = (what: string) => {
      if (!self.stopped) return false;
      if (self.ignored++ === 0)
        self.log.info(`${what} after it stopped: ignored (a late answer in the old instance)`);
      return true;
    };
    const stoppedError = (what: string) => new Error(`${self.id} stopped: ${what} not done`);
    const http = {
      request(url: string, req?: any) {
        if (self.stopped)
          return Promise.reject(
            stoppedError(`HTTP ${url.replace(/\?.*/, "").replace(/bot\d+:[\w-]+/, "bot…")}`),
          );
        try {
          self.observe("out", `http:${new URL(url).host}`);
        } catch {}
        const signal = req?.signal
          ? AbortSignal.any([req.signal, self.abort.signal])
          : self.abort.signal;
        return host.io.http.request(url, { ...req, signal });
      },
    };
    /** A socket the runtime closes when the service stops. */
    const own = <S extends { close(): void }>(s: S): S => {
      self.sockets.add(s);
      const close = s.close.bind(s);
      (s as any).close = (...a: any[]) => {
        self.sockets.delete(s);
        return (close as any)(...a);
      };
      return s;
    };
    const ctx: Ctx = {
      id: self.id,
      root,
      get state() {
        return self.state;
      },
      get store() {
        return self.store;
      },
      get local() {
        return self.local;
      },
      get signal() {
        return self.abort.signal;
      },
      get alive() {
        return !self.stopped;
      },
      setState(patch: any) {
        if (ignored("setState")) return;
        Object.assign(self.state, patch);
        self.dirtyState = true;
        self.stateCause = causeStore.getStore();
        self.scheduleFlush();
      },
      setStore(patch: any) {
        if (ignored("setStore")) return;
        Object.assign(self.store, patch);
        self.dirtyStore = true;
        self.storeCause = causeStore.getStore();
        self.scheduleFlush();
      },
      // ---- streams (RxJS). Each ends when the service stops or reloads, and replays the
      // current value when it is retained (state), also to a late subscriber.
      state$<T = any>(service: string): Observable<T> {
        return stream(`${root}/${service}/state`, (m, next) => {
          if (m.payload !== null) next(m.payload);
        });
      },
      states$: ((pattern: string): Observable<{ id: string; state: any }> =>
        stream(`${root}/${pattern}/state`, (m, next) => {
          if (m.payload !== null)
            next({ id: m.topic.slice(root.length + 1, -"/state".length), state: m.payload });
        })) as Ctx["states$"],
      event$<T = any>(service: string, event: string): Observable<T> {
        return stream(`${root}/${service}/event/${event}`, (m, next) => next(m.payload));
      },
      mqtt$(filter: string): Observable<Msg> {
        return stream(filter, (m, next) => next(m));
      },
      // Where a stream acts: fn runs in the service's turn (one handler at a time), with the
      // message that caused it, and only while the service runs. An error in the stream is
      // logged and the stream is subscribed again (state streams replay their current value).
      react<T>(stream$: Observable<T>, fn: (value: T) => any) {
        let sub: any;
        const subscribe = () => {
          sub = stream$.subscribe({
            next: (v) => {
              // Inside a delivery the cause is right; from a timer (debounce, delay...) it would
              // be the message that started the timer, so use the latest one in instead.
              const cause = bus.delivering ? causeStore.getStore() : self.lastInput;
              causeStore.run(cause as any, () => self.enqueue(() => fn(v), "react"));
            },
            error: (e) => {
              self.fail("stream (subscribing again)", e);
              if (!self.stopped)
                setTimeout(() => {
                  if (!self.stopped) subscribe();
                }, 100);
            },
          });
        };
        subscribe();
        self.offs.push(() => sub?.unsubscribe());
      },
      on(pattern: string, fn: (m: Msg) => any) {
        ctx.react(ctx.mqtt$(resolveFilter(pattern)), fn);
      },
      watch: ((pattern: string, fn: (state: any, id: string) => any, opts: any = {}) => {
        // fields: only a state whose watched fields differ from the last one seen (per id)
        const fields: string[] | null = opts.fields?.length ? [...opts.fields] : null;
        const seen = new Map<string, string>();
        const news = (id: string, state: any) => {
          if (!fields) return true;
          const v = JSON.stringify(fields.map((f) => state?.[f] ?? null));
          if (seen.get(id) === v) return false;
          seen.set(id, v);
          return true;
        };
        const deliver = ({ id, state }: { id: string; state: any }) =>
          news(id, state) ? fn(state, id) : undefined;
        if (!opts.changesOnly) return ctx.react(ctx.states$(pattern as any), deliver);
        // only changes: what arrives before the broker has replayed the current values is them
        // (with fields, the values a change is measured against)
        let replayed = false;
        void bus.sync().then(() => {
          replayed = true;
        });
        const changes$ = stream<{ id: string; state: any }>(
          `${root}/${pattern}/state`,
          (m, next) => {
            if (m.payload === null) return;
            const id = m.topic.slice(root.length + 1, -"/state".length);
            if (replayed) next({ id, state: m.payload });
            else news(id, m.payload);
          },
        );
        ctx.react(changes$, deliver);
      }) as Ctx["watch"],
      async get(service: string): Promise<any> {
        const topic = `${root}/${service}/state`;
        self.observe("in", local(topic));
        // the cache only holds values a live subscription keeps fresh
        if (bus.retained.has(topic)) return bus.retained.get(topic)!.payload ?? null;
        const off = bus.subscribe(topic, () => {});
        await bus.sync();
        const v = bus.retained.get(topic)?.payload ?? null;
        off();
        return v;
      },
      latest: ((what: string) => {
        const topic = what.startsWith("mqtt:") ? what.slice(5) : `${root}/${what}/state`;
        if (!self.kept.has(topic) && !self.stopped) {
          self.kept.add(topic);
          self.observe("in", local(topic));
          self.offs.push(bus.subscribe(topic, () => {}));
        }
        return bus.retained.get(topic)?.payload ?? null;
      }) as Ctx["latest"],
      until: ((service: string, predicate: (s: any) => boolean, ms: number) =>
        new Promise((resolve, reject) => {
          const topic = `${root}/${service}/state`;
          self.observe("in", local(topic));
          let done = false,
            off: () => void = () => {};
          const finish = (fn: () => void) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            off();
            const i = self.offs.indexOf(end);
            if (i >= 0) self.offs.splice(i, 1);
            fn();
          };
          const end = () => finish(() => reject(stoppedError(`waiting for ${service}`)));
          const t = setTimeout(
            () =>
              finish(() =>
                reject(
                  new CallError(service, "state", "timeout", `not as expected in ${ms / 1000} s`),
                ),
              ),
            ms,
          );
          if (self.stopped) return end();
          self.offs.push(end);
          off = bus.subscribe(topic, (m) => {
            if (m.payload === null || done) return;
            let ok = false;
            try {
              ok = !!predicate(m.payload);
            } catch (e) {
              return finish(() => reject(e));
            }
            if (ok) finish(() => resolve(m.payload));
          });
        })) as Ctx["until"],
      async call(service: string, command: string, args: any = {}, opts: any = {}) {
        if (self.stopped)
          throw new CallError(service, command, "stopped", `${self.id} stopped: call not done`);
        if (service === self.id)
          throw new Error(
            `${self.id} calling its own command ${command}: call the function directly`,
          );
        self.observe("calls", `${service}.${command}`);
        try {
          await host.ready(service);
        } catch (e) {
          throw new CallError(service, command, "not_running", errorText(e));
        }
        self.flush();
        const declared = host.registry.get(service)?.commands?.[command]?.timeoutMs;
        const cause = causeStore.getStore();
        const chain = [...(cause?.chain || []), self.id];
        // who asked travels with the call: a person's order through a chat reaches the service it
        // asks as theirs
        const props: Record<string, string> = { "x-chain": chain.join(",") };
        const by = opts.by ?? cause?.by,
          via = opts.via ?? cause?.via;
        if (by) props["x-by"] = by;
        if (via) props["x-via"] = via;
        let r: Msg;
        try {
          r = await bus.request(`${root}/${service}/cmd/${command}`, args, {
            src: self.id,
            timeoutMs: opts.timeoutMs ?? (declared ?? host.callTimeoutMs) + 1000,
            props,
          });
        } catch (e) {
          throw new CallError(service, command, "timeout", errorText(e));
        }
        if (!r.payload?.ok)
          throw new CallError(
            service,
            command,
            r.payload?.code || "failed",
            r.payload?.error || "no answer",
          );
        return r.payload.value;
      },
      emit(event: string, payload: any = {}) {
        if (ignored(`emit ${event}`)) return;
        self.observe("emits", event);
        self.flush();
        bus.publish(`${root}/${self.id}/event/${event}`, payload, { src: self.id });
      },
      timer(name: string, key?: string | number) {
        if (name.startsWith("@")) throw new Error(`timer names starting with @ are for schedules`);
        if (name.startsWith("$") || name.includes("/"))
          throw new Error(`timer ${name}: a name cannot start with $ or hold a /`);
        const full = key === undefined ? name : `${name}/${key}`;
        const byDue = (what: string) => {
          if (self.dueTimers().has(name))
            throw new Error(`timer ${name}: armed by its due(), not by ${what}`);
        };
        return {
          in(ms: number, data: any = null) {
            return this.at(Date.now() + ms, data);
          },
          at(at: number, data: any = null) {
            byDue("at()");
            if (ignored(`timer ${full}`)) return at;
            self.setTimer(full, at, data);
            return at;
          },
          cancel() {
            byDue("cancel()");
            if (ignored(`cancel timer ${full}`)) return;
            self.cancelTimer(full);
          },
          get due(): number | null {
            return self.store.$timers[full]?.at ?? null;
          },
        };
      },
      every(ms: number, fn: () => any) {
        if (ignored("every")) return;
        // a tick that is still queued or running is not queued again (no backlog behind slow turns)
        let pending = false;
        self.intervals.push(
          setInterval(() => {
            if (pending) return;
            pending = true;
            const done = () => {
              pending = false;
            };
            self.enqueue(fn, "every").then(done, done);
          }, ms),
        );
      },
      loop: (name: string, o: LoopOptions) => {
        if (self.stopped) throw stoppedError(`loop ${name}`);
        return self.loop(name, o);
      },
      link: (name: string, o: LinkOptions) => {
        if (self.stopped) throw stoppedError(`link ${name}`);
        return self.link(name, o);
      },
      background(work: any, then?: (r: any) => any) {
        const p: Promise<any> = Promise.resolve().then(() =>
          typeof work === "function" ? work() : work,
        );
        const back = (r: any) => {
          if (!self.stopped && then) self.enqueue(() => then(r), "background").catch(() => {});
        };
        p.then(
          (value) => back({ ok: true, value }),
          (error) => back({ ok: false, error }),
        );
      },
      sleep(ms: number) {
        return new Promise<boolean>((resolve) => {
          if (self.stopped) return resolve(false);
          const end = () => {
            clearTimeout(t);
            resolve(false);
          };
          const t = setTimeout(() => {
            const i = self.offs.indexOf(end);
            if (i >= 0) self.offs.splice(i, 1);
            resolve(!self.stopped);
          }, ms);
          self.offs.push(end);
        });
      },
      blob(data: any, opts: any = {}) {
        if (self.stopped) throw stoppedError("blob");
        const key = host.blobs.put(data, opts);
        return ctx.url(`/_blob/${key}${opts.name ? `/${encodeURIComponent(opts.name)}` : ""}`, {
          public: opts.public,
        });
      },
      url(path: string, opts: any = {}) {
        const base = opts.public ? host.urls.public : host.urls.local;
        if (!base)
          throw new Error(
            opts.public ? "no public URL: set PUBLIC_URL for the runtime" : "no HTTP server",
          );
        return `${base.replace(/\/+$/, "")}${path.startsWith("/") ? "" : "/"}${path}`;
      },
      udp() {
        if (self.stopped) throw stoppedError("udp");
        const s = own(host.io.transports.udp());
        const send = s.send.bind(s);
        (s as UdpSocket).send = (data, port, h) => {
          if (self.stopped) return;
          self.observe("out", `udp:${h}:${port}`);
          send(data, port, h);
        };
        return s;
      },
      ws(url: string, opts?: any) {
        if (self.stopped) throw stoppedError("ws");
        try {
          self.observe("out", `ws:${new URL(url).host}`);
        } catch {}
        const c = own(host.io.transports.ws(url, opts));
        const send = c.send.bind(c);
        (c as WsConn).send = (data) => {
          if (self.stopped) return;
          send(data);
        };
        return c;
      },
      services(contract?: string) {
        return [...host.registry.values()].filter(
          (m: any) => !contract || m.provides?.includes(contract),
        );
      },
      notify: (text: string, opts?: NotifyOptions) => self.notify(text, opts),
      notices: {
        async edit(sent: Sent, patch: { text?: string; buttons?: any[] }) {
          await Promise.all(
            (sent?.sent || [])
              .filter((s) => self.takes(s.service, "edit"))
              .map((s) =>
                ctx
                  .call(s.service as any, "edit", {
                    chat: s.chat,
                    message_id: s.message_id,
                    ...patch,
                  })
                  .catch((e) => self.log.warn(`edit on ${s.service}: ${errorText(e)}`)),
              ),
          );
        },
        async delete(sent: Sent) {
          await Promise.all(
            (sent?.sent || [])
              .filter((s) => self.takes(s.service, "delete"))
              .map((s) =>
                ctx
                  .call(s.service as any, "delete", { chat: s.chat, message_id: s.message_id })
                  .catch((e) => self.log.warn(`delete on ${s.service}: ${errorText(e)}`)),
              ),
          );
        },
        async answer(press: { callback_id?: any; via?: string }, text?: string) {
          if (press?.callback_id === undefined || press.callback_id === null) return;
          // the chat it came through; a press that does not say: every chat that answers presses
          const chats = press.via
            ? [press.via]
            : ctx.services("chat").map((m: any) => m.id as string);
          await Promise.all(
            chats
              .filter((id) => self.takes(id, "answer"))
              .map((id) =>
                ctx
                  .call(id as any, "answer", {
                    callback_id: press.callback_id,
                    ...(text !== undefined ? { text } : {}),
                  })
                  .catch((e) => self.log.warn(`answer on ${id}: ${errorText(e)}`)),
              ),
          );
        },
      },
      async provide(spec: ServiceSpec) {
        if (self.stopped) throw stoppedError(`provide ${spec.id}`);
        // one service per id: a second copy would fight the first over its device
        const running = host.instances.get(spec.id);
        if (running && !running.stopped)
          throw new Error(`${spec.id} already runs here: it is not provided twice`);
        const child = new Instance(host, spec, self.version);
        self.children.push(child);
        host.instances.set(spec.id, child);
        try {
          await child.start();
        } catch (e) {
          self.children.splice(self.children.indexOf(child), 1);
          host.instances.delete(spec.id);
          throw e;
        }
      },
      async unprovide(id: string) {
        if (self.stopped) throw stoppedError(`unprovide ${id}`);
        await self.dropChild(id);
      },
      async provideAll(specs: ServiceSpec[]) {
        if (self.stopped) throw stoppedError("provideAll");
        const want = new Set(specs.map((s) => s.id));
        // what it provided before (also before a restart: kept in the store) and no longer does
        const before = new Set<string>([
          ...(self.store.$children || []),
          ...self.children.map((c) => c.id),
        ]);
        for (const id of before) if (!want.has(id)) await self.dropChild(id);
        const failed: { id: string; error: string }[] = [];
        for (const spec of specs) {
          const running = self.children.find((c) => c.id === spec.id && !c.stopped);
          // a child whose description changed (a title, a setting's default) starts again
          if (running && specText(running.spec) === specText(spec)) continue;
          if (running) await self.dropChild(spec.id, { keepAdvertised: true });
          try {
            await ctx.provide(spec);
          } catch (e) {
            failed.push({ id: spec.id, error: errorText(e) });
          }
        }
        self.store.$children = [...want].sort();
        self.flush();
        return { failed };
      },
      mqtt: {
        publish: (topic: string, payload: any, opts: any = {}) => {
          if (ignored(`publish ${topic}`)) return "";
          self.observe("out", local(topic));
          self.flush();
          return bus.publish(topic, payload, { src: self.id, ...opts });
        },
      },
      http: http as any,
      secret: (name: string) => host.io.secret(name),
      get dryRun() {
        return host.dryRun || bus.dryRun;
      },
      run: (fn: () => any) => self.enqueue(fn, "run"),
      env: ((name: string, def?: string) => host.io.env(name) ?? def) as Ctx["env"],
      get settings() {
        return self.settings;
      },
      beat: (name: string) => self.beat(name),
      restart: () => {
        if (!self.stopped) setTimeout(() => host.restart(self.id), 0); // after this turn
      },
      onStop: (fn: () => void | Promise<void>) => {
        if (self.stopped) {
          Promise.resolve()
            .then(fn)
            .catch((e) => self.log.error("onStop:", e));
          return;
        } // already stopped: now
        self.disposers.push(fn);
      },
      log: (...a: any[]) => self.log.info(...a),
      warn: (...a: any[]) => self.log.warn(...a),
      error: (...a: any[]) => self.log.error(...a),
    };
    return ctx;
  }
}

/** A value against a setting's spec, for whoever sets it from outside (studio forms). */
export const checkSetting = (spec: any, v: any, name: string) => check(spec, v, name);
