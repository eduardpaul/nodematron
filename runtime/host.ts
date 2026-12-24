// Service host: the API services are written against (defineService, Ctx) and the Host that
// runs them on the bus (instance.ts runs one service).
//
// A service is a plain object (see defineService). Its state and private store live in MQTT
// as retained messages, so a restart (or another runtime) picks them up: there is no
// database. Handlers of one service run one at a time (an actor), in the order the messages
// arrive.

import { createHash } from "node:crypto";
import {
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
import type { Bus, Msg, WillHolder } from "./bus.ts";
import { dryRun, type HttpClient, type HttpRequest, type HttpResponse, network } from "./http.ts";
import { Instance } from "./instance.ts";
import { logger } from "./log.ts";
import type { Observable as Obs } from "./rx.ts";
import { generateTypes, type Schema, type TypeSpec } from "./schema.ts";
import { secret as readSecret } from "./secrets.ts";
import { dryTransports, network as netTransports, type Transports } from "./transports.ts";

export type { Msg } from "./bus.ts";
export { CallError, type CallErrorCode, CodedError, errorText } from "./errors.ts";
export type { FilePart, HttpRequest, HttpResponse } from "./http.ts";
export { Instance } from "./instance.ts";
export type { Schema, TypeSpec } from "./schema.ts";
export type { UdpSocket, WsConn, WsOptions } from "./transports.ts";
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
export type ArgsOf<K, C> = C extends keyof CommandsOf<K>
  ? CommandsOf<K>[C] extends { args: infer A }
    ? A
    : any
  : any;
export type ReturnsOf<K, C> = C extends keyof CommandsOf<K>
  ? CommandsOf<K>[C] extends { returns: infer R }
    ? R
    : any
  : any;
/** Options of one call: on whose behalf (a person, through which surface), and how long to wait. */
export type CallOptions = { by?: string; via?: string; timeoutMs?: number };
type ArgsParam<A> = {} extends A ? [args?: A, opts?: CallOptions] : [args: A, opts?: CallOptions];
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
              : T extends { type: "union"; variants: infer V }
                ? Variant<V>
                : T extends { type: "object"; props: infer P }
                  ? DataOf<P>
                  : T extends { type: "object"; of: infer O }
                    ? Record<string, FromSpec<O>>
                    : T extends { type: "object" }
                      ? Record<string, any>
                      : any;
type Variant<V> = V extends readonly (infer X)[] ? FromSpec<X> : any;
export type FromSpec<T> = T extends { nullable: true } ? Base<T> | null : Base<T>;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
type Given<T> = T extends { required: true }
  ? true
  : T extends { default: {} | null }
    ? true
    : false;
/** A command's arguments as its run() gets them: required ones and those with a default are there. */
export type ArgsFromSpec<A> = Simplify<
  {
    [K in keyof A as K extends "*" ? never : Given<A[K]> extends true ? K : never]: FromSpec<A[K]>;
  } & {
    [K in keyof A as K extends "*" ? never : Given<A[K]> extends true ? never : K]?: FromSpec<A[K]>;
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
 * default (or with null) it is null until someone sets it.
 * - `live: true`: a change applies without a restart (ctx.settings changes, onSettings is called).
 * - `fromHome: "quiet.from"`: while nobody has set it, its value is that field of the built-in
 *   `home` service's state (the house's facts, set once), else its default. */
export type SettingSpec = TypeSpec & {
  doc: string;
  default?: any;
  live?: boolean;
  fromHome?: string;
};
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

/** A durable timer's handler (armed with ctx.timer), or a timer that says when it is due: after
 * every turn the runtime asks due() and arms, moves or cancels it (null: not due). run should
 * change what due() answers: the time it fired for is not armed again. */
export type TimerSpec<X> =
  | ((ctx: X, data: any, key?: string) => any)
  | {
      due: (ctx: X) => number | null | undefined | false;
      run: (ctx: X) => any;
      doc?: string;
    };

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

/** How work that ran outside a turn ended (ctx.background). */
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: any };

