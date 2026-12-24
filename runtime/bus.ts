// The bus: one MQTT 5 connection shared by every service of a runtime.
//
// - Local routing: handlers subscribe with MQTT filters; the broker subscription is shared
//   (one per filter, however many handlers). Mosquitto delivers one copy per matching
//   subscription, so each broker subscription has an MQTT 5 subscription identifier and a copy
//   only goes to the handlers of the subscription it came for: found by that identifier, not by
//   asking every handler (a house has hundreds).
// - Last-value cache: retained messages are kept, so a handler that subscribes late still
//   gets them. (The broker only sends retained messages on the first subscription to a
//   filter: Node-RED's "new subscriber misses the retained message" trap.) A value no
//   subscription covers any more is dropped, so it cannot go stale.
// - sync(): resolves once every retained message of the subscriptions made before it has
//   arrived (the broker answers a connection in order).
// - Causality: each message carries x-id, x-cause and x-src as MQTT 5 user properties;
//   whatever a handler publishes gets the id of the message it is handling as x-cause.
//   Commands also carry x-chain: the services waiting for the answer (see Instance).
// - request(): MQTT 5 request/response (response topic + correlation data).
// - Resilience: the first connection is retried until the broker answers; errors are logged,
//   never thrown at the process; onConnect() hooks run after every (re)connection.
// - Dry run (dryRun = true): messages outside the root are logged instead of sent, so a
//   runtime can shadow the house without touching a device.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import mqtt from "mqtt";
import mqttPacket from "mqtt-packet";
import { logger } from "./log.ts";
import { matches } from "./match.ts";
import { MemoryBroker } from "./memory-broker.ts";
import { secret } from "./secrets.ts";

export { matches } from "./match.ts";

// mqtt-packet builds 65,536 Buffers for packet ids on its first write: 8-13 MB for nothing.
// It has to be the copy that mqtt uses: package.json keeps the major version that mqtt asks for.
mqttPacket.writeToStream.cacheNumbers = false;

export type Props = Record<string, string>;
export type Msg = {
  topic: string;
  payload: any;
  text: string;
  retain: boolean;
  /** The message's user properties. A foreign message, which has none, is given an id. */
  props: Props & { "x-id": string };
  packet: any;
};
/** What caused the code that runs now; chain: services waiting, in a call, for this turn's answer. */
export type Cause = {
  id: string;
  src?: string | undefined;
  chain?: string[];
  by?: string;
  via?: string;
};
type Handler = { filter: string; fn: (m: Msg) => void };

export const causeStore = new AsyncLocalStorage<Cause>();
let seq = 0;
const proc = randomUUID().slice(0, 4);
export const newId = () => `${Date.now().toString(36)}-${proc}${(++seq).toString(36)}`;

function decode(buf: Buffer): { payload: any; text: string } {
  const text = buf.toString();
  if (text === "") return { payload: null, text };
  try {
    return { payload: JSON.parse(text), text };
  } catch {
    return { payload: text, text };
  }
}

const log = logger("bus");

/** A broker that asks for a login: the user BROKER_USERNAME (environment) and the secret
 * BROKER_PASSWORD (runtime/secrets.ts: BROKER_PASSWORD_FILE, $SECRETS_DIR/BROKER_PASSWORD…). A user
 * and password in the URL (mqtt://user:pass@host) work too, but they would show in `ps`. */
/** A connection holding a last will (Bus.will). */
export type WillHolder = { end(): void; kill(): void };

export type BrokerLogin = { username?: string; password?: string | undefined };
export function brokerLogin(env: Record<string, string | undefined> = process.env): BrokerLogin {
  const username = env.BROKER_USERNAME?.trim();
  return username ? { username, password: secret("BROKER_PASSWORD", env) } : {};
}
const mqttLogin = ({ username, password }: BrokerLogin) =>
  username ? { username, ...(password !== undefined ? { password } : {}) } : {};
/** The URL without its password, for logs. */
export const redact = (url: string) => url.replace(/\/\/([^:@/]*):[^@/]*@/, "//$1:***@");

