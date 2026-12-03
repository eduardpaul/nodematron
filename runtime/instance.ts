// A running service: its state and store (retained on MQTT), its commands, durable timers and
// schedules, streams, routes, and the queue that runs its handlers one at a time (an actor).
//
// Rules the runtime keeps so services don't have to:
// - One turn at a time, in arrival order. A turn that takes longer than host.turnLimitMs is
//   logged and the queue moves on, so one stuck handler cannot freeze a service forever.
// - State and store changes are published at the end of each turn, and before anything the turn
//   sends out (an event, a call, an MQTT message): whoever reacts sees the state that caused it.
// - Calls carry the chain of services waiting for them (x-chain). A command whose chain already
//   holds this service runs at once, inside the waiting turn (re-entrant), instead of queueing
//   behind it: A → B → A cannot deadlock.
// - Commands that arrive retained are refused and cleared; a repeated delivery of the same
//   request (QoS 1 redelivery, a retry with the same correlation id) gets the first answer
//   again instead of running twice.
// - Durable timers survive restarts; a failing one is retried with backoff (5 s doubling to
//   5 min); timers due beyond setTimeout's 24.8-day limit wait in steps.
import { type Bus, type Cause, causeStore, type Msg, newId } from "./bus.ts";
import { nextCron, parseCron } from "./cron.ts";
import type { Ctx, Host, HttpIn, HttpOut, ServiceSpec } from "./host.ts";
import { logger } from "./log.ts";
import { Observable } from "./rx.ts";
import { inferSpec, validate } from "./schema.ts";

