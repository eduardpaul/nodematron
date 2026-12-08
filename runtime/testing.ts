// Testing services: an in-memory broker, a fake clock and fakes for what a service talks to,
// so a test of "5 minutes after the doorbell, at night" runs in milliseconds, the same every
// time, with no broker, network or device. Tests live next to the service: services/x.test.ts.
//
//   import { test, harness, assert } from "nodematron/runtime/testing.ts";
//   import porch from "./porch.ts";
//
//   test("the doorbell lights the entrance at night", async () => {
//     const t = await harness({ at: "2026-12-02T21:00:00+01:00" });
//     const bulb = await t.device("porch-light", { state: "OFF" });
//     await t.fake({ id: "sun", state: { dark: true } });
//     await t.start(porch);
//     await t.emit("doorbell", "press");
//     assert.equal(bulb.last()?.state, "ON");
//     await t.advance("5m");
//     assert.equal(bulb.last()?.state, "OFF");
//   });
//
// Run: bun test/run.ts [filter]   (node test/run.ts works too). See AGENTS.md.
import assert from "node:assert/strict";
import { Bus, type Msg } from "./bus.ts";
import { CONTRACTS } from "./contracts.ts";
import { FakeClock, parseDuration, realTimers } from "./fake-clock.ts";
import { type EventsOf, Host, type ReturnsOf, type ServiceSpec, type StateOf } from "./host.ts";
import type { HttpClient, HttpRequest, HttpResponse } from "./http.ts";
import type { Instance } from "./instance.ts";
import { logConfig } from "./log.ts";
import { matches } from "./match.ts";
import { MemoryBroker } from "./memory-broker.ts";
import { handleRoute } from "./server.ts";
import type { Transports, UdpFrom, UdpSocket, WsConn, WsOptions } from "./transports.ts";

export { assert };

/** Typed results for t.state, t.call and t.events (from the generated types), when a services
 * directory asks for them: `declare module "nodematron/runtime/testing.ts" { interface HarnessConfig {
 * typed: true } }` in a .d.ts of its own. Off by default: existing tests keep compiling. */
// biome-ignore lint/suspicious/noEmptyInterface: an interface, so a services directory can merge into it
export interface HarnessConfig {}
type Typed<X> = HarnessConfig extends { typed: true } ? X : any;

// ---------------------------------------------------------------- fake HTTP
type Responder = (req: HttpRequest & { url: string; method: string }) => any;
export type SeenRequest = HttpRequest & { url: string; method: string };
type Rule = { method: string; match: string | RegExp; respond: Responder };
/** Like the real client (runtime/http.ts): `as` (json, text, buffer, stream), `timeoutMs` (15 s by
 * default: an answer that never comes fails, as on the network), `okStatuses`, the signal. */
export class FakeHttp implements HttpClient {
  rules: Rule[] = [];
  requests: SeenRequest[] = [];
  /** Answers requests whose URL contains `match` (or matches it): respond returns the body, or
   * { status, body, headers }. A later rule wins over an earlier one for the same request. */
  on(method: string, match: string | RegExp, respond: Responder | any) {
    this.rules.unshift({
      method: method.toUpperCase(),
      match,
      respond: typeof respond === "function" ? respond : () => respond,
    });
    return this;
  }
  /** Answers in turn, one answer per request; the last one repeats. An answer that is an Error is
   * thrown (the network failed). */
  sequence(method: string, match: string | RegExp, answers: any[]) {
    let i = 0;
    return this.on(method, match, () => {
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return typeof a === "function" ? a() : a;
    });
  }
  /** Takes rules away (all of them for that method and match): requests then fail again. */
  remove(method: string, match: string | RegExp) {
    const m = method.toUpperCase();
    this.rules = this.rules.filter((r) => !(r.method === m && String(r.match) === String(match)));
    return this;
  }
  async request<T = any>(url: string, req: HttpRequest = {}): Promise<HttpResponse<T>> {
    const method = (
      req.method || (req.json !== undefined || req.form || req.body !== undefined ? "POST" : "GET")
    ).toUpperCase();
    const { signal, ...rest } = req;
    const seen = { ...rest, url, method };
    this.requests.push(seen);
    const cancelled = () =>
      new Error(`cancelled: ${String(signal?.reason?.message || signal?.reason || "aborted")}`);
    if (signal?.aborted) throw cancelled();
    const rule = this.rules.find(
      (r) =>
        (r.method === "*" || r.method === method) &&
        (typeof r.match === "string" ? url.includes(r.match) : r.match.test(url)),
    );
    if (!rule) throw new Error(`no fake HTTP answer for ${method} ${url} (t.http.on(...))`);
    // like the real client: the request's signal (the service stopping) cancels a pending answer,
    // and an answer that takes longer than timeoutMs fails (a stream's read is not timed)
    const timeoutMs = req.timeoutMs ?? 15000;
    let timer: any;
    const out = await Promise.race([
      Promise.resolve().then(() => rule.respond(seen)),
      ...(signal
        ? [
            new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(cancelled()), { once: true }),
            ),
          ]
        : []),
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `no answer from ${url.replace(/\?.*/, "")} in ${+(timeoutMs / 1000).toFixed(1)} s`,
              ),
            ),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    const isFull =
      out &&
      typeof out === "object" &&
      !Buffer.isBuffer(out) &&
      "status" in out &&
      Object.keys(out).every((k) => ["status", "body", "headers"].includes(k));
    const status = isFull ? out.status : 200,
      raw = isFull ? out.body : out,
      headers = isFull ? out.headers || {} : {};
    if (req.okStatuses !== "any" && (status < 200 || status >= 300)) {
      const e: any = new Error(`HTTP ${status}`);
      e.status = status;
      e.body = raw;
      throw e;
    }
    return { status, headers, body: shape(raw, req.as, status) as T };
  }
  /** Requests whose URL contains `match`. */
  to(match: string | RegExp) {
    return this.requests.filter((r) =>
      typeof match === "string" ? r.url.includes(match) : match.test(r.url),
    );
  }
}

