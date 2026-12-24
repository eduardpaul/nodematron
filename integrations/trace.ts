// Trace: remembers the house's messages with their causes, to answer "why is <service> like
// this?" (also as it was at a past time) and "what happened between 3:00 and 3:10?".
//
// The last MAX messages are in memory. With a data directory (the process's DATA_DIR) every
// message is also written to files by the hour (lib/journal.ts): the trace then outlives a restart
// and a crash, but for its last FLUSH_MS, and goes back as far as `keepDays` and `maxMb` allow.
// Without one, or in a dry run, it is in memory only.
//
// A cause is the x-cause a message carries. A durable timer keeps the id of what armed it, so what
// it does days later still leads back there. A device does not say what its report answers: a
// report that follows an order to the same device (<topic>/set, <topic>/get) within ANSWER_MS is
// taken as its answer, and said to be a guess.
import { join } from "node:path";
import type { Msg } from "../runtime/bus.ts";
import { type CtxOf, defineService } from "../runtime/host.ts";
import { matches } from "../runtime/match.ts";
import { append, fileOf, hours, journal, prune, read } from "./lib/journal.ts";

const MAX = 5000; // messages in memory
const UNSAVED_MAX = 20000; // messages waiting for a disk that fails
// Lists are cut back this many at a time: dropping the oldest of thousands on every message
// would move the whole list each time
const SLACK = 1000;
const FLUSH_MS = 5000;
const ANSWER_MS = 10_000;
const REPLAY_MS = 5000; // a retained message older than this is not news
const CHAIN_MAX = 20;
const PAYLOAD_MAX = 300;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
// what the runtime says about itself, and each service's log lines: not the house's story
const SKIP = /\/\$(sync\/.*|meta|wiring|log)$/;
const ORDER = /\/(set|get)$/;

export type Entry = {
  at: number;
  id: string;
  topic: string;
  payload: string;
  cause?: string;
  src?: string;
  by?: string;
  /** The cause is a guess: the last order to the same device, moments before this report. */
  answer?: true;
};

const settings = {
  foreign: {
    type: "array",
    of: { type: "string" },
    default: ["zigbee2mqtt/#", "hap/#"],
    doc: "MQTT filters outside the root that are traced too",
  },
  keepDays: {
    type: "number",
    default: 7,
    min: 1,
    live: true,
    doc: "How many days of trace stay on disk",
  },
  maxMb: {
    type: "number",
    default: 100,
    min: 1,
    live: true,
    doc: "At most this much disk (MB): the oldest hours go first",
  },
} as const;
const state = {
  durable: false,
  since: null as string | null,
  bytes: 0,
  error: null as string | null,
};
const local = () => ({
  log: [] as Entry[],
  byId: new Map<string, Entry>(),
  unsaved: [] as Entry[],
  /** Retained messages seen again that may never have been written (made while the trace was not
   * listening): looked up on disk before the next write. */
  late: [] as Entry[],
  /** The last order to each device: topic without /set → the order. */
  orders: new Map<string, { id: string; at: number }>(),
  dir: null as string | null,
  startedAt: 0,
});
type C = CtxOf<{ state: typeof state; settings: typeof settings; local: typeof local }>;

/** When a message was made, from its id (the bus writes the time first, in base 36). */
function idTime(id: string): number | null {
  const from = id.startsWith("ext-") ? 4 : 0;
  const dash = id.indexOf("-", from);
  const t = dash > from ? parseInt(id.slice(from, dash), 36) : Number.NaN;
  return t > 1e11 && t < 1e14 ? t : null;
}
const clip = (text: string) =>
  text.length > PAYLOAD_MAX ? `${text.slice(0, PAYLOAD_MAX - 3)}...` : text;
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
/** Local time, to the millisecond: 2026-12-08 03:12:45.123. */
const stamp = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
};

/** Keeps one message. It runs for every message of the house, outside the service's turns (see
 * setup): no state, no store, nothing published, only this instance's memory. */