/** A loop the runtime runs for a service (ctx.loop): one round at a time, never overlapping. */
export type LoopOptions<T = any> = {
  /** Time from the end of one round to the start of the next (ms), or a function of the last
   * round's value: adaptive polling. */
  every: number | ((value: T | undefined) => number);
  /** The round's I/O, outside the service's turn (a request, a read): its value goes to run().
   * The signal aborts when the service stops. */
  work?: (signal: AbortSignal) => Promise<T> | T;
  /** In the service's turn, with work()'s value (or alone, without work). */
  run?: (value: T) => any;
  /** After a failed round: wait `min` (default: every, at least 1 s), doubling up to `max`
   * (default 5 min). false: always `every`. */
  backoff?: { min?: number; max?: number } | false;
  /** A watchdog (declared in `watchdogs` with staleMs) to beat when the loop starts and after each
   * good round. */
  beat?: string;
  /** Beat after every round, failed ones too: a loop that keeps trying (and backing off) is alive;
   * only one that stopped running trips the watchdog. */
  beatAlways?: boolean;
  /** In the service's turn, after a failed round (the error's text, failures in a row): say it in
   * the state. An error thrown with `retryAfterMs` (a Retry-After, a 409) makes the next round wait
   * at least that long. */
  failed?: (error: string, failures: number) => any;
  /** First round at once (default), or after `every`. */
  now?: boolean;
};
export type LoopHandle = {
  /** The next round now (or right after the one running): a refresh asked for. */
  now(): void;
  /** The next round in `ms` instead of when it was planned (earlier or later); while a round
   * runs, the plan after it stands. */
  in(ms: number): void;
  stop(): void;
  /** Failed rounds in a row. */
  readonly failures: number;
  /** The last failure's text, until a round succeeds. */
  readonly error: string | null;
};

/** A connection the runtime keeps up for a service (ctx.link): connect, reconnect with backoff,
 * say an error once, close politely on stop. */
export type LinkOptions<C = any> = {
  /** Opens the connection (outside the turn); throws when it cannot. Aborted on stop or timeout. */
  connect: (signal: AbortSignal) => Promise<C>;
  /** How the connection says it dropped: call `drop(reason)` (an "close" event, an error). */
  watch?: (conn: C, drop: (reason?: string) => void) => void;
  /** A sign of life every checkEveryMs (a ping, a read): throws or answers false when dead. */
  check?: (conn: C) => any;
  checkEveryMs?: number;
  /** Closes it politely (on stop, or when it is dropped). The runtime waits Host.stopDeadlineMs. */
  close?: (conn: C) => any;
  /** connect() longer than this fails (default 15 s). */
  timeoutMs?: number;
  /** Before trying again: min (default 5 s) doubling to max (default 5 min). */
  backoff?: { min?: number; max?: number };
  /** In a dry run the link stays down unless true (a session may change the device). */
  dryRun?: boolean;
  /** In the service's turn, when it comes up / goes down. */
  up?: (conn: C) => any;
  down?: (reason: string) => any;
  /** Writes `connected` and `error` into the state (default true; false: neither; or other
   * field names, false for one it does not write). */
  state?: boolean | { connected?: string | false; error?: string | false };
  /** Failures that are expected (a TV that is off): logged quietly, not as warnings. True for
   * all, or a test of the error's text. */
  quiet?: boolean | ((error: string) => boolean);
};
export type Link<C = any> = {
  readonly current: C | null;
  readonly up: boolean;
  readonly error: string | null;
  /** The connection, or throws "<name>: not connected (reason)". */
  require(): C;
  /** It dropped: close it and connect again (with backoff). */
  drop(reason?: string): void;
  /** Down and waiting to try again (a device just woken up): try at once, backoff afresh. */
  now(): void;
};

/** One sent notice: where it went (plain data: keep it in the store to edit it later). */
export type Sent = {
  sent: { service: string; chat: any; message_id: any }[];
  failed: { service: string; error: string }[];
  /** Kept in the outbox to be tried again (notify with `durable`). */
  queued?: boolean;
  [k: string]: any;
};
export type NotifyOptions = {
  /** Who is told: "owner", "house" (the default of the notifier), or a chat id. */
  to?: string | number;
  /** Which notifiers (service ids; default: every service that provides "notifier"). */
  via?: string[] | undefined;
  /** What only one notifier takes, by its service id: merged over the rest for that one alone
   * (`per: { push: { kind: "alarm", open: "/camera" } }`), so one call still reaches them all. */
  per?: Record<string, Record<string, any>>;
  buttons?: any[];
  photo?: string;
  silent?: boolean;
  /** Kept and tried again (backoff, across restarts) until `deadlineMs` when it fails; `key`
   * replaces a queued notice with the same key. */
  durable?: { key?: string; deadlineMs?: number };
  [k: string]: any;
};

/** What a service sees. S: its state, St: its store, Ev: its events' payloads, Se: its settings,
 * L: its memory per instance (`local`). */
export interface Ctx<
  S = any,
  St = any,
  Ev = Record<string, any>,
  Se = Record<string, any>,
  L = any,