/** An answer as the real client would give it for `as`. */
function shape(body: any, as: HttpRequest["as"], status = 200): any {
  const bytes = () =>
    Buffer.isBuffer(body)
      ? body
      : body instanceof Uint8Array
        ? Buffer.from(body)
        : Buffer.from(typeof body === "string" ? body : JSON.stringify(body ?? null));
  if (as === "buffer") return bytes();
  if (as === "text")
    return typeof body === "string"
      ? body
      : Buffer.isBuffer(body)
        ? body.toString("utf8")
        : JSON.stringify(body);
  if (as === "json" && (typeof body === "string" || Buffer.isBuffer(body))) {
    try {
      return JSON.parse(String(body));
    } catch (e) {
      // like the real client: an error status's page that is not JSON is text
      if (status >= 200 && status < 300) throw e;
      return String(body);
    }
  }
  if (as === "stream") {
    if (body && typeof body[Symbol.asyncIterator] === "function") return body;
    const chunks = Array.isArray(body) ? body.map((c) => Buffer.from(c)) : [bytes()];
    return (async function* () {
      for (const c of chunks) yield c;
    })();
  }
  return body;
}

// ---------------------------------------------------------------- fake UDP and WebSocket
type Handlers = Record<string, ((...a: any[]) => void)[]>;
const fire = (h: Handlers, ev: string, ...a: any[]) => {
  for (const fn of (h[ev] || []).slice()) fn(...a);
};
/** A UDP socket a service opened (ctx.udp()): what it sent, and `receive` to answer it. */
export class FakeUdp implements UdpSocket {
  sent: { data: Buffer; port: number; host: string; at: number }[] = [];
  closed = false;
  private h: Handlers = {};
  private net: FakeNet;
  constructor(net: FakeNet) {
    this.net = net;
  }
  send(data: Buffer | Uint8Array | string, port: number, host: string) {
    if (this.closed) throw new Error("udp: socket closed");
    const d = Buffer.from(data as any);
    this.sent.push({ data: d, port, host, at: Date.now() });
    for (const r of this.net.udpRules)
      if (r.match(host, port, d)) {
        const answer = r.answer(d, { address: host, port });
        if (answer !== undefined && answer !== null)
          setTimeout(() => this.receive(answer, { address: host, port }), r.delayMs ?? 0);
      }
  }
  on(event: string, fn: (...a: any[]) => void) {
    (this.h[event] ||= []).push(fn);
  }
  /** A datagram arrives. */
  receive(data: Buffer | Uint8Array | string, from: UdpFrom = { address: "192.0.2.1", port: 0 }) {
    if (!this.closed) fire(this.h, "message", Buffer.from(data as any), from);
  }
  close() {
    this.closed = true;
  }
}
/** A WebSocket a service opened (ctx.ws()): what it sent; `receive`, `drop` to act as the server. */
export class FakeWs implements WsConn {
  sent: (string | Buffer)[] = [];
  isOpen = false;
  closed = false;
  private h: Handlers = {};
  private ready: Promise<void>;
  url: string;
  opts: WsOptions | undefined;
  constructor(url: string, opts: WsOptions | undefined, refuse: string | null) {
    this.url = url;
    this.opts = opts;
    this.ready = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        if (this.closed) return reject(new Error("ws: closed before it opened"));
        if (refuse) {
          this.closed = true;
          fire(this.h, "error", new Error(refuse));
          fire(this.h, "close", 1006, refuse);
          return reject(new Error(refuse));
        }
        this.isOpen = true;
        fire(this.h, "open");
        resolve();
      }, 0);
    });
    this.ready.catch(() => {});
  }
  send(data: string | Buffer | Uint8Array) {
    if (!this.isOpen) throw new Error("ws: not open");
    this.sent.push(typeof data === "string" ? data : Buffer.from(data));
  }
  on(event: string, fn: (...a: any[]) => void) {
    (this.h[event] ||= []).push(fn);
  }
  opened() {
    return this.ready;
  }
  /** The server sends a message. */
  receive(data: string | Buffer | object) {
    if (!this.isOpen) return;
    fire(
      this.h,
      "message",
      typeof data === "object" && !Buffer.isBuffer(data) ? JSON.stringify(data) : data,
    );
  }
  /** The server (or the network) closes it. */
  drop(code = 1006, reason = "dropped") {
    if (this.closed) return;
    this.isOpen = false;
    this.closed = true;
    fire(this.h, "close", code, reason);
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.isOpen = false;
    this.closed = true;
    fire(this.h, "close", code, reason);
  }
  /** What it sent, parsed as JSON where it is. */
  get messages(): any[] {
    return this.sent.map((m) => {
      try {
        return JSON.parse(String(m));
      } catch {
        return m;
      }
    });
  }
}
/** The harness's transports (t.net): every socket opened, and rules that answer them. */
export class FakeNet implements Transports {
  udps: FakeUdp[] = [];
  sockets: FakeWs[] = [];
  udpRules: {
    match: (host: string, port: number, data: Buffer) => boolean;
    answer: (data: Buffer, to: UdpFrom) => any;
    delayMs?: number;
  }[] = [];
  private refusals: { match: string | RegExp; reason: string }[] = [];
  udp() {
    const s = new FakeUdp(this);
    this.udps.push(s);
    return s;
  }
  ws(url: string, opts?: WsOptions) {
    const r = this.refusals.find((x) =>
      typeof x.match === "string" ? url.includes(x.match) : x.match.test(url),
    );
    const c = new FakeWs(url, opts, r ? r.reason : null);
    this.sockets.push(c);
    return c;
  }
  /** Datagrams to host (and port) are answered: answer(data) returns the reply, or nothing. */
  onUdp(
    host: string,
    port: number | null,
    answer: (data: Buffer, to: UdpFrom) => any,
    delayMs = 0,
  ) {
    this.udpRules.push({
      match: (h, p) => h === host && (port === null || p === port),
      answer,
      delayMs,
    });
    return this;
  }
  /** WebSockets to URLs that contain `match` fail to open (until `accept`). */
  refuse(match: string | RegExp, reason = "connection refused") {
    this.refusals.push({ match, reason });
    return this;
  }
  accept(match: string | RegExp) {
    this.refusals = this.refusals.filter((r) => String(r.match) !== String(match));
    return this;
  }
  /** The last WebSocket opened to a URL that contains `match`. */
  last(match = ""): FakeWs | undefined {
    return this.sockets.filter((c) => c.url.includes(match)).at(-1);
  }
}

