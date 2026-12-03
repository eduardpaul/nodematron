// Trace: remembers recent messages with their causes, to answer "why is <service> like this?".
import { type Ctx, defineService } from "../runtime/host.ts";

const MAX = 5000;
type Entry = {
  id: string;
  cause?: string;
  src?: string;
  topic: string;
  at: number;
  payload: string;
};

// Per running instance (not module globals: tests and reloads get their own).
type Local = { log: Entry[]; byId: Map<string, Entry> };
const locals = new WeakMap<object, Local>();
const L = (ctx: Ctx): Local => {
  let l = locals.get(ctx);
  if (!l) locals.set(ctx, (l = { log: [], byId: new Map() }));
  return l;
};

export default defineService({
  id: "trace",
  kind: "service",
  title: "Trace",
  doc: "Why did something happen: follows x-cause back.",
  state: { kept: 0 },
  commands: {
    why: {
      doc: "The chain of causes of a service's last state (or of a topic)",
      args: { service: { type: "string" }, topic: { type: "string" } },
      run(ctx, { service, topic }) {
        const { log, byId } = L(ctx);
        const want = topic || `${ctx.root}/${service}/state`;
        let e = [...log].reverse().find((x) => x.topic === want);
        const chain: string[] = [];
        while (e && chain.length < 20) {
          const ago = ((Date.now() - e.at) / 1000).toFixed(1);
          chain.push(`${e.topic}  ${e.payload}  (${ago} s ago${e.src ? `, by ${e.src}` : ""})`);
          e = e.cause ? byId.get(e.cause) : undefined;
        }
        return chain;
      },
    },
  },
  setup(ctx) {
    const { log, byId } = L(ctx);
    for (const f of [`${ctx.root}/#`, "zigbee2mqtt/#", "hap/#"]) {
      ctx.on(`mqtt:${f}`, (m) => {
        if (m.topic.includes("/$sync/") || m.topic.endsWith("/$meta")) return;
        const e: Entry = {
          id: m.props["x-id"],
          cause: m.props["x-cause"],
          src: m.props["x-src"],
          topic: m.topic,
          at: Date.now(),
          payload: m.text.length > 120 ? m.text.slice(0, 117) + "..." : m.text,
        };
        log.push(e);
        byId.set(e.id, e);
        if (log.length > MAX) {
          const old = log.shift()!;
          if (byId.get(old.id) === old) byId.delete(old.id);
        }
      });
    }
  },
});