export class Bus {
  client: any;
  root!: string;
  private url = "";
  private login: BrokerLogin = {};
  private wills = 0;
  clientId!: string;
  /** The handlers of each filter. A list is never changed in place (a subscribe or unsubscribe
   * puts a new one), so a delivery walks the one it started with. */
  private byFilter = new Map<string, readonly Handler[]>();
  /** Every handler subscribed now (to look at: a test that nothing is left behind). */
  get handlers(): Handler[] {
    return [...this.byFilter.values()].flat();
  }
  /** Each filter's broker subscription identifier, and back. */
  subIds = new Map<string, number>();
  private filterOf = new Map<number, string>();
  nextSubId = 1;
  retained = new Map<string, Msg>();
  pending = new Map<string, (m: Msg) => void>();
  replyTopic!: string;
  syncN = 0;
  lastExt: { key: string; at: number; id: string } | null = null;
  connected = false;
  dryRun = false;
  private connectHooks: (() => void)[] = [];
  // > 0 while a message is being handed to handlers: what runs then was caused by it. (Code
  // that runs later from a timer, e.g. an RxJS debounce, still sees the cause that was active
  // when the timer was set; the host corrects that with this flag.)
  delivering = 0;
  deliver(cause: Cause, fn: () => void) {
    this.delivering++;
    try {
      causeStore.run(cause, fn);
    } finally {
      this.delivering--;
    }
  }

  /** Connects (memory://name for the in-memory test broker). Retries until the broker answers. */
  static async connect(
    url: string,
    root: string,
    name: string,
    will?: { topic: string; payload: string },
    opts: { clientId?: string } & BrokerLogin = {},
  ): Promise<Bus> {
    const b = new Bus();
    const login = { ...brokerLogin(), ...opts };
    const shown = redact(url);
    b.root = root;
    b.url = url;
    b.login = login;
    b.clientId = opts.clientId || `${name}-${randomUUID().slice(0, 8)}`;
    b.replyTopic = `${root}/$reply/${b.clientId}`;
    const lastWill = will && {
      will: {
        topic: will.topic,
        payload: Buffer.from(will.payload),
        retain: true,
        qos: 1 as const,
      },
    };
    if (url.startsWith("memory://")) {
      b.client = MemoryBroker.get(url.slice("memory://".length)).connect({
        clientId: b.clientId,
        ...lastWill,
      });
    } else {
      b.client = mqtt.connect(url, {
        protocolVersion: 5,
        clientId: b.clientId,
        clean: true,
        reconnectPeriod: 1000,
        connectTimeout: 5000,
        ...lastWill,
        ...mqttLogin(login),
      });
    }
    // An 'error' with no listener would be thrown by the EventEmitter and kill the process.
    let lastError = "";
    b.client.on("error", (e: any) => {
      const text = e?.message || String(e);
      if (text !== lastError)
        log.warn(`${shown}: ${text}${b.connected ? "" : " (retrying every second)"}`);
      lastError = text;
    });
    b.client.on("offline", () => {
      if (b.connected) log.warn(`${shown}: connection lost, reconnecting`);
      b.connected = false;
    });
    b.client.on("close", () => {
      b.connected = false;
    });
    b.client.on("message", (topic: string, buf: Buffer, packet: any) =>
      b.dispatch(topic, buf, packet),
    );
    // No Nagle: commands are small request/reply packets.
    const nodelay = () => b.client.stream?.setNoDelay?.(true);
    let first = true;
    await new Promise<void>((resolve) =>
      b.client.on("connect", () => {
        nodelay();
        b.connected = true;
        if (!first) log.info(`${shown}: reconnected`);
        lastError = "";
        for (const h of b.connectHooks)
          try {
            h();
          } catch (e) {
            log.error("onConnect:", e);
          }
        if (first) {
          first = false;
          resolve();
        }
      }),
    );
    b.subscribeBroker(b.replyTopic, undefined);
    return b;
  }

  /** Runs after every reconnection (not the first connection). */
  onConnect(fn: () => void) {
    this.connectHooks.push(fn);
  }

