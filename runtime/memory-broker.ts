// An MQTT 5 broker in memory, for tests: the part of mosquitto + mqtt.js the bus uses.
//   - retained messages (an empty payload clears one), sent on every new subscription;
//   - one copy per matching subscription, each with its subscription identifier (mosquitto 2);
//   - retain as published (rap) or not; user properties, response topic, correlation data;
//   - a last will, published when a client dies (kill) but not when it ends cleanly;
//   - restart(): every client is disconnected and comes back, resubscribing (mqtt.js does that).
// Deliveries are asynchronous (microtasks) and keep their order, like one TCP connection.
// Bus.connect("memory://<name>") connects to the broker of that name.
import { matches } from "./match.ts";

type Sub = { filter: string; rap: boolean; id?: number };
type Packet = { topic: string; payload: Buffer; retain: boolean; qos: number; properties: any };

export class MemoryBroker {
  static brokers = new Map<string, MemoryBroker>();
  static get(name: string) {
    let b = MemoryBroker.brokers.get(name);
    if (!b) {
      b = new MemoryBroker(name);
    }
    return b;
  }

  name: string;
  retained = new Map<string, Packet>();
  clients = new Set<MemoryClient>();
  /** Every message published, in order (at: Date.now(), the fake clock in tests): tests read it. */
  log: {
    topic: string;
    text: string;
    retain: boolean;
    props: Record<string, string>;
    from: string;
    at: number;
  }[] = [];
  private queue: (() => void)[] = [];
  private draining = false;
  /** Who gets a topic: worked out once per topic, and again when any subscription changes. */
  private routes = new Map<string, [MemoryClient, Sub][]>();
  /** A client or a subscription came or went. */
  rerouted() {
    this.routes.clear();
  }

  constructor(name = `mem-${Math.random().toString(36).slice(2, 8)}`) {
    this.name = name;
    MemoryBroker.brokers.set(name, this);
  }

  connect(opts: {
    clientId: string;
    will?: { topic: string; payload: Buffer | string; retain?: boolean };
  }) {
    const c = new MemoryClient(this, opts.clientId, opts.will);
    this.clients.add(c);
    this.rerouted();
    this.later(() => c.emit("connect", { reasonCode: 0 }));
    return c;
  }

  later(fn: () => void) {
    this.queue.push(fn);
    if (this.draining) return;
    this.draining = true;
    queueMicrotask(() => {
      try {
        while (this.queue.length) this.queue.shift()!();
      } finally {
        this.draining = false;
      }
    });
  }

  publish(
    from: MemoryClient | null,
    topic: string,
    payload: Buffer,
    opts: { retain?: boolean; qos?: number; properties?: any },
  ) {
    const props = opts.properties || {};
    const up = props.userProperties || {};
    this.log.push({
      topic,
      text: payload.toString(),
      retain: !!opts.retain,
      props: { ...up },
      from: from?.clientId || "broker",
      at: Date.now(),
    });
    const packet: Packet = {
      topic,
      payload,
      retain: !!opts.retain,
      qos: opts.qos ?? 0,
      properties: props,
    };
    if (opts.retain) {
      if (payload.length === 0) this.retained.delete(topic);
      else this.retained.set(topic, packet);
    }
    let to = this.routes.get(topic);
    if (!to) {
      to = [];
      for (const c of this.clients)
        for (const s of c.subs.values()) if (matches(s.filter, topic)) to.push([c, s]);
      if (this.routes.size >= 2000) this.routes.clear(); // topics made for one answer pile up
      this.routes.set(topic, to);
    }
    for (const [c, s] of to) if (c.connected) c.deliver(packet, s, s.rap && !!opts.retain);
  }

  /** Sends the retained messages of a new subscription. */
  sendRetained(c: MemoryClient, s: Sub) {
    for (const p of this.retained.values()) if (matches(s.filter, p.topic)) c.deliver(p, s, true);
  }

  /** Disconnects every client; they come back and resubscribe. Retained messages stay. */
  restart() {
    for (const c of this.clients)
      if (c.connected) {
        c.connected = false;
        this.later(() => {
          c.emit("close");
          c.emit("offline");
        });
      }
    for (const c of this.clients) this.later(() => c.reconnect());
  }

  /** The retained payload of a topic, parsed when it is JSON. */
  get(topic: string) {
    const p = this.retained.get(topic);
    if (!p) return undefined;
    const t = p.payload.toString();
    try {
      return JSON.parse(t);
    } catch {
      return t;
    }
  }

