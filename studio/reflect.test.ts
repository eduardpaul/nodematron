// The studio's analyzer reads what a service does from its code: the editor's annotations and the
// house map come from here. Fixtures in studio/fixtures/ (the services in services/ and integrations/ change).
import { readdirSync, readFileSync } from "node:fs";
import { assert, test } from "../runtime/testing.ts";
import {
  allHandlers,
  CTX,
  DYNAMIC,
  describeCron,
  edges,
  type Handler,
  reflect,
  type ServiceModel,
} from "./reflect.ts";

const FIX = new URL("./fixtures/", import.meta.url);
const src = (name: string) => readFileSync(new URL(name, FIX), "utf8");
const model = (name: string) => reflect(`studio/fixtures/${name}`, src(name));
const handler = (m: ServiceModel, label: string | RegExp): Handler => {
  const h = m.handlers.find((x) =>
    typeof label === "string" ? x.label.includes(label) : label.test(x.label),
  );
  if (!h) throw new Error(`no handler ${label} in ${m.handlers.map((x) => x.label).join(" | ")}`);
  return h;
};
const fx = (h: Handler) => h.fn?.effects || [];
const conds = (e: { when: { label: string }[] }) => e.when.map((c) => c.label).join(" && ");

test("every fixture reads without errors, as fast as an editor needs", async () => {
  const t0 = performance.now();
  for (const f of readdirSync(FIX).filter((f) => f.endsWith(".ts"))) {
    const m = await model(f);
    assert.deepEqual(m.errors, [], f);
    assert.ok(m.id, `${f} has an id`);
  }
  assert.ok(performance.now() - t0 < 3000);
});

test("a guard in a helper becomes the condition of what follows it (only if dark)", async () => {
  const m = await model("patterns.ts");
  const h = handler(m, "button");
  const call = fx(h).find((e) => e.kind === "call")!;
  assert.equal(call.target, "device/porch-light.set");
  assert.equal(conds(call), "state.dark");
  assert.deepEqual(call.via, ["lampFor"]);
  assert.equal(
    call.helper,
    "lampFor",
    "written in a helper: edits there would change every caller",
  );
  const timer = fx(h).find((e) => e.kind === "timer")!;
  assert.match(timer.label, /off/);
  assert.equal(conds(timer), "state.dark");
});

test("a check on another service's state reads as that service (only if sun.dark === true)", async () => {
  const h = handler(await model("patterns.ts"), "doorbell");
  const n = fx(h).find((e) => e.kind === "notify")!;
  assert.equal(conds(n), "sun.dark === true");
  assert.ok(fx(h).some((e) => e.kind === "get" && e.target === "sun"));
});

test("registrations under an if or a loop say so, and loops over a constant list expand", async () => {
  const m = await model("patterns.ts");
  const compat = handler(m, "light/cmd");
  assert.match(conds(compat), /COMPAT_TOPICS/);
  assert.deepEqual(
    fx(compat).map((e) => e.target),
    ["light/state"],
  );
  assert.equal(fx(compat)[0]!.wiring, "out:mqtt:light/state");
  const loop = handler(m, "hap/a");
  assert.deepEqual(
    loop.triggers.map((t) => t.target),
    ["hap/a", "hap/b"],
  );
  assert.match(conds(loop), /for each t of TOPICS/);
});

test("schedules, routes, timers, HTTP and secrets are handlers and effects like the rest", async () => {
  const m = await model("patterns.ts");
  const nightly = m.handlers.find((h) => h.kind === "schedule")!;
  assert.equal(nightly.label, "⏰ every day at 03:10 (nightly)");
  assert.deepEqual(
    fx(nightly).map((e) => e.label),
    ["💾 store items"],
  );
  const route = m.handlers.find((h) => h.kind === "route")!;
  assert.equal(route.name, "POST /hooks/patterns");
  assert.deepEqual(
    fx(route).map((e) => e.wiring),
    ["emits:seen"],
  );
  const off = m.handlers.find((h) => h.kind === "timer" && h.name === "off")!;
  assert.equal(fx(off)[0]!.target, "device/porch-light.set");
  const ping = fx(handler(m, "ping"));
  assert.ok(ping.some((e) => e.kind === "secret" && e.target === "PING_TOKEN"));
  const http = ping.find((e) => e.kind === "http")!;
  assert.equal(http.target, "ping.example.com");
  assert.equal(http.wiring, "out:http:ping.example.com");
  assert.match(conds(http), /token/, "only with the token");
  assert.equal(describeCron("*/5 * * * *"), "every 5 min");
});

test("a function whose first parameter is not a ctx is not taken for the service (relay)", async () => {
  const m = await model("patterns.ts");
  assert.deepEqual(fx(handler(m, "relay")), []);
  assert.ok(!m.warnings.some((w) => w.message.includes("relay")));
});