  dispatch(topic: string, buf: Buffer, packet: any) {
    const { payload, text } = decode(buf);
    const up = packet.properties?.userProperties || {};
    const props: Props = {};
    for (const k of Object.keys(up)) props[k] = Array.isArray(up[k]) ? up[k][0] : up[k];
    let id = props["x-id"];
    if (!id) {
      // Foreign message (no x-id): its copies (one per matching subscription) arrive back to
      // back; give them the same id so the trace can follow it.
      const key = `${topic}\0${text}`,
        now = Date.now();
      if (this.lastExt && this.lastExt.key === key && now - this.lastExt.at < 100)
        id = this.lastExt.id;
      else {
        id = `ext-${newId()}`;
        this.lastExt = { key, at: now, id };
      }
    }
    const m: Msg = {
      topic,
      payload,
      text,
      retain: !!packet.retain,
      props: Object.assign(props, { "x-id": id }),
      packet,
    };
    if (topic === this.replyTopic) {
      const corr = packet.properties?.correlationData?.toString();
      const done = corr && this.pending.get(corr);
      if (done) {
        this.pending.delete(corr);
        done(m);
      }
      return;
    }
    if (m.retain) {
      if (text === "") this.retained.delete(topic);
      else this.retained.set(topic, m);
    }
    const cause: Cause = {
      id,
      src: props["x-src"],
      ...(props["x-chain"] ? { chain: props["x-chain"].split(",") } : {}),
      ...(props["x-by"] ? { by: props["x-by"] } : {}),
      ...(props["x-via"] ? { via: props["x-via"] } : {}),
    };
    const sid = packet.properties?.subscriptionIdentifier;
    if (sid === undefined) {
      // a broker that names no subscription: every filter that matches
      for (const [filter, hs] of [...this.byFilter])
        if (matches(filter, topic)) this.hand(hs, m, cause);
    } else if (Array.isArray(sid)) {
      // one copy for several subscriptions (other brokers than mosquitto do that)
      for (const id of new Set(sid)) this.handTo(id, m, cause);
    } else this.handTo(sid, m, cause);
  }
  private handTo(id: number, m: Msg, cause: Cause) {
    const hs = this.byFilter.get(this.filterOf.get(id) as string);
    if (hs) this.hand(hs, m, cause);
  }
  private hand(hs: readonly Handler[], m: Msg, cause: Cause) {
    for (const h of hs) {
      // one that unsubscribed while an earlier one ran gets nothing more
      if (hs.length > 1 && this.byFilter.get(h.filter) !== hs && !this.subscribed(h)) continue;
      try {
        this.deliver(cause, () => h.fn(m));
      } catch (e) {
        log.error(`handler of ${h.filter} threw on ${m.topic}:`, e);
      }
    }
  }
  private subscribed(h: Handler) {
    return !!this.byFilter.get(h.filter)?.includes(h);
  }

  private subscribeBroker(filter: string, id: number | undefined) {
    // rap: keep the retain flag on live messages too, so the cache stays exact
    this.client.subscribe(
      filter,
      {
        qos: 1,
        rap: true,
        ...(id !== undefined ? { properties: { subscriptionIdentifier: id } } : {}),
      },
      (err: any, granted: any[]) => {
        if (err) log.error(`subscribe ${filter}: ${err.message || err}`);
        else
          for (const g of granted || [])
            if (g.qos >= 128)
              log.error(`subscribe ${filter}: refused by the broker (code ${g.qos}; an ACL?)`);
      },
    );
  }

  subscribe(filter: string, fn: (m: Msg) => void): () => void {
    const h = { filter, fn };
    const others = this.byFilter.get(filter);
    this.byFilter.set(filter, others ? [...others, h] : [h]);
    if (!others) {
      const id = this.nextSubId++;
      this.subIds.set(filter, id);
      this.filterOf.set(id, filter);
      this.subscribeBroker(filter, id);
    } else {
      for (const [t, m] of this.retained)
        if (matches(filter, t))
          queueMicrotask(() => {
            if (!this.subscribed(h)) return;
            try {
              this.deliver({ id: m.props["x-id"], src: m.props["x-src"] }, () => fn(m));
            } catch (e) {
              log.error(`handler of ${filter} threw on ${t}:`, e);
            }
          });
    }
    let done = false;
    return () => {
      if (done) return; // idempotent: the reference count must drop once
      done = true;
      const left = (this.byFilter.get(filter) || []).filter((x) => x !== h);
      if (left.length) {
        this.byFilter.set(filter, left);
        return;
      }
      this.byFilter.delete(filter);
      this.filterOf.delete(this.subIds.get(filter) as number);
      this.subIds.delete(filter);
      this.client.unsubscribe(filter);
      // values nobody receives any more would go stale: forget them
      for (const t of [...this.retained.keys()]) {
        if (!matches(filter, t)) continue;
        let covered = false;
        for (const f of this.byFilter.keys())
          if (matches(f, t)) {
            covered = true;
            break;
          }
        if (!covered) this.retained.delete(t);
      }
    };
  }