const MAX_DELAY = 2 ** 31 - 1;
const PENDING = Symbol("pending");
const T = (root: string, id: string, rest: string) => `${root}/${id}/${rest}`;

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
  version = "";
  status: Status = "starting";
  /** Cancels this instance's HTTP requests when it stops (a hung request ends with it). */
  private abort = new AbortController();
  /** ctx.onStop cleanups, run (last registered first) when it stops. */
  private disposers: (() => void | Promise<void>)[] = [];
  private ignored = 0;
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
    this.log = logger(this.id);
  }

  // ------------------------------------------------------------------ turns
  /** Runs fn after everything queued before it, keeping the message's cause. */
  enqueue(fn: () => any, where = "handler", limitMs?: number): Promise<any> {
    const cause = causeStore.getStore();
    const p = this.queue.then(() =>
      this.stopped ? undefined : causeStore.run(cause as any, () => this.turn(fn, where, limitMs)),
    );
    this.queue = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  private async turn(fn: () => any, where: string, limitMs?: number) {
    this.health.turns++;
    const limit = Math.max(this.host.turnLimitMs, limitMs ?? 0);
    let timer: any,
      late = false;
    const work = Promise.resolve().then(fn);
    const guard = new Promise<void>((r) => {
      timer = setTimeout(() => {
        late = true;
        this.health.slow++;
        this.log.warn(`${where} still running after ${limit / 1000} s: the next messages go ahead`);
        r();
      }, limit);
    });
    try {
      return await Promise.race([work, guard]);
    } catch (e) {
      this.fail(where, e);
      throw e;
    } finally {
      clearTimeout(timer);
      this.flush();
      if (late)
        work.then(
          () => this.flush(),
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
    // the first beat since the start or a trip: $health says the link works (vigia tells it)
    if (first) this.publishHealth();
  }

  private async watch(name: string) {
    const w = this.spec.watchdogs![name],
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
    const w = this.spec.watchdogs![name],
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
    this.state = {
      ...structuredClone(this.spec.state || {}),
      ...(st && typeof st === "object" ? st : {}),
    };
    this.store = {
      ...structuredClone(this.spec.store || {}),
      ...(sto && typeof sto === "object" ? sto : {}),
    };
    this.store.$timers = { ...(this.store.$timers || {}) };
    // settings: what was set in the app ($store.$settings), else a preset, else the default. A
    // preset is applied once ($seeded remembers it): after that the value is the app's, also when
    // someone puts the default back (null)
    this.store.$settings = { ...(this.store.$settings || {}) };
    const seeded = new Set<string>(this.store.$seeded || []);
    for (const [k, v] of Object.entries(this.host.presets[this.id] || {})) {
      if (!this.spec.settings?.[k] || seeded.has(k)) continue;
      seeded.add(k);
      if (!Object.hasOwn(this.store.$settings, k)) this.store.$settings[k] = v;
      this.store.$seeded = [...seeded];
      this.dirtyStore = true;
    }
    this.settings = this.computeSettings();
    // publish the state if the broker does not have it as it is now: nothing retained yet (the
    // defaults must reach the others too), or fields added since
    if (JSON.stringify(st) !== JSON.stringify(this.state)) this.dirtyState = true;
    // 2. describe itself and listen for commands
    this.bus.publish(T(this.root, this.id, "$meta"), this.meta(), { retain: true, src: this.id });
    this.flush();
    this.offs.push(this.bus.subscribe(T(this.root, this.id, "cmd/+"), (m) => this.onCommand(m)));
    this.ctx = this.makeCtx();
    try {
      for (const key of Object.keys(this.spec.routes || {})) this.host.addRoute(key, this);
      this.armSchedules(); // a wrong cron expression fails here, with the reason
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
    } catch (e) {
      await this.stop({ status: "error" });
      throw e;
    }
  }

  setStatus(s: Status) {
    this.status = s;
    this.bus.publish(T(this.root, this.id, "$status"), s, { retain: true, src: this.id });
  }

  /** Defaults, then what was set; frozen (only the settings command changes them). */
  computeSettings() {
    const out: Record<string, any> = {};
    for (const [k, spec] of Object.entries(this.spec.settings || {})) {
      const v = Object.hasOwn(this.store.$settings || {}, k)
        ? this.store.$settings[k]
        : spec.default;
      out[k] = v === undefined ? null : structuredClone(v);
    }
    return Object.freeze(out);
  }

  /** The settings command's arguments: every setting, optional; null puts back its default. */
  settingsArgs() {
    return Object.fromEntries(
      Object.entries(this.spec.settings || {}).map(
        ([k, { default: _d, required: _r, ...spec }]) => [k, { ...spec, nullable: true }],
      ),
    );
  }

  /** The `settings` command the runtime adds: sets some, answers all. */
  async setSettings(args: Record<string, any>) {
    const before = this.settings,
      set = { ...(this.store.$settings || {}) };
    for (const [k, v] of Object.entries(args)) {
      if (v === null) delete set[k];
      else set[k] = v;
    }
    this.store.$settings = set;
    this.dirtyStore = true;
    this.settings = this.computeSettings();
    const changed = Object.keys(this.settings).filter(
      (k) => JSON.stringify(this.settings[k]) !== JSON.stringify(before[k]),
    );
    if (changed.length) {
      this.log.info(`settings changed: ${changed.join(", ")}`);
      if (this.spec.onSettings) await this.spec.onSettings(this.ctx, changed);
      else setTimeout(() => this.host.restart(this.id), 0); // after this turn and its answer
    }
    return { ...this.settings };
  }

  meta() {
    const s = this.spec;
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
          },
        ]),
      ),
      ...(this.hasSettingsCommand() ? { settings: s.settings } : {}),
      events: {
        ...Object.fromEntries(
          Object.entries(s.events || {}).map(([k, e]) => [
            k,
            typeof e === "string" ? { doc: e } : e,
          ]),
        ),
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
      state: {
        ...Object.fromEntries(Object.entries(s.state || {}).map(([k, v]) => [k, inferSpec(v)])),
        ...(s.types || {}),
      },
      ...(s.openState ? { openState: true } : {}),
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
    for (const key of Object.keys(this.spec.routes || {})) this.host.removeRoute(key, this);
    for (const off of this.offs.slice()) off();
    this.offs = [];
    for (const t of this.timers.values()) clearTimeout(t);
    for (const i of this.intervals) clearInterval(i);
    clearTimeout(this.wiringDue);
    clearTimeout(this.healthDue);
    this.abort.abort(new Error(`${this.id} stopped`));
    for (const c of this.children) {
      await c.stop(opts);
      this.host.instances.delete(c.id);
    }
    await this.dispose();
    this.flush();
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
    if (this.spec.stop) jobs.push(["stop()", () => this.spec.stop!(this.ctx)]);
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
    if (!this.hasSettingsCommand()) return this.spec.commands || {};
    return {
      ...(this.spec.commands || {}),
      settings: {
        doc: "Settings: give the ones to change (null: back to the default); answers them all. A change restarts the service.",
        args: this.settingsArgs(),
        access: "owner",
        run: (_ctx: any, a: any) => this.setSettings(a),
      },
    };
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
      this.command(m, name, corr).finally(() => this.flush());
      return;
    }
    this.enqueue(
      () => this.command(m, name, corr),
      `command ${name}`,
      this.commands()[name]?.timeoutMs,
    );
  }

  async command(m: Msg, name: string, corr?: string) {
    const c = this.commands()[name];
    const reply = (body: any) => {
      if (corr) this.seen.set(corr, body);
      this.bus.reply(m, body, this.id);
    };
    if (!c) return reply({ ok: false, error: `${this.id} has no command ${name}` });
    const err = validate(c.args, m.payload);
    if (err) return reply({ ok: false, error: err });
    try {
      const value = await c.run(this.ctx, m.payload || {}, {
        by: m.props["x-by"],
        via: m.props["x-via"],
        from: m.props["x-src"],
      });
      this.flush();
      reply({ ok: true, value: value === undefined ? null : value });
    } catch (e: any) {
      this.flush();
      this.log.warn(`command ${name} failed: ${e?.message || e}`);
      reply({ ok: false, error: e?.message || String(e) });
    }
  }

  async http(key: string, req: HttpIn): Promise<HttpOut> {
    const fn = this.spec.routes![key];
    return causeStore.run({ id: `http-${newId()}`, src: `http:${req.method} ${req.path}` }, () =>
      this.enqueue(() => fn(this.ctx, req), `route ${key}`),
    );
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
    return this.spec.timers?.[name];
  }

  private armSchedule(name: string) {
    const s = this.spec.schedules![name];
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

  // ------------------------------------------------------------------ publishing
  flush() {
    if (this.dirtyState) {
      this.dirtyState = false;
      causeStore.run(this.stateCause || causeStore.getStore(), () =>
        this.bus.publish(T(this.root, this.id, "state"), this.state, {
          retain: true,
          src: this.id,
        }),
      );
    }
    if (this.dirtyStore) {
      this.dirtyStore = false;
      causeStore.run(this.storeCause || causeStore.getStore(), () =>
        this.bus.publish(T(this.root, this.id, "$store"), this.store, {
          retain: true,
          src: this.id,
        }),
      );
    }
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
    const ctx: Ctx = {
      id: self.id,
      root,
      get state() {
        return self.state;
      },
      get store() {
        return self.store;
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
      watch: ((pattern: string, fn: (state: any, id: string) => any) =>
        ctx.react(ctx.states$(pattern as any), ({ id, state }: any) =>
          fn(state, id),
        )) as Ctx["watch"],
      async get(service: string): Promise<any> {
        const topic = `${root}/${service}/state`;
        // the cache only holds values a live subscription keeps fresh
        if (bus.retained.has(topic)) return bus.retained.get(topic)!.payload ?? null;
        const off = bus.subscribe(topic, () => {});
        await bus.sync();
        const v = bus.retained.get(topic)?.payload ?? null;
        off();
        return v;
      },
      async call(service: string, command: string, args: any = {}) {
        if (self.stopped) throw stoppedError(`${service}.${command}`);
        if (service === self.id)
          throw new Error(
            `${self.id} calling its own command ${command}: call the function directly`,
          );
        self.observe("calls", `${service}.${command}`);
        await host.ready(service);
        self.flush();
        const declared = host.registry.get(service)?.commands?.[command]?.timeoutMs;
        const cause = causeStore.getStore();
        const chain = [...(cause?.chain || []), self.id];
        // who asked travels with the call: a person's order through casa reaches luz as theirs
        const props: Record<string, string> = { "x-chain": chain.join(",") };
        if (cause?.by) props["x-by"] = cause.by;
        if (cause?.via) props["x-via"] = cause.via;
        const r = await bus.request(`${root}/${service}/cmd/${command}`, args, {
          src: self.id,
          timeoutMs: (declared ?? host.callTimeoutMs) + 1000,
          props,
        });
        if (!r.payload?.ok)
          throw new Error(`${service}.${command}: ${r.payload?.error || "no answer"}`);
        return r.payload.value;
      },
      emit(event: string, payload: any = {}) {
        if (ignored(`emit ${event}`)) return;
        self.observe("emits", event);
        self.flush();
        bus.publish(`${root}/${self.id}/event/${event}`, payload, { src: self.id });
      },
      timer(name: string) {
        if (name.startsWith("@")) throw new Error(`timer names starting with @ are for schedules`);
        return {
          in(ms: number, data: any = null) {
            return this.at(Date.now() + ms, data);
          },
          at(at: number, data: any = null) {
            if (ignored(`timer ${name}`)) return at;
            const cause = causeStore.getStore()?.id;
            self.store.$timers[name] = { at, data, ...(cause ? { cause } : {}) };
            self.dirtyStore = true;
            self.scheduleFlush();
            self.schedule(name, at, data);
            return at;
          },
          cancel() {
            if (ignored(`cancel timer ${name}`)) return;
            clearTimeout(self.timers.get(name));
            if (self.store.$timers[name]) {
              delete self.store.$timers[name];
              self.dirtyStore = true;
              self.scheduleFlush();
            }
          },
          get due(): number | null {
            return self.store.$timers[name]?.at ?? null;
          },
        };
      },
      every(ms: number, fn: () => any) {
        if (ignored("every")) return;
        self.intervals.push(setInterval(() => self.enqueue(fn, "every"), ms));
      },
      services(contract?: string) {
        return [...host.registry.values()].filter(
          (m: any) => !contract || m.provides?.includes(contract),
        );
      },
      async notify(text: string, extra: any = {}) {
        const n = ctx.services("notifier")[0];
        if (!n) throw new Error("no notifier service");
        return ctx.call(n.id as any, "send", { text, ...extra });
      },
      async provide(spec: ServiceSpec) {
        if (self.stopped) throw stoppedError(`provide ${spec.id}`);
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