  close() {
    for (const c of this.clients) c.connected = false;
    this.clients.clear();
    this.rerouted();
    MemoryBroker.brokers.delete(this.name);
  }
}

export class MemoryClient {
  broker: MemoryBroker;
  clientId: string;
  will?: { topic: string; payload: Buffer | string; retain?: boolean };
  connected = true;
  ended = false;
  subs = new Map<string, Sub>();
  private listeners = new Map<string, ((...a: any[]) => void)[]>();
  stream = undefined;

  constructor(broker: MemoryBroker, clientId: string, will?: any) {
    this.broker = broker;
    this.clientId = clientId;
    this.will = will;
  }

  on(ev: string, fn: (...a: any[]) => void) {
    (this.listeners.get(ev) || this.listeners.set(ev, []).get(ev)!).push(fn);
    return this;
  }
  once(ev: string, fn: (...a: any[]) => void) {
    const w = (...a: any[]) => {
      this.off(ev, w);
      fn(...a);
    };
    return this.on(ev, w);
  }
  off(ev: string, fn: (...a: any[]) => void) {
    const l = this.listeners.get(ev);
    if (l) {
      const i = l.indexOf(fn);
      if (i >= 0) l.splice(i, 1);
    }
    return this;
  }
  removeListener(ev: string, fn: (...a: any[]) => void) {
    return this.off(ev, fn);
  }
  emit(ev: string, ...a: any[]) {
    for (const fn of (this.listeners.get(ev) || []).slice()) fn(...a);
  }

  deliver(p: Packet, s: Sub, retain: boolean) {
    const properties = {
      ...p.properties,
      ...(s.id !== undefined ? { subscriptionIdentifier: s.id } : {}),
    };
    this.broker.later(() => {
      if (this.connected) this.emit("message", p.topic, p.payload, { ...p, retain, properties });
    });
  }

  subscribe(filter: string | string[], opts: any = {}, cb?: (err: any, granted: any[]) => void) {
    if (typeof opts === "function") {
      cb = opts;
      opts = {};
    }
    const filters = Array.isArray(filter) ? filter : [filter];
    for (const f of filters) {
      const s: Sub = { filter: f, rap: !!opts.rap, id: opts.properties?.subscriptionIdentifier };
      this.subs.set(f, s);
      if (this.connected) this.broker.sendRetained(this, s);
    }
    this.broker.rerouted();
    this.broker.later(() =>
      cb?.(
        null,
        filters.map((topic) => ({ topic, qos: opts.qos ?? 0 })),
      ),
    );
    return this;
  }
  subscribeAsync(filter: string | string[], opts: any = {}) {
    return new Promise((r) => this.subscribe(filter, opts, (_e, g) => r(g)));
  }
  unsubscribe(filter: string | string[], _opts?: any, cb?: () => void) {
    for (const f of Array.isArray(filter) ? filter : [filter]) this.subs.delete(f);
    this.broker.rerouted();
    if (cb) this.broker.later(cb);
    return this;
  }
  publish(topic: string, body: string | Buffer, opts: any = {}, cb?: (e?: any) => void) {
    if (this.ended) {
      cb?.(new Error("client ended"));
      return this;
    }
    // like mqtt.js, a publish while offline waits for the connection (here: just goes out)
    this.broker.publish(this, topic, Buffer.isBuffer(body) ? body : Buffer.from(body), opts);
    if (cb) this.broker.later(() => cb());
    return this;
  }
  reconnect() {
    if (this.ended) return;
    this.connected = true;
    for (const s of this.subs.values()) this.broker.sendRetained(this, s);
    this.emit("connect", { reasonCode: 0 });
  }
  /** A clean end: no last will. */
  end(_force?: boolean, _opts?: any, cb?: () => void) {
    this.ended = true;
    this.connected = false;
    this.broker.clients.delete(this);
    this.broker.rerouted();
    cb?.();
    return this;
  }
  endAsync() {
    this.end();
    return Promise.resolve();
  }
  /** The process died: the broker publishes the will. */
  kill() {
    this.ended = true;
    this.connected = false;
    this.broker.clients.delete(this);
    this.broker.rerouted();
    if (this.will)
      this.broker.publish(
        null,
        this.will.topic,
        Buffer.isBuffer(this.will.payload) ? this.will.payload : Buffer.from(this.will.payload),
        { retain: !!this.will.retain, qos: 1 },
      );
  }
}