> {
  readonly id: string;
  readonly root: string;
  /** Memory of this instance (the spec's `local()`): gone on restart, reload or settings change. */
  readonly local: L;
  /** Aborted when the service stops (restart, reload, settings): for loops and requests. */
  readonly signal: AbortSignal;
  /** False once the service has stopped. */
  readonly alive: boolean;
  /** Runs `work` outside the turn; `then` gets its outcome in a turn of its own (not if the
   * service stopped meanwhile). */
  background<T>(work: Promise<T> | (() => Promise<T> | T), then?: (r: Outcome<T>) => any): void;
  /** A pause outside the turn; false if the service stopped meanwhile. */
  sleep(ms: number): Promise<boolean>;
  /** A loop the runtime runs: rounds never overlap, I/O outside the turn, backoff on failure. */
  loop<T = any>(name: string, opts: LoopOptions<T>): LoopHandle;
  /** A connection the runtime keeps up (see LinkOptions). */
  link<C = any>(name: string, opts: LinkOptions<C>): Link<C>;
  /** Another service's current state, without waiting (null until known): the first use starts
   * keeping it fresh. "mqtt:<topic>" for a foreign retained topic. */
  latest<K extends ServiceId>(service: K): StateOf<K> | null;
  latest(topic: `mqtt:${string}`): any;
  /** Waits until another service's state satisfies `predicate` (its current state counts), up to
   * `ms`; the state. Does not hold the turn: the service's other handlers run meanwhile. Throws
   * (code "timeout") when it does not happen. */
  until<K extends ServiceId>(
    service: K,
    predicate: (state: StateOf<K>) => boolean,
    ms: number,
  ): Promise<StateOf<K>>;
  /** A file for other programs (a picture, a clip), served by the runtime for ttlMs (default
   * 10 min): its URL (local, or PUBLIC_URL's with `public`). */
  blob(
    data: Buffer | Uint8Array | string,
    opts?: { type?: string; ttlMs?: number; public?: boolean; name?: string },
  ): string;
  /** A URL on this runtime's HTTP server: local (http://127.0.0.1:<port>), or PUBLIC_URL's. */
  url(path: string, opts?: { public?: boolean }): string;
  /** Raw transports the runtime owns: closed on stop, silent in a dry run, faked in tests. */
  udp(): import("./transports.ts").UdpSocket;
  ws(url: string, opts?: import("./transports.ts").WsOptions): import("./transports.ts").WsConn;
  /** Changes or removes a notice sent with notify, and answers a pressed button. A notifier
   * without the command (they are optional in its contract) is left alone; one that fails is a
   * warning. */
  notices: {
    edit(sent: Sent, patch: { text?: string; buttons?: any[] }): Promise<void>;
    delete(sent: Sent): Promise<void>;
    /** Answers a button press (the short text shown to who pressed it) through the chat it came
     * from (`press.via`, a chat service's id; without it, every chat that answers presses); a
     * press without a callback_id is not answered. */
    answer(press: { callback_id?: any; via?: string }, text?: string): Promise<void>;
  };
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
  /** Simple form of states$: fn(state, id). changesOnly: not the current state, only changes.
   * fields: only when one of these fields changed (a device that reports its link quality every
   * minute does not call fn for each report); with changesOnly, the current state is what the
   * first change is measured against, so the replay at a start is no change either. */
  watch<P extends Pattern>(
    pattern: P,
    fn: (state: Each<P>["state"], id: Each<P>["id"]) => any,
    opts?: {
      changesOnly?: boolean;
      fields?: readonly (keyof NonNullable<Each<P>["state"]> & string)[];
    },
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
  /** A durable timer: survives restarts (in $store). Its handler is `timers[name]`. With a key,
   * one timer per key (a notice, a device): the handler gets it as its third argument. */
  timer(name: string, key?: string | number): Timer;
  /** A plain interval while the service runs (not durable: use timers or schedules for that). */
  every(ms: number, fn: () => any): void;
  /** Every service's $meta, or the ones that provide a contract. */
  services(contract?: string): any[];
  /** A message to people, through every service that provides "notifier" (or `via`): to the
   * owner or the house. Answers where it went (keep it to edit it); throws only when every
   * notifier failed and it is not `durable`. */
  notify(text: string, opts?: NotifyOptions): Promise<Sent>;
  /** Starts this service again once the current turn is over: from `onSettings`, for a setting
   * that needs it beside live ones. */
  restart(): void;
  /** Starts a child service (an integration's devices): stopped with its parent. */
  provide(spec: ServiceSpec): Promise<void>;
  /** Stops a child it provided, for good: no longer advertised ($meta and $status cleared). */
  unprovide(id: string): Promise<void>;
  /** The children it provides, as a whole list (a device list, a setting): new ones start, running
   * ones stay, and the ones no longer listed (also from before a restart) stop being advertised.
   * One that does not start is in `failed`, and is tried again by the next call. */
  provideAll(specs: ServiceSpec[]): Promise<{ failed: { id: string; error: string }[] }>;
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

/** What a command is for, so surfaces (a chat, a panel, an LLM's tools) can tell:
 * - action: does something people ask for (the default);
 * - query: only answers (safe to try);
 * - config: changes how the service works (settings-like: owners);
 * - internal: for other services and apps, not people. */
export type CommandKind = "action" | "query" | "config" | "internal";
export type CommandSpec = {
  doc: string;
  args?: Schema;
  returns?: TypeSpec;
  kind?: CommandKind;
  /** Asked before it runs, by surfaces that run it for people: "Factory reset the thermostat?". */
  confirm?: string;
  /** For language models: when to use it, beyond `doc` (which people read). */
  hint?: string;
  /** Also offered as an HTTP route ("POST /push/press"): the JSON body (and query) are its
   * arguments, validated; the answer is its value (400 invalid, 500 failed, or the error's status). */
  route?: string;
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
/** An HTTP route with checks: the body and query validated, a size limit before it is read. */
export type RouteSpec<Cx = any> = {
  body?: Schema;
  query?: Schema;
  /** Largest body read (default 1 MB); a larger one is refused with 413 before it is read. */
  maxBytes?: number;
  run: (ctx: Cx, req: HttpIn) => HttpOut | Promise<HttpOut>;
};
export type RouteDef<Cx = any> =
  ((ctx: Cx, req: HttpIn) => HttpOut | Promise<HttpOut>) | RouteSpec<Cx>;

/** What a service needs to work: without them it stays idle (no setup, timers or routes), sets
 * state.error, says why once, and refuses its commands (all but `settings`) with the reason. */
export type Requires = { settings?: string[]; secrets?: string[] };

/** A service, as the runtime keeps it (untyped). */
export type ServiceSpec = {
  id: string;
  kind?: string;
  title?: string;
  doc?: string;
  provides?: string[];
  state?: Record<string, any>;
  store?: Record<string, any>;
  /** Memory per instance: ctx.local (fresh on each start; not on the broker). */
  local?: () => any;
  /** State fields that only hold while the service runs (a link's `connected`): set to these
   * values when it stops and before it starts, so a crash does not leave them retained. */
  volatile?: Record<string, any>;
  /** Publish every setState, also when nothing changed (a device mirror: a report is news). */
  alwaysPublish?: boolean;
  requires?: Requires;
  /** The store's shape version; an older retained store goes through migrate() at start. */
  storeVersion?: number;
  migrate?: (store: any, from: number) => any;
  /** Rules across settings: a text (what is wrong) refuses the change. */
  validateSettings?: (settings: any) => string | boolean | null | undefined;
  /** State fields whose changes are emitted as `changed { field, value, before }` events. */
  changes?: string[];
  /** One line for people about the state ("On until 21:05"): published as $summary. */
  summary?: (state: any) => string;
  /** Types of state fields whose default says too little (null, {}, []). */
  types?: Schema;
  /** The state may carry fields not listed (a device mirrors what it reports). */
  openState?: boolean;
  commands?: Record<string, CommandSpec>;
  events?: Record<string, EventDef>;
  timers?: Record<string, TimerSpec<any>>;
  schedules?: Record<string, ScheduleSpec>;
  /** HTTP routes on the runtime's server: "POST /hooks/build": (ctx, req) => answer, or a
   * RouteSpec with checks. */
  routes?: Record<string, RouteDef>;
  /** Configuration set in the app, typed, with defaults: ctx.settings; a `settings` command. */
  settings?: Record<string, SettingSpec>;
  /** Called after settings changed (names of the changed ones); without it, the service restarts. */
  onSettings?: (ctx: any, changed: string[]) => any;
  /** Links the runtime watches and recovers (a poll that went deaf, a session that hangs). */
  watchdogs?: Record<string, WatchdogSpec>;
  setup?: (ctx: any) => any;
  stop?: (ctx: any) => any;
};

type C<S, St, Ty, E, Se = {}, L = {}> = Ctx<WithTypes<S, Ty>, St, PayloadsOf<E>, SettingsOf<Se>, L>;
type Field<D, K extends string> = K extends keyof D ? Exclude<D[K], undefined> : {};
type LocalOf<D> = "local" extends keyof D
  ? Exclude<D["local" & keyof D], undefined> extends () => infer L
    ? L
    : {}
  : {};
type DeclCtx<D> = C<
  Field<D, "state">,
  Field<D, "store">,
  Field<D, "types">,
  Field<D, "events">,
  Field<D, "settings">,
  LocalOf<D>
>;
/** The ctx type a service's helpers take, from its declarations (constants), so a helper outside
 * defineService sees typed state, store, settings and local:
 *   const state = { on: false }; const settings = { … } as const;
 *   type C = CtxOf<{ state: typeof state; settings: typeof settings }>;
 * A helper in another file can also take CtxOf<typeof theService>. */
export type CtxOf<D> = D extends { readonly __ctx?: infer X }
  ? [Exclude<X, undefined>] extends [never]
    ? DeclCtx<D>
    : Exclude<X, undefined>
  : DeclCtx<D>;
/** Declares a service; types its ctx from its state, store, `types` and events, and each
 * command's arguments from their specs. */
export function defineService<
  S extends Record<string, any> = {},
  St extends Record<string, any> = {},
  const Ty extends Schema = {},
  const A extends Record<string, Schema> = {},
  const E extends Record<string, EventDef> = {},
  const Se extends Record<string, SettingSpec> = {},
  L = {},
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
  local?: () => L;
  volatile?: Partial<S>;
  alwaysPublish?: boolean;
  requires?: { settings?: (keyof Se & string)[]; secrets?: string[] };
  storeVersion?: number;
  migrate?: (store: any, from: number) => St | Record<string, any>;
  validateSettings?: (settings: SettingsOf<Se>) => string | boolean | null | undefined;
  changes?: (keyof S & string)[] | string[];
  summary?: (state: WithTypes<S, Ty>) => string;
  events?: E;
  settings?: Se;
  onSettings?: (ctx: C<S, St, Ty, E, Se, L>, changed: (keyof Se & string)[]) => any;
  watchdogs?: Record<string, WatchdogSpec<C<S, St, Ty, E, Se, L>>>;
  commands?: {
    [K in keyof A]: {
      doc: string;
      args?: A[K];
      returns?: TypeSpec;
      timeoutMs?: number;
      access?: "household" | "owner";
      concurrent?: boolean;
      kind?: CommandKind;
      confirm?: string;
      hint?: string;
      route?: string;
      run: (
        ctx: C<S, St, Ty, E, Se, L>,
        args: ArgsFromSpec<A[K]>,
        meta: { by?: string; via?: string; from?: string },
      ) => any;
    };
  };
  timers?: Record<string, TimerSpec<C<S, St, Ty, E, Se, L>>>;
  schedules?: Record<
    string,
    {
      cron: string;
      doc?: string;
      catchUp?: boolean;
      run: (ctx: C<S, St, Ty, E, Se, L>) => any;
    }
  >;
  routes?: Record<string, RouteDef<C<S, St, Ty, E, Se, L>>>;
  setup?: (ctx: C<S, St, Ty, E, Se, L>) => any;
  stop?: (ctx: C<S, St, Ty, E, Se, L>) => any;
}): ServiceSpec & { readonly __ctx?: C<S, St, Ty, E, Se, L> } {
  return spec as ServiceSpec;
}

// Writes the generated types to `out` if they changed; true when written.
export function writeTypes(metas: any[], out: string): boolean {
  // runtimes are processes, not services to write code against: their id (runtime/<RUNTIME_ID>)
  // depends on who runs, so the file would change with it (a dev runtime vs `gen-types`).
  // The module is the framework's package name (runtime/pin.ts), wherever the directory is: the
  // file the services import (an older ../runtime/host.ts is that same file).
  const text = generateTypes(
    metas.filter((m) => m?.kind !== "runtime"),
    "nodematron",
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
  /** UDP and WebSocket (ctx.udp, ctx.ws). */
  transports: Transports;
};

/** Files a service hands out by URL (ctx.blob): kept in memory for a while, served at /_blob/<key>. */
export class Blobs {
  private items = new Map<string, { data: Uint8Array; type: string; until: number }>();
  /** At most this many bytes in all: the oldest go first. */
  maxBytes = 64 * 1024 * 1024;
  put(data: any, opts: { type?: string; ttlMs?: number } = {}): string {
    const bytes =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof Uint8Array
          ? data
          : new Uint8Array(data);
    const key = crypto.randomUUID().replace(/-/g, "");
    this.sweep();
    this.items.set(key, {
      data: bytes,
      type:
        opts.type ||
        (typeof data === "string" ? "text/plain; charset=utf-8" : "application/octet-stream"),
      until: Date.now() + (opts.ttlMs ?? 3600 * 1000),
    });
    let total = 0;
    for (const v of this.items.values()) total += v.data.byteLength;
    for (const k of this.items.keys()) {
      if (total <= this.maxBytes || k === key) break;
      total -= this.items.get(k)!.data.byteLength;
      this.items.delete(k);
    }
    return key;
  }
  get(key: string) {
    const b = this.items.get(key);
    if (!b) return null;
    if (b.until < Date.now()) {
      this.items.delete(key);
      return null;
    }
    return b;
  }
  private sweep() {
    const now = Date.now();
    for (const [k, v] of this.items) if (v.until < now) this.items.delete(k);
  }
}

const log = logger("host");

/** A service file: top-level .ts/.js, not hidden (.x), not private (_x), not a test (x.test.ts). */
export const isServiceFile = (name: string) =>
  /\.(ts|js)$/.test(name) &&
  !name.startsWith(".") &&
  !name.startsWith("_") &&
  !/\.test\.(ts|js)$/.test(name) &&
  !name.endsWith(".d.ts");

/** What hot reload does when a file under the services directory changes: reload its service, reload
 * the services that import it (a helper), or nothing. Nothing for tests, hidden files, generated
 * types (.d.ts), installed packages (node_modules), scripts in tools/ and the directory's
 * package.json, lockfiles and tsconfig.json. */
export function watchAction(dir: string, file: string): "reload" | "helper" | "ignore" {
  const rel = relative(resolve(dir), resolve(file)).split(sep);
  const base = rel[rel.length - 1]!;
  if (rel[0] === ".." || rel.some((p) => p.startsWith(".") || p === "node_modules"))
    return "ignore";
  // scripts run by hand (a pairing tool): not loaded, not watched
  if (rel.length > 1 && rel[0] === "tools") return "ignore";
  if (!/\.(ts|js|json)$/.test(base) || /\.test\.(ts|js)$/.test(base) || base.endsWith(".d.ts"))
    return "ignore";
  if (rel.length === 1 && /^(package(-lock)?|tsconfig|jsconfig)\.json$/.test(base)) return "ignore";
  return rel.length === 1 && isServiceFile(base) ? "reload" : "helper";
}

// ---------------------------------------------------------------------------------------------
// Hot reload of helpers. A module is cached by its path for the life of the process, so a service
// file is imported from a copy, and every helper it imports from the services directory (lib/x.ts,
// _x.ts) from a copy named after its content and its own helpers' (.x.<hash>.ts, next to it so
// its imports resolve as the original's). A helper that did not change keeps its name: one module,
// shared. A changed helper gets a new name: the services that import it, directly or through
// another helper, reload with the new code; the others keep running untouched.
const IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']+)\2/g;
const TAG = /^\..+\.[0-9a-f]{12}\.(ts|js|mts|mjs)$/;

/** The files a module imports by a relative path, resolved. */
export function relativeImports(file: string, text = readFileSync(file, "utf8")): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(IMPORT)) out.push(resolve(dirname(file), m[3]!));
  return out;
}