test("the edges of the house: inputs, outputs, and dynamic targets kept as 'any (dynamic)'", async () => {
  const ms = await Promise.all(
    ["patterns.ts", "telegram.ts", "sun.ts", "doorbell.ts", "entrance.ts"].map(model),
  );
  const es = edges(ms);
  const has = (from: string, to: string) => es.some((e) => e.from === from && e.to === to);
  assert.ok(
    has("sun", "patterns") && has("doorbell", "patterns") && has("patterns", "device/porch-light"),
  );
  assert.ok(
    has("patterns", "notifier") &&
      has("patterns", "http:ping.example.com") &&
      has("patterns", "mqtt:light/state"),
  );
  const dyn = es.filter((e) => e.owner === "telegram" && (e.to === DYNAMIC || e.from === DYNAMIC));
  assert.ok(dyn.length >= 1, "telegram calls whatever service a /command names");
  assert.ok(
    dyn.every((e) => e.dynamic),
    "with the code that computes it",
  );
});

test("a service that provides others: its children are drawn with their own handlers", async () => {
  const m = await model("z2m.ts");
  const child = m.children.find((c) => c.id === "device/{name}")!;
  assert.ok(child, m.children.map((c) => c.id).join());
  assert.equal(child.parent, "z2m");
  assert.ok(
    allHandlers(m).some(
      (x) =>
        x.service === "device/{name}" && x.handler.kind === "command" && x.handler.name === "set",
    ),
  );
  const set = child.handlers.find((h) => h.name === "set")!;
  assert.equal(fx(set).find((e) => e.kind === "publish")!.target, "zigbee2mqtt/{name}/set");
  assert.ok(
    edges([m]).some((e) => e.from === "z2m" && e.to === "device/{name}" && e.how === "provides"),
  );
});

test("code outside the patterns gives a warning where it is written, never vanishes", async () => {
  const text = src("odd.ts");
  const m = await reflect("odd.ts", text);
  const at = (needle: string) =>
    m.warnings.find((w) => text.slice(w.range[0], w.range[1]).includes(needle));
  assert.match(at("ctx.frobnicate")!.message, /not known to the studio/);
  assert.match(at("setTimeout")!.message, /not durable/);
  assert.ok(m.warnings.some((w) => /module-level `seen`/.test(w.message)));
  assert.ok(m.warnings.some((w) => /module-level let `count`/.test(w.message)));
  assert.match(at('ctx.emit("lost")')!.message, /cannot tell when this runs/);
  // a topic computed at run time is a trigger too, with the code shown
  const dyn = m.handlers.find((h) => h.triggers.some((t) => t.target.startsWith("odd/")))!;
  assert.ok(dyn.triggers[0]!.dynamic);
  // the store from a constant is not editable, and says why
  assert.equal(m.store.a!.editable, false);
  assert.ok(m.store.a!.why);
});

test("the ctx members are described in one table: a new entry is drawn everywhere", async () => {
  const code = `import { defineService } from "../runtime/host.ts";
export default defineService({ id: "x", kind: "automation", state: {}, commands: { go: { doc: "", run(ctx: any) { ctx.frobnicate("y"); } } } });`;
  assert.ok((await reflect("x.ts", code)).warnings.some((w) => /frobnicate/.test(w.message)));
  CTX.frobnicate = {
    role: "effect",
    kind: "frob",
    icon: "★",
    describe: (c) => ({
      target: c.vals[0]?.values[0] ?? DYNAMIC,
      label: `★ frob ${c.vals[0]?.values[0]}`,
    }),
  };
  try {
    const m = await reflect("x.ts", code);
    assert.deepEqual(
      fx(m.handlers[0]!).map((e) => e.label),
      ["★ frob y"],
    );
    assert.ok(!m.warnings.some((w) => /frobnicate/.test(w.message)));
  } finally {
    delete CTX.frobnicate;
  }
});

test("a file being typed never throws: every prefix of every fixture reads", async () => {
  for (const f of ["patterns.ts", "z2m.ts", "telegram.ts", "odd.ts"]) {
    const s = src(f);
    for (let n = 0; n < s.length; n += Math.max(1, Math.floor(s.length / 60))) {
      const m = await reflect(f, s.slice(0, n));
      assert.ok(Array.isArray(m.handlers) && Array.isArray(m.errors));
    }
  }
  const garbage = await reflect("x.ts", "export default defineService({ id: ");
  assert.ok(garbage.errors.length && garbage.errorRanges.length === garbage.errors.length);
});