// ---------------------------------------------------------------- fakes
export type Call = { command: string; args: any; at: number; result?: any; error?: string };
export type Recorder = {
  calls: Call[];
  /** The last call's arguments (of one command, or any). */
  last(command?: string): any;
  /** The arguments of every call of a command, oldest first. */
  of(command: string): any[];
  /** The command names, in the order they were called. */
  order(): string[];
  /** A mark: since(mark) gives the calls after it. */
  mark(): number;
  since(mark: number): Call[];
  clear(): void;
};
const recorder = (): Recorder => {
  const r: Recorder = {
    calls: [],
    last(command) {
      const c = command ? r.calls.filter((x) => x.command === command) : r.calls;
      return c.length ? c[c.length - 1].args : undefined;
    },
    of(command) {
      return r.calls.filter((x) => x.command === command).map((x) => x.args);
    },
    order() {
      return r.calls.map((x) => x.command);
    },
    mark() {
      return r.calls.length;
    },
    since(mark) {
      return r.calls.slice(mark);
    },
    clear() {
      r.calls.length = 0;
    },
  };
  return r;
};

export type HarnessOptions = {
  /** Wall-clock start (ISO with offset, or ms). Default 2026-01-15T12:00:00Z. */
  at?: string | number;
  root?: string;
  /** Started in order, after the fakes you add with t.fake()/t.device(). Or use t.start(). */
  services?: ServiceSpec[];
  /** What ctx.env() returns (process settings only). */
  env?: Record<string, string>;
  /** Settings per service, as if set in the app before it started: { tele: { host: "tv.test" } }. */
  settings?: Record<string, Record<string, any>>;
  /** What ctx.secret() returns. */
  secrets?: Record<string, string>;
  /** Print logs as they happen (default: kept, shown when the test fails). */
  verbose?: boolean;
  turnLimitMs?: number;
  /** The same dry run as the real host (DRY_RUN=1): HTTP other than reads, UDP and WebSocket
   * sends are not done, and the services see ctx.dryRun. */
  dryRun?: boolean;
  /** A store per service, as retained before it starts (an older version's store, a migration). */
  store?: Record<string, any>;
  /** The house's facts, as the `home` service would publish them (settings with fromHome). */
  home?: Record<string, any>;
};

let active: Harness[] = [];
let logBuffer: string[] = [];
const NOISE = /\/\$(meta|status|wiring|health|log|summary)$|\/\$(sync|runtime)\//;
const short = (text: string, max: number) => {
  const l = text.replace(/\s*\n\s*/g, " ");
  return l.length > max ? l.slice(0, max - 1) + "…" : l;
};
/** 61000 → "1m 1s"; negative: "-5s" (overdue). */
export function duration(ms: number): string {
  const neg = ms < 0,
    s = Math.round(Math.abs(ms) / 1000);
  const parts = [
    [Math.floor(s / 86400), "d"],
    [Math.floor(s / 3600) % 24, "h"],
    [Math.floor(s / 60) % 60, "m"],
    [s % 60, "s"],
  ] as const;
  const i = parts.findIndex(([n]) => n > 0);
  return (
    (neg ? "-" : "") +
    (i < 0
      ? "0s"
      : parts
          .slice(i, i + 2)
          .map(([n, u]) => `${n}${u}`)
          .join(" "))
  );
}

export class Harness {
  clock: FakeClock;
  broker: MemoryBroker;
  bus!: Bus;
  host!: Host;
  root: string;
  http = new FakeHttp();
  /** Fake UDP and WebSocket (ctx.udp, ctx.ws): every socket opened, and rules that answer. */
  net = new FakeNet();
  env: Record<string, string>;
  private undo: (() => void)[] = [];
  secrets: Record<string, string>;
  private tester!: Bus;
  private specs: ServiceSpec[] = [];
  private opts: HarnessOptions;
  private t0: number;
  private offsetMs: number;
  /** x-id the runtime gave a foreign message (it has none) → its line in the broker's log. */
  private extIds = new Map<string, number>();
  closed = false;
  private homeSeeded = false;
  private storeSeeded = false;

  constructor(opts: HarnessOptions) {
    this.opts = opts;
    this.root = opts.root || "home";
    this.env = { ...(opts.env || {}) };
    this.secrets = { ...(opts.secrets || {}) };
    this.clock = new FakeClock(opts.at ?? "2026-01-15T12:00:00Z").install();
    this.broker = new MemoryBroker();
    this.t0 = Date.now();
    // times in the timeline are shown in the offset the test was written in (at: "…+01:00")
    const off = typeof opts.at === "string" ? /([+-])(\d\d):?(\d\d)$/.exec(opts.at) : null;
    this.offsetMs = off ? (off[1] === "-" ? -1 : 1) * (+off[2] * 60 + +off[3]) * 60e3 : 0;
  }