/** The helpers of the services directory a file uses, directly or through others. */
export function helpersOf(dir: string, file: string): Set<string> {
  const root = resolve(dir),
    seen = new Set<string>();
  const inside = (f: string) =>
    f.startsWith(root + sep) && !f.split(sep).includes("node_modules") && existsSync(f);
  const walk = (f: string) => {
    for (const dep of relativeImports(f)) {
      if (!inside(dep) || seen.has(dep)) continue;
      seen.add(dep);
      walk(dep);
    }
  };
  walk(resolve(file));
  return seen;
}

/** Deletes the content-named copies a previous process left (they are made again as needed). */
export function cleanCopies(dir: string) {
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules") continue;
      const f = join(d, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".")) walk(f);
      } else if (TAG.test(e.name)) {
        try {
          unlinkSync(f);
        } catch {}
      }
    }
  };
  if (existsSync(dir)) walk(dir);
}

/** What a reload did, for any client (retained on $runtime/<id>/reload). */
export type ReloadResult = {
  at: string;
  file: string;
  /** reload: a service file; helper: a helper and the services that use it; unload. */
  kind: "reload" | "helper" | "unload";
  ok: boolean;
  services: { id: string; ok: boolean; ms?: number; error?: string | undefined }[];
  error?: string;
  diagnostics?: { file?: string; line: number; col: number; message: string }[];
};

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
  /** Files handed out by URL (ctx.blob). */
  blobs = new Blobs();
  /** The runtime's HTTP server: as this machine reaches it (local) and from outside (public). */
  urls: { local: string | null; public: string | null } = { local: null, public: null };
  /** The house's facts (the `home` service's state): settings with `fromHome` follow them. */
  home: Record<string, any> = {};
  /** The services directory (helpers are resolved inside it). */
  dir: string | null = null;
  /** Before a reload (WATCH=check): a file with errors is not loaded. Set by the process. */
  checkBeforeLoad: ((file: string) => Promise<ReloadResult["diagnostics"] | null>) | null = null;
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
    const base: HostIO = {
      http: network,
      secret: (n) => readSecret(n),
      env,
      transports: netTransports,
      ...(opts.io || {}),
    };
    this.io = opts.dryRun
      ? {
          ...base,
          http: dryRun(base.http, (l) => log.info(l)),
          transports: dryTransports(base.transports, (l) => log.info(l)),
        }
      : base;
    // every service's description, from any runtime (ids of one or two levels)
    for (const f of [`${root}/+/$meta`, `${root}/+/+/$meta`]) {
      bus.subscribe(f, (m) => {
        if (m.payload && typeof m.payload === "object" && m.payload.id)
          this.registry.set(m.payload.id, m.payload);
        else this.registry.delete(m.topic.slice(root.length + 1, -"/$meta".length));
        this.scheduleTypes();
      });
    }
    // the house's facts: settings that follow them (fromHome) change with them
    bus.subscribe(`${root}/home/state`, (m) => {
      const next = m.payload && typeof m.payload === "object" ? m.payload : {};
      if (JSON.stringify(next) === JSON.stringify(this.home)) return;
      this.home = next;
      for (const i of this.instances.values()) void i.homeChanged();
    });
    bus.subscribe(`${root}/$runtime/+/status`, (m) =>
      this.runtimes.set(m.topic.split("/")[2]!, m.text),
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

  /** Per service, a connection whose last will says its `$status` is "offline": a runtime that
   * dies (kill -9, out of memory, a power cut) leaves no service reading "online". */
  private wills = new Map<string, WillHolder>();
  /** The status wills: off for a runtime that wants one connection only (STATUS_WILLS=0). */
  statusWills = true;

  /** Called with each status a service publishes: its will is held from the first one. */
  holdWill(id: string) {
    if (!this.statusWills || this.wills.has(id)) return;
    this.wills.set(
      id,
      this.bus.will(`${this.root}/${id}/$status`, "offline", () => {
        // the broker lost this connection and published the will: say again what is true
        const i = this.instances.get(id);
        if (i && !i.stopped && i.status !== "offline") i.setStatus(i.status);
      }),
    );
  }

  /** A clean end of a service's will (it is gone, or the runtime stops cleanly). */
  endWill(id: string) {
    this.wills.get(id)?.end();
    this.wills.delete(id);
  }

  /** Every will ended cleanly: a clean stop says "offline" itself. */
  endWills() {
    for (const id of [...this.wills.keys()]) this.endWill(id);
  }

  /** Every will dropped as a crash would drop it (tests). */
  killWills() {
    for (const w of this.wills.values()) w.kill();
    this.wills.clear();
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
          key: i.routeKeys().find((r) => normRoute(r) === k)!,
        };
    }
    return null;
  }

  /** The copy a module is imported from: named after its content and its helpers' (see above). */
  private copyOf(file: string, stack: string[] = []): string {
    const root = this.dir ? resolve(this.dir) : dirname(file);
    let text = readFileSync(file, "utf8");
    text = text.replace(IMPORT, (all, pre, q, spec) => {
      const dep = resolve(dirname(file), spec);
      const helper =
        dep.startsWith(root + sep) &&
        !dep.split(sep).includes("node_modules") &&
        existsSync(dep) &&
        !stack.includes(dep); // an import cycle keeps its original path
      if (!helper) return all;
      const copy = this.copyOf(dep, [...stack, file]);
      let rel = relative(dirname(file), copy).split(sep).join("/");
      if (!rel.startsWith("./") && !rel.startsWith("../")) rel = `./${rel}`;
      return `${pre}${q}${rel}${q}`;
    });
    const hash = createHash("sha1").update(text).digest("hex");
    // a service's copy: a new name when it or one of its helpers changed (the cache is by path)
    if (!stack.length)
      return this.write(file, text, `${statSync(file).mtimeMs}-${hash.slice(0, 8)}`);
    return this.write(file, text, hash.slice(0, 12));
  }
  private write(file: string, text: string, tag: string) {
    const ext = file.slice(file.lastIndexOf("."));
    const copy = join(dirname(file), `.${basename(file, ext)}.${tag.replace(".", "_")}${ext}`);
    if (!existsSync(copy) || readFileSync(copy, "utf8") !== text) writeFileSync(copy, text);
    this.written.add(copy);
    return copy;
  }
  /** Copies on disk, and imports in flight: the copies go once no import needs them (a module,
   * once loaded, is kept by its path; a later import writes its copy again). */
  private written = new Set<string>();
  private importing = 0;

  async loadFile(file: string) {
    const version = String(statSync(file).mtimeMs);
    // A new path each time, not a query string: Node and Bun (since 1.5) would load the file again
    // with another one, but not the helpers it imports.
    // The copy sits next to the file so its relative imports still resolve; its helpers are
    // imported from content-named copies (see copyOf).
    this.importing++;
    let mod: any,
      copy = "";
    try {
      copy = this.copyOf(file);
      mod = await import(pathToFileURL(copy).href);
    } catch (e) {
      throw copy ? importError(e, copy, file) : e;
    } finally {
      if (--this.importing === 0) {
        for (const f of this.written)
          try {
            unlinkSync(f);
          } catch {}
        this.written.clear();
      }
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

  /** Says what a reload did: in the log and on $runtime/<id>/reload (retained). */
  private reported(r: Omit<ReloadResult, "at">) {
    const out: ReloadResult = { at: new Date().toISOString(), ...r };
    this.bus.publish(`${this.root}/$runtime/${this.runtimeId}/reload`, out, {
      retain: true,
      src: this.runtimeId,
    });
    return out;
  }

  /** Reloads one service file (WATCH=check: only if it type-checks). */
  async reloadFile(file: string): Promise<ReloadResult> {
    const base = relative(this.dir || dirname(file), file);
    let diagnostics: ReloadResult["diagnostics"] | null = null;
    try {
      if (this.checkBeforeLoad) diagnostics = await this.checkBeforeLoad(file);
    } catch (e: any) {
      // the compiler crashed or took too long: that says nothing about the file, the next save asks again
      const error = `could not be type-checked: ${e?.message || e}`;
      log.error(`reload ${base}: not loaded (the previous version keeps running), it ${error}`);
      return this.reported({ file: base, kind: "reload", ok: false, services: [], error });
    }
    if (diagnostics?.length) {
      log.error(
        `reload ${base}: not loaded, it does not type-check (the previous version keeps running):\n${diagnostics
          .slice(0, 5)
          .map((d) => `  ${d.file ?? base}:${d.line}:${d.col} ${d.message}`)
          .join("\n")}`,
      );
      return this.reported({
        file: base,
        kind: "reload",
        ok: false,
        services: [],
        error: "type errors",
        diagnostics,
      });
    }
    try {
      const r = await this.loadFile(file);
      log.info(`reloaded ${r.id} (${r.ms.toFixed(0)} ms)`);
      return this.reported({
        file: base,
        kind: "reload",
        ok: true,
        services: [{ id: r.id, ok: true, ms: Math.round(r.ms) }],
      });
    } catch (e: any) {
      log.error(`reload ${base} failed, the previous version keeps running:`, e?.message || e);
      return this.reported({
        file: base,
        kind: "reload",
        ok: false,
        services: [],
        error: e?.message || String(e),
      });
    }
  }

  /** A helper changed: reloads the services that use it, directly or through another helper. */
  async reloadHelper(file: string): Promise<ReloadResult> {
    const dir = this.dir || dirname(file);
    const base = relative(dir, file);
    const users = [...this.byFile.keys()].filter((f) => helpersOf(dir, f).has(resolve(file)));
    if (!users.length) {
      log.info(`helper ${base} changed: no running service uses it`);
      return this.reported({ file: base, kind: "helper", ok: true, services: [] });
    }
    log.info(`helper ${base} changed: reloading ${users.map((f) => basename(f)).join(", ")}`);
    const services: ReloadResult["services"] = [];
    const diagnostics: NonNullable<ReloadResult["diagnostics"]> = [];
    for (const f of users) {
      const r = await this.reloadFile(f);
      services.push(
        r.ok
          ? r.services[0]!
          : { id: this.byFile.get(f) || basename(f), ok: false, error: r.error },
      );
      if (r.diagnostics) diagnostics.push(...r.diagnostics);
    }
    const ok = services.every((x) => x.ok);
    return this.reported({
      file: base,
      kind: "helper",
      ok,
      services,
      ...(ok ? {} : { error: "some services did not reload" }),
      ...(diagnostics.length ? { diagnostics } : {}),
    });
  }

  /** Loads every service file of a directory (concurrently). only/skip: service file names without extension. */
  async loadDir(
    dir: string,
    opts: { only?: string[] | undefined; skip?: string[] | undefined } = {},
  ) {
    this.dir = resolve(dir);
    cleanCopies(dir);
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
    this.endWill(id);
    for (const t of ["$meta", "$status"])
      this.bus.publish(`${this.root}/${id}/${t}`, null, { retain: true });
    this.onServices?.();
    log.info(`unloaded ${id} (${basename(file)} is gone)`);
  }

  // Hot reload: a changed service file restarts only its service; state and timers carry over
  // (MQTT). A changed helper reloads the services that use it, and no other. A deleted file stops
  // its service. Each reload's result is on $runtime/<id>/reload.
  watchDir(dir: string) {
    this.dir = resolve(dir);
    const due = new Map<string, any>();
    let chain: Promise<unknown> = Promise.resolve();
    const w = watch(dir, { recursive: true }, (_ev, name) => {
      if (!name) return;
      const file = resolve(join(dir, name.toString()));
      const base = basename(file);
      const action = watchAction(dir, file);
      if (action === "ignore") return;
      clearTimeout(due.get(file));
      due.set(
        file,
        setTimeout(() => {
          // one reload at a time: two saves in a row reload in order
          const work = async () => {
            if (action === "helper") {
              if (existsSync(file)) await this.reloadHelper(file);
              return;
            }
            if (!existsSync(file)) {
              await this.unloadFile(file).catch((e) => log.error(`unload ${base}:`, e));
              this.reported({ file: base, kind: "unload", ok: true, services: [] });
              return;
            }
            await this.reloadFile(file);
          };
          // one that fails does not stop the ones after it
          chain = chain.then(work).catch((e) => log.error(`reload ${base}:`, e));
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
  // the copy and its helpers' content-named copies (lib/.x.0123456789ab.ts) → the real files
  const fix = (s: string) =>
    s
      .split(copy)
      .join(file)
      .replace(/([/\\])\.([^/\\\s]+?)\.[0-9a-f]{12}\.(ts|js|mts|mjs)\b/g, "$1$2.$3");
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
    text = `${m ? where(m[1] ? fileURLToPath("file://" + m[2]) : m[2], +m[3]!) : rel}: ${e.name}: ${fix(e.message)}`;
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
  if (!m) throw new Error(`route "${key}": write it as "METHOD /path", e.g. "POST /hooks/build"`);
  return `${m[1] === "*" ? "*" : m[1]!.toUpperCase()} ${m[2]}`;
};