function record(ctx: C, m: Msg) {
  if (m.topic.includes("/$") && SKIP.test(m.topic)) return;
  const { log, byId, unsaved, orders } = ctx.local;
  const id = m.props["x-id"];
  const now = Date.now();
  // only a retained message can be an old one sent again: the others need no time from their id
  const made = m.retain ? idTime(id) : null;
  // A retained message the broker sends again (at a start) is not news. One of the house's has
  // its id, so it is known for one and gets the time it was made; a foreign one gets a new id each
  // time it arrives, so only the moment after the start tells. Kept in memory, so `why` knows the
  // state; never written twice (one of the house's is looked up on disk first: `late`). Nor is a
  // message that comes through two filters that overlap.
  const foreign = id.startsWith("ext-");
  const replay =
    m.retain &&
    (foreign ? now - ctx.local.startedAt < REPLAY_MS : made !== null && now - made > REPLAY_MS);
  if (byId.has(id)) return;
  const e: Entry = {
    at: replay && !foreign && made !== null ? made : now,
    id,
    topic: m.topic,
    payload: clip(m.text),
  };
  if (m.props["x-cause"]) e.cause = m.props["x-cause"];
  if (m.props["x-src"]) e.src = m.props["x-src"];
  if (m.props["x-by"]) e.by = m.props["x-by"];
  if (!e.cause && !replay) {
    const order = orders.get(m.topic);
    if (order && now - order.at <= ANSWER_MS) {
      e.cause = order.id;
      e.answer = true;
    }
  }
  if (ORDER.test(m.topic) && !replay) {
    const device = m.topic.replace(ORDER, "");
    orders.delete(device); // the newest last
    orders.set(device, { id, at: now });
    if (orders.size > 500) orders.delete(orders.keys().next().value as string);
  }
  log.push(e);
  byId.set(id, e);
  if (log.length >= MAX + SLACK)
    for (const old of log.splice(0, log.length - MAX))
      if (byId.get(old.id) === old) byId.delete(old.id);
  if (!ctx.local.dir) return;
  if (!replay) {
    unsaved.push(e);
    if (unsaved.length >= UNSAVED_MAX + SLACK) unsaved.splice(0, unsaved.length - UNSAVED_MAX);
  } else if (!foreign && ctx.local.late.length < UNSAVED_MAX) ctx.local.late.push(e);
}

/** The retained messages seen again that are not on disk: made while the trace was not listening
 * (it started later, it was stopped, the connection dropped), or by a clock that runs behind. An
 * hour's file is read once for all of them, as text; what is older than the disk keeps is left. */