  async boot() {
    this.bus = await Bus.connect(`memory://${this.broker.name}`, this.root, "runtime-test", {
      topic: `${this.root}/$runtime/test/status`,
      payload: "offline",
    });
    this.bus.publish(`${this.root}/$runtime/test/status`, "online", { retain: true });
    // A foreign message gets its x-id from the bus that receives it: note which message it was,
    // so the timeline and why() can show what it caused.
    const bus = this.bus,
      dispatch = bus.dispatch.bind(bus);
    bus.dispatch = (topic, buf, packet) => {
      const foreign = !packet.properties?.userProperties?.["x-id"];
      dispatch(topic, buf, packet);
      if (foreign && bus.lastExt && !this.extIds.has(bus.lastExt.id)) {
        const i = this.broker.log.findLastIndex((m) => m.topic === topic && !m.props["x-id"]);
        if (i >= 0) this.extIds.set(bus.lastExt.id, i);
      }
    };
    if (this.opts.home && !this.homeSeeded) {
      this.homeSeeded = true;
      this.broker.publish(
        null,
        `${this.root}/home/state`,
        Buffer.from(JSON.stringify(this.opts.home)),
        {
          retain: true,
          qos: 1,
        },
      );
    }
    if (this.opts.store && !this.storeSeeded) {
      this.storeSeeded = true;
      for (const [id, st] of Object.entries(this.opts.store))
        this.broker.publish(null, `${this.root}/${id}/$store`, Buffer.from(JSON.stringify(st)), {
          retain: true,
          qos: 1,
        });
    }
    this.host = new Host(this.bus, this.root, "test", {
      io: {
        http: this.http,
        secret: (n) => this.secrets[n],
        env: (n) => this.env[n],
        transports: this.net,
      },
      dryRun: !!this.opts.dryRun,
    });
    this.host.urls = { local: "http://127.0.0.1:8780", public: this.env.PUBLIC_URL || null };
    if (this.opts.turnLimitMs) this.host.turnLimitMs = this.opts.turnLimitMs;
    this.host.presets = structuredClone(this.opts.settings || {});
    await this.settleBus(() => this.host.init());
    if (!this.tester)
      this.tester = await this.settleBus(() =>
        Bus.connect(`memory://${this.broker.name}`, this.root, "tester"),
      );
    return this;
  }

  /** Runs an async step while letting the fake clock's 0 ms timers and the broker move. */
  private async settleBus<T>(fn: () => Promise<T>): Promise<T> {
    let done = false,
      out: any,
      err: any;
    fn().then(
      (v) => {
        done = true;
        out = v;
      },
      (e) => {
        done = true;
        err = e;
      },
    );
    for (let i = 0; i < 200 && !done; i++) await this.clock.settle();
    if (!done)
      throw new Error("harness: a step did not finish (waiting on something that never comes?)");
    if (err) throw err;
    return out;
  }

  // ------------------------------------------------------------ services
  /** Starts services (in order), and lets everything settle. */
  async start(...specs: ServiceSpec[]) {
    for (const s of specs) {
      this.specs.push(s);
      await this.settleBus(() => this.host.startSpec(s));
    }
    await this.settle();
    return this;
  }
  instance(id: string): Instance {
    const i = this.host.instances.get(id);
    if (!i)
      throw new Error(
        `no service ${id} running here (${[...this.host.instances.keys()].join(", ")})`,
      );
    return i;
  }
  /** A service's state: the live object when it runs here, else its retained state. */
  state<K extends string>(id: K): Typed<StateOf<K>> {
    return this.host.instances.get(id)?.state ?? this.broker.get(`${this.root}/${id}/state`);
  }
  /** A service's store (as retained when it does not run here). */
  store(id: string): any {
    return this.host.instances.get(id)?.store ?? this.broker.get(`${this.root}/${id}/$store`);
  }
  /** The retained payload of any topic. */
  retained(topic: string) {
    return this.broker.get(topic);
  }

  // ------------------------------------------------------------ time
  async advance(d: number | string) {
    await this.clock.advance(parseDuration(d));
  }
  async advanceTo(when: string | number) {
    await this.clock.advanceTo(when);
  }
  async settle() {
    await this.clock.settle();
  }
  get now() {
    return this.clock.now;
  }