  async sync(): Promise<void> {
    const topic = `${this.root}/$sync/${this.clientId}/${++this.syncN}`;
    await new Promise<void>((resolve) => {
      const slow = setTimeout(
        () => log.warn(`waiting for the broker (sync ${this.syncN})…`),
        10000,
      );
      const off = this.subscribe(topic, () => {
        clearTimeout(slow);
        off();
        resolve();
      });
      this.client.publish(topic, "1", { qos: 1 });
    });
  }

  publish(
    topic: string,
    payload: any,
    opts: {
      retain?: boolean;
      qos?: 0 | 1;
      src?: string | undefined;
      props?: Props | undefined;
      extra?: any;
    } = {},
  ): string {
    const id = newId();
    const cause = causeStore.getStore();
    const userProperties: Props = {
      "x-id": id,
      ...(opts.src ? { "x-src": opts.src } : {}),
      ...(opts.props || {}),
    };
    if (cause) userProperties["x-cause"] = cause.id;
    const body =
      payload === null || payload === undefined
        ? ""
        : typeof payload === "string" || Buffer.isBuffer(payload)
          ? payload
          : JSON.stringify(payload);
    if (this.dryRun && !topic.startsWith(this.root + "/")) {
      log.info(`[dry run] ${topic} ${String(body).slice(0, 200)}`);
      return id;
    }
    this.client.publish(topic, body, {
      qos: opts.qos ?? 1,
      retain: !!opts.retain,
      properties: { userProperties, ...(opts.extra || {}) },
    });
    return id;
  }

  request(
    topic: string,
    payload: any,
    opts: { src?: string; props?: Props; timeoutMs?: number } = {},
  ): Promise<Msg> {
    const corr = randomUUID();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(corr);
        reject(
          new Error(
            `no answer from ${topic} in ${((opts.timeoutMs ?? 10000) / 1000).toFixed(1)} s`,
          ),
        );
      }, opts.timeoutMs ?? 10000);
      this.pending.set(corr, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      this.publish(topic, payload, {
        src: opts.src,
        props: opts.props,
        extra: { responseTopic: this.replyTopic, correlationData: Buffer.from(corr) },
      });
    });
  }

  reply(to: Msg, body: any, src?: string) {
    const rt = to.packet.properties?.responseTopic;
    if (!rt) return;
    this.publish(rt, body, {
      src,
      extra: { correlationData: to.packet.properties.correlationData },
    });
  }

  async close() {
    await this.client.endAsync();
  }

  /** A connection that only holds a last will: `payload`, retained, on `topic`, published by the
   * broker if this process dies (kill -9, a power cut: after 1.5 keepalives). One MQTT connection
   * has one will, so a runtime holds one of these per service, for its `$status`. `end()` closes it
   * cleanly (no will); `kill()` drops it as a crash would (tests). `onReconnect` runs when it comes
   * back after a drop: the broker may have published the will meanwhile. */
  will(topic: string, payload: string, onReconnect?: () => void): WillHolder {
    const will = { topic, payload: Buffer.from(payload), retain: true, qos: 1 as const };
    const clientId = `${this.clientId}-w${++this.wills}`;
    let client: any;
    if (this.url.startsWith("memory://")) {
      client = MemoryBroker.get(this.url.slice("memory://".length)).connect({ clientId, will });
    } else {
      client = mqtt.connect(this.url, {
        protocolVersion: 5,
        clientId,
        clean: true,
        reconnectPeriod: 1000,
        connectTimeout: 5000,
        keepalive: 30,
        will,
        ...mqttLogin(this.login),
      });
      client.on("error", () => {}); // the main connection says what is wrong with the broker
    }
    let first = true;
    client.on("connect", () => {
      if (first) first = false;
      else onReconnect?.();
    });
    return {
      end: () => {
        if (client.end) client.end(false);
      },
      kill: () => client.kill?.(),
    };
  }
}