test("a method without its body yet leaves the rest of the drawing", async () => {
  const m = await reflect(
    "x.ts",
    `export default defineService({ id: "x", state: { on: false, half(ctx) },
      commands: { go: { run(ctx) { ctx.emit("went"); } } } });`,
  );
  assert.ok(!m.errors.some((e) => e.startsWith("studio:")), m.errors.join());
  assert.equal(m.state.on!.value, false);
  assert.equal(fx(handler(m, "go"))[0]!.kind, "emit");
});

test("a text the parser fails on is an error of its model, not a rejection", async () => {
  // TypeScript 7.1.2 panics on this text; a version that does not says it is a syntax error
  const m = await reflect("x.ts", "0xn;");
  assert.ok(m.errors.length && m.errors.length === m.errorRanges.length);
  assert.ok(!m.errors[0]!.includes("\n"));
  assert.deepEqual((await reflect("y.ts", src("patterns.ts"))).errors, [], "the next one reads");
});

test("ctx kept under another name, and timers kept in a variable, are still followed", async () => {
  const m = await reflect(
    "y.ts",
    `import { defineService } from "../runtime/host.ts";
function go(c: any) { c.call("device/a", "set", { state: "ON" }); }
export default defineService({ id: "y", kind: "automation", state: {},
  timers: { t(ctx) { ctx.emit("done"); } },
  setup(context) {
    context.on("doorbell/event/press", () => { go(context); const t = context.timer("t"); t.in(1000); });
    (async () => { await context.call("device/b", "set", {}); })();
  } });`,
  );
  const h = handler(m, "doorbell");
  assert.deepEqual(
    fx(h).map((e) => e.target),
    ["device/a.set", "t.in"],
  );
  assert.ok(
    fx(m.handlers.find((x) => x.kind === "setup")!).some((e) => e.target === "device/b.set"),
  );
});

test("a timer with due: its run is the handler, and its trigger says it arms itself", async () => {
  const m = await reflect(
    "z.ts",
    `import { defineService } from "../runtime/host.ts";
export default defineService({ id: "z", kind: "automation", state: {}, store: { at: 0 },
  timers: { remind: { due: (ctx) => ctx.store.at || null, run(ctx) { ctx.emit("said"); } } },
});`,
  );
  const h = m.handlers.find((x) => x.kind === "timer")!;
  assert.ok(h, "a handler for the timer");
  assert.equal(h.label, "⏱ timer remind (when due)");
  assert.deepEqual(
    fx(h).map((e) => e.target),
    ["said"],
  );
});

test("the service kit reads without warnings: a loop's and a link's callbacks are handlers with their effects", async () => {
  const m = await reflect(
    "kit.ts",
    `import { defineService } from "../runtime/host.ts";
export default defineService({
  id: "kit", local: () => ({ n: 0 }), volatile: { connected: false }, requires: { settings: ["host"] },
  changes: ["on"], summary: (s) => "x", storeVersion: 1, migrate: (s) => s, alwaysPublish: true,
  settings: { host: { type: "string", doc: "", live: true } },
  state: { on: false, connected: false },
  setup(ctx) {
    ctx.loop("poll", { every: 1000, async work() { return 1; }, run: () => ctx.setState({ on: true }) });
    ctx.link("tv", { connect: async () => ctx.ws("wss://tv.local:3001", { insecure: true }), up: () => ctx.call("lamp", "set", {}) });
    ctx.until("sun", (s) => s.dark, 1000);
    ctx.latest("sun");
    ctx.udp().send("x", 1, "192.0.2.1");
    if (ctx.alive && !ctx.signal.aborted) ctx.beat("x");
    ctx.provideAll([]);
    ctx.unprovide("device/x");
    ctx.restart();
    ctx.onStop(() => {});
  },
});`,
  );
  assert.deepEqual(m.errors, []);
  assert.deepEqual(
    (m as any).warnings.map((w: any) => w.message),
    [],
  );
  const loop = m.handlers.find((h) => h.label.includes("loop poll"))!;
  assert.ok(loop.fn?.effects.some((e) => e.kind === "set"));
  const link = m.handlers.find((h) => h.label.includes("link tv"))!;
  const effects = link.fn?.effects.map((e) => e.kind) || [];
  assert.ok(effects.includes("ws") && effects.includes("call"), effects.join(", "));
});

test("notify with via: [one service] is drawn to that service; without it, to any notifier", async () => {
  const m = await reflect(
    "visit.ts",
    `import { defineService } from "../runtime/host.ts";
export default defineService({
  id: "visit",
  state: {},
  setup(ctx) {
    ctx.on("doorbell/event/press", async () => {
      await ctx.notify("ring", { via: ["push"], kind: "timbre" });
      await ctx.notify("ring");
    });
  },
});`,
  );
  const effects = m.handlers.flatMap((h) => h.fn?.effects || []).filter((e) => e.kind === "notify");
  assert.deepEqual(
    effects.map((e: any) => e.edge?.to),
    ["push", "notifier"],
  );
});