  // ------------------------------------------------------------ inputs
  /** A message from outside (a device, Zigbee2MQTT, Node-RED…): no x-id, like a foreign client. */
  async publish(topic: string, payload: any, opts: { retain?: boolean } = {}) {
    const body =
      payload === null || payload === undefined
        ? ""
        : typeof payload === "string"
          ? payload
          : JSON.stringify(payload);
    this.broker.publish(null, topic, Buffer.from(body), { retain: !!opts.retain, qos: 1 });
    await this.settle();
  }
  /** An event, as if `service` had emitted it. */
  async emit(service: string, event: string, payload: any = {}) {
    this.tester.publish(`${this.root}/${service}/event/${event}`, payload, { src: service });
    await this.settle();
  }
  /** Sets the retained state of a service that does not run here (sun, home…). Prefer t.fake(). */
  async setState(service: string, state: any) {
    const i = this.host.instances.get(service);
    if (i) {
      i.ctx.setState(state);
      i.flush();
    } else
      this.tester.publish(
        `${this.root}/${service}/state`,
        { ...(this.broker.get(`${this.root}/${service}/state`) || {}), ...state },
        { retain: true, src: service },
      );
    await this.settle();
  }
  /** Runs a command like a person or another service would: the value, or throws the error. */
  async call<K extends string, C extends string>(
    id: K,
    command: C,
    args: any = {},
    meta: { by?: string; via?: string; from?: string } = {},
  ): Promise<Typed<ReturnsOf<K, C>>> {
    const r = await this.callRaw(id, command, args, meta);
    if (!r?.ok) throw new Error(`${id}.${command}: ${r?.error ?? "no answer"}`);
    return r.value;
  }
  /** Same, but the raw answer { ok, value } or { ok: false, error }. */
  async callRaw(
    id: string,
    command: string,
    args: any = {},
    /** by, via: who asked first; from: the service that calls (meta.from), as if it called */
    meta: { by?: string; via?: string; from?: string } = {},
  ) {
    const props: Record<string, string> = {};
    if (meta.by) props["x-by"] = meta.by;
    if (meta.via) props["x-via"] = meta.via;
    let answer: Msg | null = null,
      err: any = null,
      done = false;
    this.tester
      .request(`${this.root}/${id}/cmd/${command}`, args, {
        props,
        timeoutMs: 60000,
        ...(meta.from ? { src: meta.from } : {}),
      })
      .then(
        (m) => {
          answer = m;
          done = true;
        },
        (e) => {
          err = e;
          done = true;
        },
      );
    // a command may wait on timers (a retry, a delay): let time run until it answers
    for (let i = 0; i < 600 && !done; i++) {
      await this.clock.settle();
      if (!done) await this.clock.advance(100);
    }
    if (err) throw err;
    if (!done) throw new Error(`${id}.${command}: no answer`);
    // what the command started (an event, a call, a timer due now) has happened too
    await this.settle();
    return (answer as any)!.payload;
  }
  /** Sends an HTTP request to the services' routes. */
  async request(method: string, path: string, body?: any, headers: Record<string, string> = {}) {
    const raw = Buffer.from(
      body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body),
    );
    const h = {
      ...(typeof body === "object" ? { "content-type": "application/json" } : {}),
      ...headers,
    };
    const r = await this.settleBus(() => handleRoute(this.host, method, path, h, raw));
    await this.settle();
    if (!r) throw new Error(`no route ${method} ${path}`);
    return r;
  }

  /** Changes a service's settings and returns once the new instance runs (or the change applied
   * live): its settings, as the command answers them. */
  async settings(id: string, patch: Record<string, any>) {
    const before = this.host.instances.get(id);
    const value = await this.call(id, "settings", patch);
    for (let i = 0; i < 100; i++) {
      const now = this.host.instances.get(id);
      if (now && now !== before && now.started) break;
      if (now === before && !before?.stopped && i > 2) break; // live, or nothing changed
      await this.clock.advance(10);
    }
    await this.settle();
    return value;
  }
  /** Stops a service cleanly (its onStop, its final state). */
  async stop(id: string) {
    const i = this.instance(id);
    await this.settleBus(() => i.stop());
    this.host.instances.delete(id);
    this.specs = this.specs.filter((s) => s.id !== id);
    await this.settle();
  }
  /** A new version of a service replaces the running one, as a saved file does with hot reload. */
  async reload(spec: ServiceSpec) {
    const old = this.host.instances.get(spec.id);
    if (old) {
      await this.settleBus(() => old.stop());
      this.host.instances.delete(spec.id);
    }
    this.specs = this.specs.filter((s) => s.id !== spec.id);
    await this.start(spec);
  }
  /** A service's description ($meta), as clients see it. */
  meta(id: string): any {
    return this.host.registry.get(id) ?? this.broker.get(`${this.root}/${id}/$meta`);
  }
  /** A service's health (turns, errors, watchdogs), as $health says it. */
  health(id: string): any {
    const i = this.instance(id);
    return { ...i.health, ...i.watchdogHealth() };
  }
  /** Lets time run (100 ms steps) until `check` holds; fails after `within` (default 1 min). */
  async until(check: () => any, within: number | string = "1m") {
    const end = Date.now() + parseDuration(within);
    for (;;) {
      await this.settle();
      if (await check()) return;
      if (Date.now() >= end)
        throw new Error(`t.until: not true within ${duration(parseDuration(within))}`);
      await this.clock.advance(100);
    }
  }
  /** Replaces obj[key] for this test: put back when the harness closes, whatever happens. */
  swap<O extends object, K extends keyof O>(obj: O, key: K, value: O[K]) {
    const had = Object.hasOwn(obj, key),
      before = obj[key];
    obj[key] = value;
    this.undo.push(() => {
      if (had) obj[key] = before;
      else delete obj[key];
    });
    return value;
  }
  /** Another system on MQTT: answers messages on `filter` (reply returns the payload to publish
   * on the topic it gives, or [topic, payload]; nothing: no answer). */
  get mqtt() {
    return {
      on: (filter: string, reply: (m: Msg) => [string, any] | null | undefined) => {
        const off = this.tester.subscribe(filter, (m) => {
          const r = reply(m);
          if (r) this.tester.publish(r[0], r[1], {});
        });
        this.undo.push(off);
        return off;
      },
    };
  }

  // ------------------------------------------------------------ outputs
  /** Messages published on the broker (oldest first), optionally matching an MQTT filter. */
  messages(filter = "#") {
    return this.broker.log
      .filter((m) => matches(filter, m.topic))
      .map((m) => {
        let payload: any = m.text;
        try {
          payload = m.text === "" ? null : JSON.parse(m.text);
        } catch {}
        return { topic: m.topic, payload, text: m.text, retain: m.retain, props: m.props };
      });
  }
  /** Payloads of a service's events (all, or one event). */
  events<K extends string, E extends string = "+">(
    service: K,
    event: E = "+" as E,
  ): Typed<E extends keyof EventsOf<K> ? EventsOf<K>[E] : any>[] {
    return this.messages(`${this.root}/${service}/event/${event}`).map((m) => m.payload);
  }
  /** Lines logged so far (when not verbose). */
  get logs() {
    return logBuffer.slice();
  }

  // ------------------------------------------------------------ what happened, readable
  /** Every message so far, one line each, oldest first: its number, the time (in the offset of
   * `at`), who sent it, the topic (without the root), the payload, and `← #n`: the message that
   * caused it (a timer points back to what armed it). Leaves out $meta, $status, $wiring,
   * $health, $sync and $runtime unless `all`. `filter`: an MQTT filter on the whole topic;
   * `last`: only the last n lines. `console.log(t.timeline())` while writing a test. */
  timeline(opts: { filter?: string; last?: number; all?: boolean } = {}): string {
    const shown = this.broker.log
      .map((m, i) =>
        (opts.all || !NOISE.test(m.topic)) && matches(opts.filter || "#", m.topic) ? i : -1,
      )
      .filter((i) => i >= 0);
    const index = this.index();
    return shown
      .slice(opts.last ? -opts.last : 0)
      .map((i) => this.line(i, index))
      .join("\n");
  }
  /** Why a service's state (or a topic) is what it is: its last message, then the one that
   * caused it, and so on (the live runtime's `ctl why`). Timeline lines, newest first. */
  why(target: string): string[] {
    const log = this.broker.log,
      index = this.index();
    const topic = log.some((m) => m.topic === `${this.root}/${target}/state`)
      ? `${this.root}/${target}/state`
      : target;
    const out: string[] = [];
    for (let i = log.findLastIndex((m) => m.topic === topic); i >= 0 && out.length < 30; ) {
      out.push(this.line(i, index));
      const c = log[i].props["x-cause"];
      i = c && index.has(c) && index.get(c)! < i ? index.get(c)! : -1;
    }
    return out;
  }
  /** Pending durable timers and schedules (`@name`) of the services running here, soonest first;
   * `at` and `in` in ms. */
  timers(service?: string): { service: string; name: string; at: number; in: number; data: any }[] {
    const out: { service: string; name: string; at: number; in: number; data: any }[] = [];
    for (const i of this.host.instances.values()) {
      if (service && i.id !== service) continue;
      for (const [name, t] of Object.entries<any>(i.store.$timers || {}))
        out.push({ service: i.id, name, at: t.at, in: t.at - Date.now(), data: t.data });
    }
    return out.sort((a, b) => a.at - b.at);
  }
  /** What a failing test prints: the time, the last messages, the pending timers. */
  dump(last = 30): string {
    const all = this.broker.log.filter((m) => !NOISE.test(m.topic)).length;
    const timers = this.timers().filter((x) => !x.name.startsWith("@"));
    return [
      `--- now ${this.clockText(Date.now())}; ${last < all ? `the last ${last} of ${all} messages (t.timeline() for all)` : `${all} messages`}`,
      this.timeline({ last }),
      ...(timers.length
        ? [
            "--- timers pending",
            ...timers.map(
              (x) =>
                `${x.service}.${x.name} at ${this.clockText(x.at)} (in ${duration(x.in)})${x.data == null ? "" : `  ${short(JSON.stringify(x.data), 80)}`}`,
            ),
          ]
        : []),
    ]
      .filter(Boolean)
      .join("\n");
  }
  private index() {
    const ix = new Map<string, number>(this.extIds);
    this.broker.log.forEach((m, i) => {
      if (m.props["x-id"]) ix.set(m.props["x-id"], i);
    });
    return ix;
  }
  private line(i: number, index: Map<string, number>) {
    const m = this.broker.log[i];
    const client = m.from.replace(/-[0-9a-f]{8}$/, ""); // tester-1a2b3c4d → tester
    const who =
      m.props["x-src"] ||
      m.props["x-by"] ||
      ({ tester: "test", broker: "outside", "runtime-test": "runtime" } as any)[client] ||
      client;
    const topic = (
      m.topic.startsWith(this.root + "/") ? m.topic.slice(this.root.length + 1) : m.topic
    ).replace(/^\$reply\/.*/, "$reply");
    const c = m.props["x-cause"] ? index.get(m.props["x-cause"]) : undefined;
    return `${`#${i + 1}`.padEnd(5)} ${this.clockText(m.at)}  ${who.padEnd(18)} ${topic}  ${m.text === "" ? "(empty)" : short(m.text, 160)}${c !== undefined && c < i ? `  ← #${c + 1}` : ""}`;
  }
  /** A time as the timeline shows it: 21:00:00.000 in the offset of `at`, +1d on later days. */
  clockText(at: number) {
    const day =
      Math.floor((at + this.offsetMs) / 864e5) - Math.floor((this.t0 + this.offsetMs) / 864e5);
    return `${day ? `+${day}d ` : ""}${new Date(at + this.offsetMs).toISOString().slice(11, 23)}`;
  }

  // ------------------------------------------------------------ fakes
  /** A stand-in service: state, and commands that record their calls. `commands` may give
   * handlers (args) => value; any other command name listed in `accepts` just records. */
  async fake(spec: {
    id: string;
    kind?: string;
    provides?: string[];
    state?: any;
    events?: Record<string, any>;
    commands?: Record<string, (args: any, ctx: any) => any>;
    accepts?: string[];
    /** Declared answer time of its commands (callers wait that long; default 10 s). */
    timeoutMs?: number;
    concurrent?: boolean;
    /** Every report published, also one equal to the last (a device that answers a read). */
    alwaysPublish?: boolean;
  }) {
    const rec = recorder();
    const commands: any = {};
    for (const name of new Set([...Object.keys(spec.commands || {}), ...(spec.accepts || [])])) {
      const fn = spec.commands?.[name];
      commands[name] = {
        doc: `fake ${name}`,
        args: { "*": { type: "any" } },
        timeoutMs: spec.timeoutMs,
        concurrent: spec.concurrent,
        run: async (ctx: any, args: any) => {
          const call: Call = { command: name, args, at: Date.now() };
          rec.calls.push(call);
          try {
            const result = fn ? await fn(args, ctx) : null;
            call.result = result;
            return result;
          } catch (e: any) {
            call.error = e?.message || String(e);
            throw e;
          }
        },
      };
    }
    await this.start({
      id: spec.id,
      kind: spec.kind || "fake",
      provides: spec.provides,
      state: spec.state || {},
      openState: true,
      ...(spec.alwaysPublish ? { alwaysPublish: true } : {}),
      events: spec.events,
      commands,
    });
    return Object.assign(rec, {
      id: spec.id,
      /** Changes its state, as if it reported something. */
      set: async (patch: any) => {
        const i = this.instance(spec.id);
        i.ctx.setState(patch);
        i.flush();
        await this.settle();
      },
      emit: async (event: string, payload: any = {}) => {
        this.instance(spec.id).ctx.emit(event, payload);
        await this.settle();
      },
    });
  }

  /** A Zigbee device like z2m provides (device/<name>): `set` records the call and, like a real
   * bulb, reports the new state (echo: false to stop that; delayMs to answer later). */
  async device(
    name: string,
    state: any = {},
    opts: { provides?: string[]; echo?: boolean; delayMs?: number; fail?: boolean } = {},
  ) {
    let failing = !!opts.fail,
      silent = opts.echo === false;
    const d = await this.fake({
      id: `device/${name}`,
      kind: "device",
      provides: ["device", ...(opts.provides || [])],
      state: { available: true, ...state },
      alwaysPublish: true,
      commands: {
        set: (args, ctx) => {
          if (failing) throw new Error(`${name} does not answer`);
          if (!silent) {
            const apply = () => {
              const p = { ...args };
              if (p.state === "TOGGLE") p.state = ctx.state.state === "ON" ? "OFF" : "ON";
              ctx.setState(p);
            };
            if (opts.delayMs) setTimeout(apply, opts.delayMs);
            else apply();
          }
          return { sent: args };
        },
        // like z2m's /get: the device reports its state again
        get: (_args, ctx) => {
          if (!silent && !failing) ctx.setState({ ...ctx.state });
          return { sent: {} };
        },
      },
    });
    return Object.assign(d, {
      /** The device stops (or starts again) answering `set`. */
      failing(on = true) {
        failing = on;
      },
      /** The device takes orders but reports nothing (a lost report), or reports again. */
      silent(on = true) {
        silent = on;
      },
      /** Its last `set` arguments. */
      lastSet() {
        return d.last("set");
      },
    });
  }

  /** A notifier and chat (like the house chat) built from the contracts: records what is sent
   * (send, edit, delete, answer, file, register). `failing()` makes it refuse (every call, or the
   * ones a function picks by their arguments), `delay(ms)` makes it slow; `press`, `command`,
   * `message` and `voice` act as a person in the chat. */
  async notifier(id = "telegram") {
    type Refuse = (args: any, command: string) => boolean | string | null | undefined;
    const down = `${id} does not answer`;
    let n = 100,
      failing: Refuse | null = null,
      delayMs = 0;
    const answer = (command: string, value: (a: any) => any) => async (a: any) => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const why = failing?.(a, command);
      if (why) throw new Error(why === true ? down : why);
      return value(a);
    };
    const contract = (c: string) =>
      Object.fromEntries(Object.entries(CONTRACTS[c].events || {}).map(([k, v]) => [k, v]));
    const f = await this.fake({
      id,
      kind: "integration",
      provides: ["notifier", "chat"],
      events: {
        ...contract("notifier"),
        ...contract("chat"),
        voice: "a voice message",
      },
      commands: {
        send: answer("send", (a) => ({ message_id: ++n, chat: a.chat ?? "house" })),
        edit: answer("edit", () => ({ ok: true })),
        delete: answer("delete", () => ({ ok: true })),
        answer: answer("answer", () => ({ ok: true })),
        file: answer("file", (a) => ({ message_id: ++n, chat: a.chat ?? "house" })),
        register: answer("register", () => ({ ok: true })),
      },
    });
    const self = this;
    return Object.assign(f, {
      /** Its commands fail (with this reason) until failing(false). A function fails only the
       * calls it picks, by their arguments and the command's name: the sends to one chat
       * (`(a) => a.chat === "owner"`), only the edits (`(_a, command) => command === "edit"`); it
       * answers true, or the reason. */
      failing(on: boolean | string | Refuse = true) {
        failing =
          on === false ? null : typeof on === "function" ? on : () => (on === true ? down : on);
      },
      /** Every answer takes this long. */
      delay(ms: number | string) {
        delayMs = parseDuration(ms);
      },
      /** The texts sent, oldest first. */
      texts(): string[] {
        return f.of("send").map((a: any) => a.text);
      },
      /** A person presses a button whose data is "<service>:<payload>": the service's $button
       * runs, as the chat service would route it; answers what it returns. */
      async press(data: string, extra: Record<string, any> = {}) {
        const i = data.indexOf(":");
        const service = data.slice(0, i),
          rest = data.slice(i + 1);
        const value = await self.call(
          service,
          "$button",
          { data: rest, chat: "owner", from: "owner", via: id, ...extra },
          { by: extra.by ?? "owner", via: id },
        );
        await f.emit("callback", { data, chat: "owner", from: "owner", ...extra });
        return value;
      },
      /** A person types "/command args": the service that declares it answers (its $chat). */
      async command(line: string, extra: Record<string, any> = {}) {
        const m = /^\/(\S+)\s*(.*)$/s.exec(line.trim());
        if (!m) throw new Error(`not a command: ${line}`);
        const [, command, args] = m;
        const owner = [...self.host.registry.values()].find(
          (x: any) => x?.chat?.commands?.[command],
        );
        await f.emit("command", {
          command,
          args,
          text: line,
          chat: "owner",
          from: "owner",
          ...extra,
        });
        if (!owner) return undefined;
        return self.call(
          owner.id,
          "$chat",
          { command, args, text: line, chat: "owner", from: "owner", via: id, ...extra },
          { by: extra.by ?? "owner", via: id },
        );
      },
      /** A person writes a message. */
      async message(text: string, extra: Record<string, any> = {}) {
        await f.emit("message", { text, chat: "owner", from: "owner", ...extra });
      },
      /** A person sends a voice message (its text, as transcribed). */
      async voice(text: string, extra: Record<string, any> = {}) {
        await f.emit("voice", { text, chat: "owner", from: "owner", ...extra });
      },
    });
  }

  // ------------------------------------------------------------ crashes
  /** The runtime dies (kill -9) and starts again with the same services: what was not on the
   * broker is lost, retained state and durable timers come back. `downFor`: time it stays down. */
  async restart(opts: { downFor?: number | string; services?: ServiceSpec[] } = {}) {
    for (const i of this.host.instances.values()) i.kill();
    clearTimeout(this.host.typesDue);
    this.host.killWills();
    this.bus.client.kill();
    await this.settle();
    if (opts.downFor) await this.advance(opts.downFor);
    const specs = opts.services || this.specs;
    this.specs = [];
    await this.boot();
    await this.start(...specs);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.undo.splice(0).reverse()) {
      try {
        fn();
      } catch {}
    }
    for (const i of this.host?.instances.values() || []) i.kill();
    this.host?.endWills();
    this.clock.uninstall();
    this.broker.close();
    active = active.filter((h) => h !== this);
  }
}