async function unwritten(ctx: C, dir: string): Promise<Entry[]> {
  const late = ctx.local.late.splice(0);
  const oldest = Date.now() - ctx.settings.keepDays * DAY;
  const texts = new Map<string, Promise<string>>();
  let names: Set<string> | undefined;
  const text = async (at: number) => {
    names ??= new Set((await hours(dir)).map((h) => h.name));
    const file = fileOf(at);
    if (!names.has(file)) return ""; // nothing was written in that hour
    if (!texts.has(file)) texts.set(file, journal.files.read(dir, file));
    return texts.get(file) as Promise<string>;
  };
  const out: Entry[] = [];
  try {
    for (const e of late) {
      if (e.at < oldest) continue;
      // as it would have been written: in the hour it was made, or the next when it arrived late
      const line = `"id":${JSON.stringify(e.id)}`;
      if ((await text(e.at)).includes(line)) continue;
      if (
        fileOf(e.at + ANSWER_MS) !== fileOf(e.at) &&
        (await text(e.at + ANSWER_MS)).includes(line)
      )
        continue;
      out.push(e);
    }
  } catch (e) {
    ctx.local.late.unshift(...late); // the disk could not be read: asked again by the next round
    throw e;
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Writes what was traced since the last time. Outside the turn: it takes the lines in one go,
 * and writes them an hour (a file) at a time, so what one file took is not written again when the
 * next one fails. */
async function flush(ctx: C): Promise<number> {
  const { unsaved, dir } = ctx.local;
  if (!dir) return 0;
  if (ctx.local.late.length) unsaved.unshift(...(await unwritten(ctx, dir)));
  if (!unsaved.length) return 0;
  const batch = unsaved.splice(0);
  let done = 0;
  try {
    while (done < batch.length) {
      const hour = Math.floor(batch[done]!.at / HOUR);
      let end = done + 1;
      while (end < batch.length && Math.floor(batch[end]!.at / HOUR) === hour) end++;
      await append(dir, batch.slice(done, end));
      done = end;
    }
  } catch (e) {
    unsaved.unshift(...batch.slice(done)); // tried again by the next round
    if (unsaved.length > UNSAVED_MAX) unsaved.splice(0, unsaved.length - UNSAVED_MAX);
    throw e;
  }
  return batch.length;
}

/** Drops the hours the settings no longer keep, and says in the state how far back it goes. */
function tidy(ctx: C) {
  const dir = ctx.local.dir;
  if (!dir) return;
  ctx.background(
    () => prune(dir, { keepMs: ctx.settings.keepDays * DAY, maxBytes: ctx.settings.maxMb * 1e6 }),
    (r) => {
      if (!r.ok) return ctx.warn(`pruning ${dir}: ${r.error?.message || r.error}`);
      ctx.setState({
        since: r.value.since === null ? null : new Date(r.value.since).toISOString(),
        bytes: r.value.bytes,
      });
    },
  );
}

/** Reads the disk for one command: each hour a cause is looked for in at most once. */
function reader(ctx: C) {
  const dir = ctx.local.dir;
  const read1 = new Map<number, Promise<Entry[]>>();
  const hour = (n: number) => {
    if (!dir) return Promise.resolve([] as Entry[]);
    if (!read1.has(n)) read1.set(n, read<Entry>(dir, n * HOUR, (n + 1) * HOUR - 1));
    return read1.get(n) as Promise<Entry[]>;
  };
  return {
    /** The message with that id: in memory, or in the hour it was made (or the next, when it
     * arrived across the hour's end). */
    async find(id: string): Promise<Entry | undefined> {
      const hit = ctx.local.byId.get(id);
      const made = idTime(id);
      if (hit || !dir || made === null) return hit;
      const first = Math.floor(made / HOUR);
      const last = Math.floor((made + ANSWER_MS) / HOUR);
      for (let n = first; n <= last; n++) {
        const e = (await hour(n)).find((x) => x.id === id);
        if (e) return e;
      }
      return undefined;
    },
    /** The last message on a topic at or before `until`: in memory, else hour by hour back
     * through the disk. Only that topic's lines are kept while it looks: a topic that never was
     * would otherwise bring the whole journal into memory. */
    async lastOn(topic: string, until: number): Promise<Entry | undefined> {
      let best: Entry | undefined;
      for (const e of ctx.local.log)
        if (e.topic === topic && e.at <= until && (!best || e.at >= best.at)) best = e;
      if (best || !dir) return best;
      return (await read<Entry>(dir, 0, until, (e) => e.topic === topic, { newest: 1 })).at(-1);
    },
  };
}

export default defineService({
  id: "trace",
  kind: "service",
  title: "Trace",
  doc: "Why did something happen: follows each message's cause back, also at a past time. Kept on disk when the runtime has a DATA_DIR.",
  state,
  types: {
    since: { type: "string", nullable: true, doc: "how far back the disk goes (ISO 8601)" },
    error: { type: "string", nullable: true, doc: "why the disk could not be written" },
  },
  // per running instance: the last messages, by id, and the lines not yet on disk
  local,
  settings,
  commands: {
    why: {
      doc: "The chain of causes of a service's state (or of a topic's last message), newest first; `at`: as it was then",
      kind: "query",
      concurrent: true,
      args: {
        service: { type: "string" },
        topic: { type: "string" },
        at: { type: "string", format: "datetime", doc: "a past time (ISO 8601)" },
      },
      returns: { type: "array", of: { type: "string" } },
      async run(ctx, { service, topic, at }) {
        if (!service && !topic) throw new Error("why: give a service or a topic");
        const disk = reader(ctx);
        const now = Date.now();
        let e = await disk.lastOn(
          topic || `${ctx.root}/${service}/state`,
          at ? Date.parse(at) : Number.POSITIVE_INFINITY,
        );
        const chain: string[] = [];
        const seen = new Set<string>();
        while (e && chain.length < CHAIN_MAX && !seen.has(e.id)) {
          seen.add(e.id);
          // a moment ago reads best as an age; anything older, and a past question, as a time
          const when =
            !at && now - e.at < 120_000 ? `${((now - e.at) / 1000).toFixed(1)} s ago` : stamp(e.at);
          chain.push(
            `${e.topic}  ${e.payload}  (${when}${e.src || e.by ? `, by ${e.src || e.by}` : ""}${e.answer ? ", taken as the answer to the order that follows" : ""})`,
          );
          e = e.cause ? await disk.find(e.cause) : undefined;
        }
        return chain;
      },
    },
    query: {
      doc: "The messages of a span of time, oldest first: the last hour unless `from` and `to` say; the newest `limit` of them",
      kind: "query",
      concurrent: true,
      timeoutMs: 30_000,
      args: {
        from: { type: "string", format: "datetime" },
        to: { type: "string", format: "datetime" },
        topic: { type: "string", doc: "an MQTT filter (home/porch/#)" },
        service: { type: "string", doc: "its topics and what it sent" },
        contains: { type: "string", doc: "text in the topic or the payload" },
        limit: { type: "number", default: 200, min: 1, max: 5000 },
      },
      returns: {
        type: "object",
        props: {
          entries: {
            type: "array",
            of: {
              type: "object",
              props: {
                at: { type: "number", unit: "ms" },
                id: { type: "string" },
                topic: { type: "string" },
                payload: { type: "string" },
                cause: { type: "string", required: false },
                src: { type: "string", required: false },
                by: { type: "string", required: false },
                answer: { type: "boolean", required: false },
              },
            },
          },
          more: { type: "boolean" },
        },
      },
      async run(ctx, { from, to, topic, service, contains, limit }) {
        const until = to ? Date.parse(to) : Date.now();
        const since = from ? Date.parse(from) : until - HOUR;
        if (since > until) throw new Error("query: from is after to");
        const own = service ? `${ctx.root}/${service}/` : null;
        const take = (e: Entry) =>
          (!topic || matches(topic, e.topic)) &&
          (!service || e.src === service || e.topic.startsWith(own as string)) &&
          (!contains || e.topic.includes(contains) || e.payload.includes(contains));
        const dir = ctx.local.dir;
        // the disk first: what is in both has there the time it arrived. Back from the end, and
        // no further than what fills the limit (one more says there are older ones)
        const all = new Map<string, Entry>();
        const kept = dir ? await read<Entry>(dir, since, until, take, { newest: limit + 1 }) : [];
        for (const e of kept) all.set(e.id, e);
        for (const e of ctx.local.log)
          if (e.at >= since && e.at <= until && take(e) && !all.has(e.id)) all.set(e.id, e);
        const entries = [...all.values()].sort((a, b) => a.at - b.at);
        return { entries: entries.slice(-limit), more: entries.length > limit };
      },
    },
  },
  schedules: {
    prune: { cron: "7 * * * *", doc: "Drops the hours no longer kept", run: (ctx) => tidy(ctx) },
  },
  onSettings: (ctx, changed) => {
    if (changed.includes("foreign")) ctx.restart();
    else tidy(ctx);
  },
  setup(ctx) {
    const data = ctx.env("DATA_DIR");
    ctx.local.dir = data && !ctx.dryRun ? join(data, "trace", ctx.root) : null;
    ctx.local.startedAt = Date.now();
    // without a disk, what the state said of one (from a run that had it) is no longer true
    ctx.setState(
      ctx.local.dir
        ? { durable: true, error: null }
        : { durable: false, since: null, bytes: 0, error: null },
    );
    // Every message of the house comes through here. As a turn each (ctx.on) the trace would
    // cost the runtime about as much as all the other services together; keeping a message only
    // touches this instance's memory, so it is done as the message arrives, outside the turns.
    for (const f of [`${ctx.root}/#`, ...ctx.settings.foreign])
      ctx.mqtt$(f).subscribe((m) => {
        try {
          record(ctx, m);
        } catch (e: any) {
          ctx.error(`not kept: ${m.topic}: ${e?.message || e}`);
        }
      });
    if (!ctx.local.dir) return;
    ctx.loop("flush", {
      every: FLUSH_MS,
      now: false,
      work: () => flush(ctx),
      run: (written) => {
        if (ctx.state.error) ctx.setState({ error: null });
        // the first lines on a new disk: say at once how far back it goes
        if (written && ctx.state.since === null) tidy(ctx);
      },
      failed: (error) => ctx.setState({ error }),
    });
    // a stop writes what is left; after a kill -9 the last FLUSH_MS are lost
    ctx.onStop(() =>
      flush(ctx).then(
        () => {},
        () => {},
      ),
    );
    tidy(ctx);
  },
});