/** A fresh, isolated world: in-memory broker, fake clock (started at opts.at), one runtime. */
export async function harness(opts: HarnessOptions = {}): Promise<Harness> {
  for (const h of active) await h.close(); // one at a time: the clock is global
  const h = new Harness(opts);
  active.push(h);
  if (!opts.verbose)
    logConfig.write = (line) => {
      logBuffer.push(line);
    };
  await h.boot();
  if (opts.services?.length) await h.start(...opts.services);
  return h;
}

// ---------------------------------------------------------------- a tiny runner
type TestDef = { name: string; fn: () => any; file: string; only?: boolean; skip?: boolean };
const tests: TestDef[] = [];
let currentFile = "";
export function test(name: string, fn: () => any) {
  tests.push({ name, fn, file: currentFile });
}
test.only = (name: string, fn: () => any) => {
  tests.push({ name, fn, file: currentFile, only: true });
};
test.skip = (name: string, fn: () => any) => {
  tests.push({ name, fn, file: currentFile, skip: true });
};

/** Imports test files and runs their tests (only those whose name contains `filter`). */
export async function runTests(
  files: string[],
  filter?: string,
): Promise<{ passed: number; failed: number; skipped: number }> {
  const { pathToFileURL } = await import("node:url");
  const { relative } = await import("node:path");
  for (const f of files) {
    currentFile = f;
    await import(pathToFileURL(f).href);
  }
  const anyOnly = tests.some((t) => t.only);
  let passed = 0,
    failed = 0,
    skipped = 0;
  const print = (l: string) => process.stdout.write(l + "\n");
  let lastFile = "";
  for (const t of tests) {
    if (t.skip || (anyOnly && !t.only) || (filter && !t.name.includes(filter))) {
      skipped++;
      continue;
    }
    if (t.file !== lastFile) {
      print(`\n${relative(process.cwd(), t.file)}`);
      lastFile = t.file;
    }
    logBuffer = [];
    if (process.env.TEST_TRACE) print(`  … ${t.name}`);
    const t0 = realTimers.perfNow();
    let timer: any;
    try {
      // real time: a test that waits on something that never happens fails instead of hanging
      await Promise.race([
        Promise.resolve().then(t.fn),
        new Promise((_, rej) => {
          timer = realTimers.setTimeout(
            () =>
              rej(
                new Error(
                  "test took more than 20 s of real time (waiting on something that never comes?)",
                ),
              ),
            20000,
          );
        }),
      ]);
      passed++;
      print(`  ✔ ${t.name} (${(realTimers.perfNow() - t0).toFixed(0)} ms)`);
    } catch (e: any) {
      failed++;
      print(
        `  ✘ ${t.name}\n${String(e?.stack || e)
          .split("\n")
          .slice(0, 12)
          .map((l) => "      " + l)
          .join("\n")}`,
      );
      // what happened before it failed: the last messages with their causes, the pending timers
      const n = process.env.TEST_TIMELINE ?? "30";
      if (n !== "0")
        for (const h of active)
          if (!h.closed && h.host)
            print(
              h
                .dump(n === "all" ? Infinity : +n || 30)
                .split("\n")
                .map((l) => "      " + l)
                .join("\n"),
            );
      // log times like the timeline's (the test's offset), every line of an entry indented
      const h = active.find((x) => !x.closed);
      const when = (l: string) =>
        h
          ? l.replace(
              /^(\d{4}-\d\d-\d\dT[\d:.]+Z) /,
              (_m, iso) => `${h.clockText(Date.parse(iso))} `,
            )
          : l;
      if (logBuffer.length)
        print(
          `      --- log (last 40 entries)\n${logBuffer
            .slice(-40)
            .map(when)
            .join("\n")
            .split("\n")
            .map((l) => "      " + l)
            .join("\n")}`,
        );
    } finally {
      realTimers.clearTimeout(timer);
      for (const h of active.slice()) await h.close();
      logConfig.write = (line) => console.log(line);
    }
  }
  return { passed, failed, skipped };
}

/** What t.fake() answers: a recorder of its calls, set() and emit(). */
export type Fake = Awaited<ReturnType<Harness["fake"]>>;
/** What t.device() answers. */
export type Device = Awaited<ReturnType<Harness["device"]>>;
/** What t.notifier() answers. */
export type Notifier = Awaited<ReturnType<Harness["notifier"]>>;
