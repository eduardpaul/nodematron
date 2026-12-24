// The runtime's guarantees, each with the failure it prevents. In memory, fake clock.

import { createRequire } from "node:module";
import { Bus, brokerLogin, matches, redact } from "../../runtime/bus.ts";
import { nextCron, parseCron } from "../../runtime/cron.ts";
import { defineService, Host, watchAction, writeTypes } from "../../runtime/host.ts";
import { debounceTime } from "../../runtime/rx.ts";
import { validate } from "../../runtime/schema.ts";
import { health } from "../../runtime/server.ts";
import { assert, harness, test } from "../../runtime/testing.ts";

const counter = defineService({
  id: "counter",
  state: { n: 0 },
  store: { step: 1 },
  events: { bumped: { doc: "n changed", payload: { n: { type: "number" } } } },
  commands: {
    bump: {
      doc: "n + step",
      args: { by: { type: "number", min: 1, max: 10 } },
      run(ctx, { by }) {
        ctx.setState({ n: ctx.state.n + (by ?? ctx.store.step) });
        ctx.emit("bumped", { n: ctx.state.n });
        return ctx.state.n;
      },
    },
    config: {
      doc: "step",
      args: { step: { type: "number" } },
      run(ctx, a) {
        ctx.setStore(a);
      },
    },
    later: {
      doc: "bump in ms",
      args: { ms: { type: "number", required: true } },
      run(ctx, { ms }) {
        ctx.timer("bump").in(ms);
      },
    },
  },
  timers: {
    bump(ctx) {
      ctx.setState({ n: ctx.state.n + 1 });
    },
  },
});

test("commands: validated, state published, event after the state it describes", async () => {
  const t = await harness({ services: [counter] });
  assert.equal(await t.call("counter", "bump"), 1);
  assert.equal(t.retained("home/counter/state").n, 1);
  const order = t
    .messages("home/counter/#")
    .map((m) => m.topic)
    .filter((x) => !x.includes("$"));
  assert.deepEqual(order.slice(-2), ["home/counter/state", "home/counter/event/bumped"]);
  const bad = await t.callRaw("counter", "bump", { by: 99 });
  assert.match(bad.error, /out of range/);
  assert.match(
    (await t.callRaw("counter", "bump", JSON.parse('{"__proto__": {"x": 1}}'))).error,
    /unknown argument __proto__/,
  );
  assert.match((await t.callRaw("counter", "nope")).error, /no command nope/);
});

test("validate: nested objects, arrays, unknown fields, wildcard", () => {
  const s = {
    a: { type: "object", props: { b: { type: "number", required: true } } },
    l: { type: "array", of: { type: "string" } },
  } as const;
  assert.equal(validate(s as any, { a: { b: 1 }, l: ["x"] }), null);
  assert.match(validate(s as any, { a: {} })!, /missing a.b/);
  assert.match(validate(s as any, { a: { b: 1, c: 2 } })!, /unknown field a.c/);
  assert.match(validate(s as any, { l: [1] })!, /l\[0\] must be a string/);
  assert.match(validate(s as any, { a: [] })!, /a must be an object/);
  assert.equal(validate({ "*": { type: "any" } }, { anything: 1 }), null);
  assert.match(
    validate({ "*": { type: "any" } }, JSON.parse('{"__proto__": 1}'))!,
    /unknown argument/,
  );
});

test("durable timer: survives a crash; an overdue one fires once the runtime is back", async () => {
  const t = await harness({ services: [counter] });
  await t.call("counter", "later", { ms: 60_000 });
  await t.advance("30s");
  await t.restart({ downFor: "2m" });
  assert.equal(t.state("counter").n, 1, "fired after the restart");
  await t.advance("10m");
  assert.equal(t.state("counter").n, 1, "only once");
});

test("durable timer: what it does is caused by what armed it, also after a restart", async () => {
  const t = await harness({ services: [counter] });
  await t.call("counter", "later", { ms: 60_000 });
  const asked = t.messages("home/counter/cmd/later").at(-1)!.props["x-id"];
  await t.advance("30s");
  await t.restart({ downFor: "10s" });
  await t.advance("1m");
  assert.equal(t.state("counter").n, 1);
  assert.equal(
    t.messages("home/counter/state").at(-1)!.props["x-cause"],
    asked,
    "why: the call that armed it",
  );
});

test("durable timer: 30 days ahead does not fire now (setTimeout's 24.8-day limit)", async () => {
  const t = await harness({ services: [counter] });
  await t.call("counter", "later", { ms: 30 * 86400e3 });
  await t.advance("1d");
  assert.equal(t.state("counter").n, 0);
  await t.advance("29d");
  assert.equal(t.state("counter").n, 1);
});

test("a failing timer is retried with backoff, then succeeds", async () => {
  let tries = 0;
  const t = await harness({
    services: [
      defineService({
        id: "flaky",
        state: { done: false },
        setup(ctx) {
          if (!ctx.timer("go").due && !ctx.state.done) ctx.timer("go").in(1000);
        },
        timers: {
          go(ctx) {
            if (++tries < 4) throw new Error("not yet");
            ctx.setState({ done: true });
          },
        },
      }),
    ],
  });
  await t.advance("1s");
  assert.equal(tries, 1);
  await t.advance("5s");
  assert.equal(tries, 2);
  await t.advance("10s");
  assert.equal(tries, 3);
  await t.advance("20s");
  assert.equal(tries, 4);
  assert.equal(t.state("flaky").done, true);
  assert.equal(t.instance("flaky").health.errors, 3);
});

test("A calls B, B calls back A (notify from a command): no deadlock", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "chat",
      provides: ["notifier"],
      state: { sent: [] as string[] },
      commands: {
        send: {
          doc: "send",
          args: { text: { type: "string", required: true } },
          run(ctx, { text }) {
            ctx.setState({ sent: [...ctx.state.sent, text] });
            return { message_id: 1 };
          },
        },
        receive: {
          doc: "a person typed",
          args: { text: { type: "string" } },
          async run(ctx) {
            return ctx.call("light" as any, "on" as any);
          },
        },
      },
    }),
    defineService({
      id: "light",
      state: { on: false },
      commands: {
        on: {
          doc: "on",
          async run(ctx) {
            ctx.setState({ on: true });
            await ctx.notify("light on");
            return "ok";
          },
        },
      },
    }),
  );
  const t0 = t.now;
  assert.equal(await t.call("chat", "receive", { text: "/light on" }), "ok");
  assert.ok(t.now - t0 < 1000, `answered in ${t.now - t0} ms`);
  assert.deepEqual(t.state("chat").sent, ["light on"]);
});

test("a retained command is refused and cleared; a repeated request runs once", async () => {
  const t = await harness({ services: [counter] });
  await t.publish("home/counter/cmd/bump", {}, { retain: true });
  assert.equal(t.state("counter").n, 0);
  assert.equal(t.retained("home/counter/cmd/bump"), undefined);
  // the same request delivered twice (QoS 1 redelivery)
  const props = {
    responseTopic: "home/$reply/x",
    correlationData: Buffer.from("same-id"),
    userProperties: { "x-id": "r1" },
  };
  t.broker.publish(null, "home/counter/cmd/bump", Buffer.from("{}"), { qos: 1, properties: props });
  t.broker.publish(null, "home/counter/cmd/bump", Buffer.from("{}"), { qos: 1, properties: props });
  await t.settle();
  assert.equal(t.state("counter").n, 1);
  assert.equal(t.messages("home/$reply/x").length, 1, "the copy that came while it ran is dropped");
  t.broker.publish(null, "home/counter/cmd/bump", Buffer.from("{}"), { qos: 1, properties: props }); // a retry later
  await t.settle();
  assert.equal(t.state("counter").n, 1, "still once");
  assert.deepEqual(
    t.messages("home/$reply/x").map((m) => m.payload),
    [
      { ok: true, value: 1 },
      { ok: true, value: 1 },
    ],
    "the retry gets the first answer",
  );
});

test("setup that throws: the service is stopped and says error, the others run", async () => {
  const t = await harness();
  await assert.rejects(
    t.start(
      defineService({
        id: "broken",
        commands: { x: { doc: "x", run: () => 1 } },
        setup() {
          throw new Error("boom");
        },
      }),
    ),
    /boom/,
  );
  assert.equal(t.retained("home/broken/$status"), "error");
  assert.equal(t.host.instances.has("broken"), false);
  await t.start(counter);
  assert.equal(await t.call("counter", "bump"), 1);
});

test("two services with one id: the second is refused, the first keeps running (also from files)", async () => {
  const t = await harness({ services: [counter] });
  await assert.rejects(t.host.startSpec(counter), /already runs here/);
  assert.equal(await t.call("counter", "bump"), 1);
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "svc-"));
  try {
    const host = new URL("../../runtime/host.ts", import.meta.url).pathname;
    const src = `import { defineService } from ${JSON.stringify(host)};\nexport default defineService({ id: "twin", state: { n: 0 } });\n`;
    writeFileSync(join(dir, "twin.ts"), src);
    writeFileSync(join(dir, "twin-copy.ts"), src);
    const first = t.host.instances.size;
    await t.host.loadFile(join(dir, "twin.ts"));
    await assert.rejects(t.host.loadFile(join(dir, "twin-copy.ts")), /already runs here/);
    assert.equal(t.host.instances.size, first + 1);
    assert.equal(
      t.host.byFile.has(join(dir, "twin-copy.ts")),
      false,
      "the copy is not taken for the service's file",
    );
    assert.equal(t.host.instances.get("twin")?.stopped, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a handler that hangs does not freeze its service", async () => {
  const t = await harness({ turnLimitMs: 5000 });
  await t.start(
    defineService({
      id: "slow",
      state: { n: 0 },
      commands: {
        hang: { doc: "never returns", run: () => new Promise(() => {}) },
        ping: { doc: "ping", run: () => "pong" },
      },
    }),
  );
  t.callRaw("slow", "hang").catch(() => {});
  await t.advance("6s");
  assert.equal(await t.call("slow", "ping"), "pong");
  assert.equal(t.instance("slow").health.slow, 1);
});

test("one timer watches a service's turns: a handler that hangs long after others ran is given its whole limit, and each its own", async () => {
  const t = await harness({ turnLimitMs: 5000 });
  await t.start(
    defineService({
      id: "slow",
      commands: {
        hang: { doc: "never returns", run: () => new Promise(() => {}) },
        long: { doc: "may take 20 s", timeoutMs: 20_000, run: () => new Promise(() => {}) },
        ping: { doc: "ping", run: () => "pong" },
      },
    }),
  );
  const slow = () => t.instance("slow").health.slow;
  for (let i = 0; i < 50; i++) await t.call("slow", "ping"); // each ends at once: none is late
  await t.advance("3s");
  t.callRaw("slow", "hang").catch(() => {}); // 3 s after the first turn set the timer
  await t.advance("4s");
  assert.equal(slow(), 0, "not late 5 s after the first turn: 5 s after its own start");
  await t.advance("1500ms");
  assert.equal(slow(), 1);
  assert.equal(await t.call("slow", "ping"), "pong");
  t.callRaw("slow", "long").catch(() => {});
  await t.advance("6s");
  assert.equal(slow(), 1, "a command with a longer time of its own");
  await t.advance("15s");
  assert.equal(slow(), 2);
  assert.equal(await t.call("slow", "ping"), "pong", "the service goes on");
});

test("ctx.get is never stale once nobody watches the value", async () => {
  const t = await harness();
  await t.setState("sun", { dark: false });
  const seen: any[] = [];
  await t.start(
    defineService({
      id: "asker",
      commands: {
        ask: {
          doc: "",
          async run(ctx) {
            const s = await ctx.get("sun");
            seen.push(s?.dark);
            return s?.dark;
          },
        },
      },
    }),
  );
  assert.equal(await t.call("asker", "ask"), false);
  await t.setState("sun", { dark: true });
  assert.equal(await t.call("asker", "ask"), true);
});

test("schedules: cron in local time, durable, a missed run is caught up once", async () => {
  const runs: string[] = [];
  const svc = defineService({
    id: "cron",
    schedules: {
      hourly: {
        cron: "0 * * * *",
        run() {
          runs.push(new Date().toISOString());
        },
      },
    },
  });
  const t = await harness({ at: "2026-03-01T10:30:00Z", services: [svc] });
  await t.advance("2h");
  assert.deepEqual(runs, ["2026-03-01T11:00:00.000Z", "2026-03-01T12:00:00.000Z"]);
  await t.restart({ downFor: "3h" }); // 12:30 → 15:30: 13, 14 and 15 missed
  assert.equal(runs.length, 3, "caught up once");
  await t.advance("30m");
  assert.equal(runs.at(-1), "2026-03-01T16:00:00.000Z");
});

test("cron parser", () => {
  const at = (s: string) => new Date(s).getTime();
  assert.equal(nextCron("10 3 * * *", at("2026-03-01T03:10:00")), at("2026-03-02T03:10:00"));
  assert.equal(nextCron("*/15 * * * *", at("2026-03-01T03:07:00")), at("2026-03-01T03:15:00"));
  assert.equal(nextCron("0 9 * * 1-5", at("2026-03-06T10:00:00")), at("2026-03-09T09:00:00")); // Fri → Mon
  assert.throws(() => parseCron("61 * * * *"), /out of/);
  assert.throws(() => parseCron("* * *"), /5 fields/);
});

test("the wall clock jumps: timers keep their wall-clock time", async () => {
  const t = await harness({ services: [counter] });
  t.host.watchClock(1000);
  await t.call("counter", "later", { ms: 3600e3 }); // due at now + 1 h (wall clock)
  t.clock.jump(50 * 60e3); // NTP: the clock was 50 min behind
  await t.advance("2s"); // the watcher notices
  await t.advance("10m");
  assert.equal(t.state("counter").n, 1, "fired at its wall-clock time, not 1 h of uptime");
});

test("streams: a debounce acts with the last message's cause, and stops with the service", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "deb",
      state: { last: "" },
      setup(ctx) {
        ctx.react(ctx.mqtt$("in/burst").pipe(debounceTime(150)), (m) =>
          ctx.setState({ last: m.text }),
        );
      },
    }),
  );
  await t.publish("in/burst", "a");
  await t.advance(50);
  await t.publish("in/burst", "b");
  await t.advance(200);
  assert.equal(t.state("deb").last, "b");
  const cause = t.messages("home/deb/state").at(-1)!.props["x-cause"];
  assert.ok(cause?.startsWith("ext-"), `cause ${cause}`);
  await t.instance("deb").stop();
  await t.publish("in/burst", "c");
  await t.advance(200);
  assert.equal(t.state("deb").last, "b");
});

test("one runtime per id: a second process is refused; a service another runtime runs is refused", async () => {
  const t = await harness({
    services: [
      defineService({ id: "runtime/test", commands: { stats: { doc: "", run: () => ({}) } } }),
      counter,
    ],
  });
  const other = new Host(t.bus, "home", "test");
  await assert.rejects(other.claim(), /already running/);
  const bus2 = await Bus.connect(`memory://${t.broker.name}`, "home", "runtime-two");
  const two = new Host(bus2, "home", "two");
  await two.init();
  await assert.rejects(two.startSpec(counter), /already runs in runtime "test"/);
});

test("routes: an HTTP webhook runs in the service's turn", async () => {
  const t = await harness({
    services: [
      defineService({
        id: "hook",
        state: { got: null as any },
        routes: {
          "POST /hooks/test": (ctx, req) => {
            ctx.setState({ got: req.body });
            return { status: 202, body: { ok: true } };
          },
        },
      }),
    ],
  });
  const r = await t.request("POST", "/hooks/test", { image: "x" });
  assert.equal(r.status, 202);
  assert.deepEqual(t.state("hook").got, { image: "x" });
});

test("fake HTTP, env and secrets reach the service through ctx", async () => {
  const t = await harness({ env: { CITY: "Madrid" }, secrets: { API_KEY: "k" } });
  t.http.on("GET", "api.example/weather", (req: any) => ({ temp: 12, auth: req.bearer }));
  await t.start(
    defineService({
      id: "w",
      state: { temp: 0, auth: "", city: "" },
      async setup(ctx) {
        const r = await ctx.http.request("https://api.example/weather", {
          bearer: ctx.secret("API_KEY"),
        });
        ctx.setState({ temp: r.body.temp, auth: r.body.auth, city: ctx.env("CITY", "?") });
      },
    }),
  );
  assert.deepEqual(t.state("w"), { temp: 12, auth: "k", city: "Madrid" });
});

test("broker restart: the runtime says again that it is online", async () => {
  const t = await harness({ services: [counter] });
  t.broker.publish(null, "home/counter/$status", Buffer.from("offline"), { retain: true }); // e.g. a will
  t.broker.restart();
  await t.settle();
  assert.equal(t.retained("home/counter/$status"), "online");
  assert.equal(await t.call("counter", "bump"), 1);
});

test("dry run: nothing leaves the root", async () => {
  const t = await harness();
  t.bus.dryRun = true;
  await t.start(
    defineService({
      id: "dev",
      setup(ctx) {
        ctx.mqtt.publish("zigbee2mqtt/lamp/set", { state: "ON" });
        ctx.emit("x" as never, {} as never);
      },
    }),
  );
  assert.equal(t.messages("zigbee2mqtt/#").length, 0);
  assert.equal(t.messages("home/dev/event/x").length, 1);
});

test("observed wiring is published for the studio", async () => {
  const t = await harness();
  await t.device("lamp", { state: "OFF" });
  await t.start(
    defineService({
      id: "wired",
      setup(ctx) {
        ctx.on("doorbell/event/press", () =>
          ctx.call("device/lamp" as any, "set" as any, { state: "ON" } as any),
        );
      },
    }),
  );
  await t.emit("doorbell", "press");
  await t.advance("2s");
  const w = t.retained("home/wired/$wiring");
  assert.deepEqual(w.in, ["doorbell/event/press"]);
  assert.deepEqual(w.calls, ["device/lamp.set"]);
});

test("a wrong cron expression or a taken route fails the start cleanly", async () => {
  const t = await harness();
  await assert.rejects(
    t.start(defineService({ id: "badcron", schedules: { x: { cron: "99 * * * *", run() {} } } })),
    /out of 0-59/,
  );
  assert.equal(t.retained("home/badcron/$status"), "error");
  await t.start(defineService({ id: "a", routes: { "GET /x": () => 1 } }));
  await assert.rejects(
    t.start(defineService({ id: "b", routes: { "GET /x": () => 2 } })),
    /already served by a/,
  );
  assert.equal((await t.request("GET", "/x")).body, 1);
});

test("a command knows which service called it, and a slow one may take its declared time", async () => {
  const t = await harness({ turnLimitMs: 1000 });
  await t.start(
    defineService({
      id: "menu",
      state: { owners: {} as Record<string, string> },
      commands: {
        register: {
          doc: "",
          args: { command: { type: "string", required: true } },
          run(ctx, { command }, meta) {
            ctx.setState({ owners: { ...ctx.state.owners, [command]: meta.from! } });
          },
        },
        upload: {
          doc: "",
          timeoutMs: 60000,
          run: () => new Promise((r) => setTimeout(() => r("done"), 20000)),
        },
      },
    }),
    defineService({
      id: "bot",
      async setup(ctx) {
        await ctx.call("menu" as any, "register" as any, { command: "casa" } as any);
      },
    }),
  );
  assert.deepEqual(t.state("menu").owners, { casa: "bot" });
  assert.equal(await t.call("menu", "upload"), "done");
  assert.equal(t.instance("menu").health.slow, 0);
});

test("who asked (x-by, x-via) follows a call chain", async () => {
  const t = await harness();
  await t.fake({ id: "light", commands: { on: () => null } });
  let seen: any;
  await t.start(
    defineService({
      id: "lights",
      commands: {
        on: {
          doc: "",
          async run(ctx, _a, meta) {
            seen = meta;
            await ctx.call("deep" as any, "x" as any);
          },
        },
      },
    }),
    defineService({
      id: "deep",
      commands: {
        x: {
          doc: "",
          run(_c, _a, meta) {
            seen = { ...seen, deep: meta };
          },
        },
      },
    }),
  );
  await t.call("lights", "on", {}, { by: "Alice", via: "telegram" });
  assert.equal(seen.by, "Alice");
  assert.equal(seen.deep.by, "Alice");
  assert.equal(seen.deep.via, "telegram");
  assert.equal(seen.deep.from, "lights");
});

test("ctx.run brings a late result (a socket callback) into the service's turn", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "sock",
      state: { got: "" },
      setup(ctx) {
        setTimeout(() => ctx.run(() => ctx.setState({ got: "reply" })), 500); // e.g. a UDP answer
      },
    }),
  );
  await t.advance("1s");
  assert.equal(t.retained("home/sock/state").got, "reply");
  assert.equal(t.instance("sock").ctx.dryRun, false);
});

test("a concurrent command does not hold the service's other turns", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "voice",
      state: { said: [] as string[] },
      commands: {
        ask: {
          doc: "waits for an answer by voice",
          concurrent: true,
          timeoutMs: 30000,
          run: () => new Promise((r) => setTimeout(() => r("sí"), 20000)),
        },
        say: {
          doc: "",
          args: { text: { type: "string", required: true } },
          run(ctx, { text }) {
            ctx.setState({ said: [...ctx.state.said, text] });
          },
        },
      },
    }),
  );
  const asked = t.callRaw("voice", "ask");
  await t.settle();
  await t.call("voice", "say", { text: "hola" });
  assert.ok(t.now < Date.parse("2026-01-15T12:00:05Z"), "say did not wait for ask");
  assert.deepEqual(await asked, { ok: true, value: "sí" });
});

// ------------------------------------------------------------------ settings
const tvx = defineService({
  id: "tvx",
  state: { host: "", port: 0, starts: 0 },
  settings: {
    host: { type: "string", doc: "The TV" },
    port: { type: "number", min: 1, max: 65535, default: 3000, doc: "Its port" },
  },
  setup(ctx) {
    const host: string | null = ctx.settings.host,
      port: number = ctx.settings.port; // typed from the specs
    ctx.setState({ host: host ?? "", port, starts: ctx.state.starts + 1 });
  },
});

test("settings: defaults, a preset, typed in ctx.settings, described in $meta with an owner-only command", async () => {
  const t = await harness({ services: [tvx] });
  assert.deepEqual([t.state("tvx").host, t.state("tvx").port], ["", 3000]);
  const meta = t.retained("home/tvx/$meta");
  assert.equal(meta.settings.port.default, 3000);
  assert.equal(meta.commands.settings.access, "owner");
  assert.equal(meta.commands.settings.args.host.nullable, true);
  const t2 = await harness({ services: [tvx], settings: { tvx: { host: "tv.local" } } });
  assert.equal(t2.state("tvx").host, "tv.local");
  assert.deepEqual(
    t2.store("tvx").$settings,
    { host: "tv.local" },
    "a preset is written once: the app's from then on",
  );
  await t2.call("tvx", "settings", { host: null });
  await t2.advance("100ms");
  assert.equal(
    t2.state("tvx").host,
    "",
    "back to the default, and the preset is not applied again on the restart",
  );
  await t2.restart({ downFor: "1m" });
  assert.equal(t2.state("tvx").host, "");
});

test("settings: a change is validated, kept in $store, and restarts the service with it; null puts back the default", async () => {
  const t = await harness({ services: [tvx] });
  assert.match((await t.callRaw("tvx", "settings", { port: 0 })).error, /out of range/);
  assert.match(
    (await t.callRaw("tvx", "settings", { colour: "red" })).error,
    /unknown argument colour/,
  );
  assert.deepEqual(await t.call("tvx", "settings", { host: "tv.local", port: 3001 }), {
    host: "tv.local",
    port: 3001,
  });
  await t.advance("100ms");
  assert.deepEqual(
    [t.state("tvx").host, t.state("tvx").port, t.state("tvx").starts],
    ["tv.local", 3001, 2],
    "restarted with them",
  );
  assert.deepEqual(t.retained("home/tvx/$store").$settings, { host: "tv.local", port: 3001 });
  await t.call("tvx", "settings", { port: 3001 });
  await t.advance("100ms");
  assert.equal(t.state("tvx").starts, 2, "nothing changed: no restart");
  await t.call("tvx", "settings", { port: null });
  await t.advance("100ms");
  assert.deepEqual([t.state("tvx").port, t.state("tvx").starts], [3000, 3]);
  await t.restart({ downFor: "1m" });
  assert.equal(t.state("tvx").host, "tv.local", "after a crash too");
});

test("settings: onSettings instead of a restart", async () => {
  const seen: string[][] = [];
  const t = await harness({
    services: [
      defineService({
        id: "live",
        state: { starts: 0, n: 0 },
        settings: { n: { type: "number", default: 1, doc: "n" } },
        onSettings(ctx, changed) {
          seen.push(changed);
          ctx.setState({ n: ctx.settings.n });
        },
        setup(ctx) {
          ctx.setState({ starts: ctx.state.starts + 1, n: ctx.settings.n });
        },
      }),
    ],
  });
  await t.call("live", "settings", { n: 5 });
  await t.advance("100ms");
  assert.deepEqual(seen, [["n"]]);
  assert.deepEqual(t.state("live"), { starts: 1, n: 5 });
});

// ---------------------------------------------------------------- the developer loop
test("harness: the timeline shows each message with its time, sender and cause; a timer points back to what armed it", async () => {
  const t = await harness({ at: "2026-12-02T21:00:00+01:00", services: [counter] });
  await t.call("counter", "later", { ms: 90e3 });
  assert.deepEqual(
    t.timers("counter").map((x) => [x.name, x.in]),
    [["bump", 90e3]],
  );
  assert.match(t.dump(), /--- timers pending\ncounter\.bump at 21:01:30\.000 \(in 1m 30s\)/);
  await t.advance("90s");
  assert.deepEqual(t.timers("counter"), []);
  const lines = t.timeline().split("\n");
  const cmd = lines.find((l) => l.includes("counter/cmd/later"))!;
  assert.match(cmd, /^#(\d+) +21:00:00\.000  test +counter\/cmd\/later  \{"ms":90000\}$/);
  const n = cmd.match(/^#(\d+)/)![1];
  assert.match(
    lines.find((l) => l.includes("counter/state") && l.includes('"n":1'))!,
    new RegExp(`^#\\d+ +21:01:30\\.000  counter +counter/state  \\{"n":1\\}  ← #${n}$`),
  );
  assert.ok(!t.timeline().includes("$meta"), "noise left out");
  assert.ok(t.timeline({ all: true }).includes("counter/$meta"));
  assert.equal(t.timeline({ filter: "home/counter/state", last: 1 }).split("\n").length, 1);
});

test("harness: why() follows the causes back, through a foreign message that has no x-id", async () => {
  const t = await harness({
    services: [
      defineService({
        id: "lamp",
        state: { on: false },
        setup(ctx) {
          ctx.on("mqtt:zigbee2mqtt/button", (m) => ctx.setState({ on: m.payload.action === "on" }));
        },
      }),
    ],
  });
  await t.publish("zigbee2mqtt/button", { action: "on" });
  const why = t.why("lamp");
  assert.equal(why.length, 2);
  assert.match(why[0]!, /lamp +lamp\/state  \{"on":true\}  ← #\d+$/);
  assert.match(why[1]!, /outside +zigbee2mqtt\/button  \{"action":"on"\}$/);
  assert.deepEqual(t.why("zigbee2mqtt/button").length, 1, "a topic works too");
});

test("a service file that does not parse: the error says which file and line, not the copy the host imported", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "svc-"));
  try {
    writeFileSync(join(dir, "broken.ts"), 'export default {\n  id: "x",\n  oops(\n};\n');
    const t = await harness();
    const err: any = await t.host.loadFile(join(dir, "broken.ts")).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, "it does not load");
    assert.match(err.message, /broken\.ts:4\b/);
    assert.doesNotMatch(err.message, /\.broken\.ts\./);
    writeFileSync(join(dir, "cut.ts"), 'export default { id: "x" };\nconst x = (\n'); // one error only
    assert.match(
      (
        await t.host.loadFile(join(dir, "cut.ts")).then(
          () => null,
          (e) => e,
        )
      )?.message,
      /cut\.ts:[23]\b/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ stopping: the old instance is done
test("after a restart, a late answer in the old instance changes nothing: state, store, timers, events, publishes", async () => {
  const t = await harness();
  const s = defineService({
    id: "z",
    state: { starts: 0, reply: null as string | null },
    events: { late: "a late answer" },
    timers: {
      t(ctx) {
        ctx.setState({ reply: "timer of the old instance" });
      },
    },
    setup(ctx) {
      ctx.setState({ starts: ctx.state.starts + 1 });
      if (ctx.state.starts > 1) return;
      // a request that hangs, and answers 3 min later (an outside timeout)
      setTimeout(() => {
        ctx.setState({ reply: "old" });
        (ctx.setStore as any)({ old: true });
        ctx.emit("late");
        ctx.timer("t").in(1000);
        ctx.mqtt.publish("elsewhere/x", 1);
        ctx.every(1000, () => ctx.setState({ reply: "every" }));
      }, 180000);
    },
  });
  await t.start(s);
  await t.advance("1m");
  await t.host.restart("z", "test");
  await t.advance("5m");
  assert.deepEqual(
    t.retained("home/z/state"),
    { starts: 2, reply: null },
    "the broker has the new instance's state",
  );
  assert.equal(t.retained("home/z/$store")?.old, undefined);
  assert.deepEqual(t.retained("home/z/$store")?.$timers ?? {}, {});
  assert.equal(t.events("z", "late").length, 0);
  assert.equal(t.messages("elsewhere/x").length, 0);
  await t.restart({ downFor: "1m" });
  await t.advance("5s");
  assert.equal(
    t.state("z").reply,
    null,
    "no timer of the old instance comes back after a crash either",
  );
});

test("stopping cancels the service's HTTP requests in flight; afterwards its HTTP and calls fail", async () => {
  const t = await harness();
  t.http.on("GET", "slow.example", () => new Promise(() => {})); // never answers
  let result: any = null,
    ctxOld: any = null;
  await t.start(
    defineService({
      id: "h",
      setup(ctx) {
        ctxOld = ctx;
        ctx.http.request("http://slow.example/x", { timeoutMs: 600000 }).then(
          () => {
            result = "answered";
          },
          (e) => {
            result = e.message;
          },
        );
      },
    }),
  );
  await t.advance("10s");
  assert.equal(result, null, "still waiting");
  await t.instance("h").stop();
  await t.settle();
  assert.match(String(result), /^cancelled: h stopped/);
  await assert.rejects(
    ctxOld.http.request("http://slow.example/y"),
    /h stopped: HTTP http:\/\/slow\.example\/y not done/,
  );
  await assert.rejects(ctxOld.call("other", "x"), (e: any) => {
    assert.equal(e.code, "stopped");
    assert.equal(e.message, "other.x: h stopped: call not done");
    return true;
  });
});

test("ctx.onStop: cleanups run (last first) and are awaited before the restarted instance starts", async () => {
  const t = await harness();
  const order: string[] = [];
  await t.start(
    defineService({
      id: "c",
      state: { starts: 0 },
      setup(ctx) {
        const n = ctx.state.starts + 1;
        ctx.setState({ starts: n });
        order.push(`start ${n}`);
        ctx.onStop(() => {
          order.push(`first ${n}`);
        });
        ctx.onStop(
          () =>
            new Promise<void>((r) =>
              setTimeout(() => {
                order.push(`slow ${n}`);
                r();
              }, 2000),
            ),
        );
      },
    }),
  );
  const p = t.host.restart("c", "test");
  await t.advance("3s");
  await p;
  assert.deepEqual(
    order,
    ["start 1", "slow 1", "first 1", "start 2"],
    "the last registered first, each awaited",
  );
});

test("a cleanup that hangs (stop() or onStop) is given up after stopDeadlineMs: the service starts again", async () => {
  const t = await harness();
  let starts = 0;
  await t.start(
    defineService({
      id: "d",
      stop: () => new Promise(() => {}),
      setup(ctx) {
        starts++;
        ctx.onStop(() => new Promise(() => {}));
      },
    }),
  );
  const p = t.host.restart("d", "test");
  await t.advance("4s");
  assert.equal(starts, 1, "still waiting for the cleanup");
  await t.advance("2s");
  await p;
  assert.equal(starts, 2);
  assert.ok(
    t.logs.some((l: string) => /stopping: onStop #1, stop\(\) still running after 5 s/.test(l)),
    "and says what it left",
  );
});

test("a crash (kill -9): every service's $status reads offline (its last will) until it is back", async () => {
  const t = await harness();
  await t.start(
    defineService({ id: "a", state: {} }),
    defineService({
      id: "parent",
      state: {},
      async setup(ctx) {
        await ctx.provide(defineService({ id: "device/child", state: {} }));
      },
    }),
  );
  const statuses = (id: string) => t.messages(`home/${id}/$status`).map((m) => m.text);
  assert.equal(t.retained("home/a/$status"), "online");
  await t.restart({ services: [] }); // dies, and comes back with no services
  for (const id of ["a", "parent", "device/child"])
    assert.equal(t.retained(`home/${id}/$status`), "offline", id);
  await t.start(defineService({ id: "a", state: {} }));
  assert.equal(t.retained("home/a/$status"), "online");
  assert.deepEqual(statuses("a").slice(-2), ["offline", "online"]);
});

test("a clean stop or an unloaded service fires no will: no offline after the fact", async () => {
  const t = await harness();
  await t.start(defineService({ id: "a", state: {} }));
  const before = t.messages("home/a/$status").length;
  t.host.endWills();
  await t.settle();
  assert.equal(t.messages("home/a/$status").length, before);
  assert.equal(t.retained("home/a/$status"), "online");
});

test("a status will that drops while the runtime lives: the broker says offline, the runtime says online again", async () => {
  const t = await harness();
  await t.start(defineService({ id: "a", state: {} }));
  const holder = [...t.broker.clients].find((c: any) => c.clientId.endsWith("-w1")) as any;
  holder.kill(); // the broker publishes the will
  await t.settle();
  assert.equal(t.retained("home/a/$status"), "offline");
  holder.emit("connect", {}); // it comes back
  await t.settle();
  assert.equal(t.retained("home/a/$status"), "online");
});

test("provideAll: a list of children; one that fails is reported and tried again; unprovide stops one for good", async () => {
  const t = await harness();
  let breaks = true;
  const child = (id: string) =>
    defineService({
      id,
      state: {},
      setup() {
        if (id === "dev/b" && breaks) throw new Error("not yet");
      },
    });
  let last: any;
  await t.start(
    defineService({
      id: "hub",
      state: {},
      commands: {
        list: {
          doc: "",
          args: { ids: { type: "array", of: { type: "string" }, required: true } },
          run: async (ctx, { ids }) => {
            last = await ctx.provideAll(ids.map(child));
          },
        },
        drop: {
          doc: "",
          args: { id: { type: "string", required: true } },
          run: (ctx, { id }) => ctx.unprovide(id),
        },
      },
    }),
  );
  await t.call("hub", "list", { ids: ["dev/a", "dev/b"] });
  assert.deepEqual(
    last.failed.map((f: any) => f.id),
    ["dev/b"],
  );
  assert.equal(t.retained("home/dev/a/$status"), "online");
  breaks = false;
  await t.call("hub", "list", { ids: ["dev/a", "dev/b"] });
  assert.deepEqual(last.failed, []);
  assert.equal(t.retained("home/dev/b/$status"), "online");
  await t.call("hub", "drop", { id: "dev/a" });
  assert.equal(t.retained("home/dev/a/$status"), undefined);
  assert.ok(!t.host.instances.has("dev/a"));
  await t.restart();
  assert.equal(t.retained("home/dev/a/$status"), undefined, "a will ended cleanly: no offline");
});

test("provide refuses an id that already runs; provideAll starts again a child whose description changed", async () => {
  const t = await harness();
  const starts: string[] = [];
  const cam = (title: string) =>
    defineService({ id: "cam/a", title, state: {}, setup: () => void starts.push(title) });
  await t.start(defineService({ id: "cam/a", title: "loose", state: {} }));
  let error = "";
  await t.start(
    defineService({
      id: "cams",
      state: {},
      commands: {
        list: {
          doc: "",
          args: { title: { type: "string", required: true } },
          run: async (ctx, { title }) => {
            const r = await ctx.provideAll([cam(title)]);
            error = r.failed[0]?.error ?? "";
          },
        },
      },
    }),
  );
  await t.call("cams", "list", { title: "A" });
  assert.match(error, /already runs here/);
  await t.stop("cam/a");
  await t.call("cams", "list", { title: "A" });
  await t.call("cams", "list", { title: "A" });
  assert.deepEqual(starts, ["A"], "the same description: left running");
  await t.call("cams", "list", { title: "B" });
  assert.deepEqual(starts, ["A", "B"]);
  assert.equal(t.meta("cam/a").title, "B");
  assert.equal(t.retained("home/cam/a/$status"), "online");
});

test("ctx.loop with a beat arms its watchdog when it starts: a first round that hangs trips it", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "stuck",
      state: {},
      watchdogs: { poll: { doc: "", staleMs: 60_000 } },
      setup(ctx) {
        ctx.loop("poll", { every: 1000, beat: "poll", work: () => new Promise(() => {}) });
      },
    }),
  );
  await t.advance("3m");
  assert.ok(t.events("stuck", "watchdog").length >= 1);
});

test("ctx.loop: in(ms) moves the next round, earlier or later", async () => {
  const t = await harness();
  const rounds: number[] = [];
  const t0 = Date.now();
  let handle: any;
  await t.start(
    defineService({
      id: "l",
      state: {},
      setup(ctx) {
        handle = ctx.loop("p", { every: 60_000, work: () => void rounds.push(Date.now() - t0) });
      },
      commands: { soon: { doc: "", run: () => handle.in(5000) } },
    }),
  );
  await t.call("l", "soon");
  await t.advance("6s");
  assert.deepEqual(rounds, [0, 5000]);
  await t.advance("60s");
  assert.deepEqual(rounds, [0, 5000, 65000]);
});

test("onSettings with live and restart-needing settings: ctx.restart() for the latter", async () => {
  const t = await harness();
  let starts = 0;
  await t.start(
    defineService({
      id: "mixed",
      state: {},
      settings: {
        minutes: { type: "number", default: 5, live: true, doc: "" },
        host: { type: "string", default: "a", doc: "" },
      },
      setup() {
        starts++;
      },
      onSettings(ctx, changed) {
        if (changed.includes("host")) ctx.restart();
      },
    }),
  );
  await t.settings("mixed", { minutes: 7 });
  assert.equal(starts, 1);
  await t.settings("mixed", { host: "b" });
  await t.advance("100ms");
  assert.equal(starts, 2);
  assert.equal(t.instance("mixed").settings.host, "b");
});

test("t.call can call as another service: the command sees meta.from", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "lender",
      state: {},
      commands: { who: { doc: "", run: (_ctx, _a, meta) => meta.from ?? null } },
    }),
  );
  assert.equal(await t.call("lender", "who", {}, { from: "escenas" }), "escenas");
  assert.equal(await t.call("lender", "who"), null, "a person's call: no service");
});

test("a crash (kill -9) runs no cleanup; onStop after the stop runs at once", async () => {
  const t = await harness();
  const ran = [] as string[];
  let ctxOld: any;
  await t.start(
    defineService({
      id: "k",
      setup(ctx) {
        ctxOld ??= ctx;
        ctx.onStop(() => {
          ran.push("cleanup");
        });
      },
    }),
  );
  await t.restart({ downFor: "1s" });
  assert.equal(ran.length, 0, "no cleanup in a crash");
  ctxOld.onStop(() => {
    ran.push("late");
  });
  await t.settle();
  assert.deepEqual(ran, ["late"]);
});

test("a clean shutdown stops the services together: as long as the slowest cleanup, not the sum", async () => {
  const t = await harness();
  const slow = (id: string) =>
    defineService({
      id,
      setup(ctx) {
        ctx.onStop(() => new Promise<void>((r) => setTimeout(r, 2000)));
      },
    });
  await t.start(slow("a"), slow("b"), slow("c"));
  let done = false;
  const p = t.host.stopAll().then(() => {
    done = true;
  });
  await t.advance("2100ms");
  assert.equal(done, true, "2 s, not 6");
  await p;
  assert.deepEqual(
    ["a", "b", "c"].map((id) => t.instance(id).stopped),
    [true, true, true],
  );
});

test("hot reload: a service reloads, a helper reloads its users; packages, types, tests, tools and hidden files do nothing", () => {
  const d = "/app/services";
  const cases: [string, string][] = [
    ["hello.ts", "reload"],
    ["lib/words.ts", "helper"],
    ["_shared.ts", "helper"],
    ["bridge-devices.json", "helper"],
    ["node_modules/greeting/index.js", "ignore"],
    ["node_modules/.bin/x.js", "ignore"],
    ["package.json", "ignore"],
    ["package-lock.json", "ignore"],
    ["tsconfig.json", "ignore"],
    ["bun.lock", "ignore"],
    ["services.d.ts", "ignore"],
    ["hello.test.ts", "ignore"],
    [".hello.ts.1234_5.ts", "ignore"],
    ["lib/.words.ts.studio-0a1b2c", "ignore"],
    ["lib/.words.0123456789ab.ts", "ignore"],
    ["tools/pair-tv.ts", "ignore"],
    ["notes.md", "ignore"],
    ["../elsewhere.ts", "ignore"],
  ];
  for (const [f, want] of cases) assert.equal(watchAction(d, `${d}/${f}`), want, f);
});

test("GET /healthz: 200 with the services while the broker is connected, 503 without it", async () => {
  const t = await harness();
  await t.start({ id: "a", state: {} });
  assert.deepEqual(health(t.host), { status: 200, body: { ok: true, broker: true, services: 1 } });
  t.host.bus.connected = false; // what the bus sets when the connection is lost
  assert.equal(health(t.host).status, 503);
  t.host.bus.connected = true;
});

test("generated types leave runtimes out: a live runtime and gen-types write the same file", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "types-"));
  try {
    const svc = {
      id: "a",
      kind: "automation",
      title: "A",
      doc: "",
      provides: [],
      state: {},
      commands: {},
      events: {},
    };
    const rt = {
      id: "runtime/devloop",
      kind: "runtime",
      title: "Runtime devloop",
      doc: "",
      provides: [],
      state: { dryRun: false },
      commands: { stats: { doc: "x", args: {} } },
      events: {},
    };
    writeTypes([svc], join(dir, "offline.d.ts"));
    writeTypes([svc, rt], join(dir, "live.d.ts"));
    const live = readFileSync(join(dir, "live.d.ts"), "utf8");
    assert.equal(live, readFileSync(join(dir, "offline.d.ts"), "utf8"));
    assert.doesNotMatch(live, /runtime\/devloop/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a broker with a login: the user from BROKER_USERNAME, the password a secret, never in the logs", () => {
  assert.deepEqual(brokerLogin({}), {}, "no user: no login");
  assert.deepEqual(brokerLogin({ BROKER_USERNAME: "house", BROKER_PASSWORD: "pw" }), {
    username: "house",
    password: "pw",
  });
  assert.deepEqual(brokerLogin({ BROKER_USERNAME: " house ", SECRETS_DIR: "/nonexistent" }), {
    username: "house",
    password: undefined,
  });
  assert.equal(redact("mqtt://house:s3cret@broker:1883"), "mqtt://house:***@broker:1883");
  assert.equal(redact("mqtt://broker:1883"), "mqtt://broker:1883");
});

// ------------------------------------------------------------------ faults found in use
test("a setup that subscribes and then throws runs no handler and publishes nothing", async () => {
  const t = await harness();
  const ran: string[] = [];
  await assert.rejects(
    t.start(
      defineService({
        id: "half",
        state: { n: 0 },
        setup(ctx) {
          ctx.on("mqtt:x/in", () => {
            ran.push("handler");
            ctx.setState({ n: 1 });
          });
          ctx.setState({ n: 2 });
          throw new Error("half saved");
        },
      }),
    ),
    /half saved/,
  );
  await t.publish("x/in", { a: 1 });
  assert.deepEqual(ran, []);
  assert.equal(
    t.messages("home/half/state").filter((m) => m.payload?.n).length,
    0,
    "what the failed setup wrote is not published",
  );
});

test("ctx.every skips a tick while the previous one is queued or running", async () => {
  const t = await harness();
  let ticks = 0;
  await t.start(
    defineService({
      id: "poll",
      setup(ctx) {
        ctx.every(200, async () => {
          ticks++;
          await new Promise((r) => setTimeout(r, 1000)); // a slow tick
        });
      },
    }),
  );
  await t.advance("5s");
  assert.ok(ticks >= 4 && ticks <= 5, `${ticks} ticks in 5 s, one at a time`);
  const queued = t.instance("poll").health.turns;
  assert.ok(queued <= 6, `${queued} turns: no backlog`);
});

test("an equal setState publishes nothing; a store changed in place is saved at the end of the turn", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "eq",
      state: { on: false },
      store: { seen: [] as string[] },
      commands: {
        same: { doc: "", run: (ctx) => ctx.setState({ on: ctx.state.on }) },
        flip: { doc: "", run: (ctx) => ctx.setState({ on: !ctx.state.on }) },
        note: {
          doc: "",
          args: { x: { type: "string", required: true } },
          run: (ctx, { x }) => {
            ctx.store.seen.push(x); // in place, no setStore
          },
        },
      },
    }),
  );
  const states = () => t.messages("home/eq/state").length;
  const before = states();
  await t.call("eq", "same");
  await t.call("eq", "same");
  assert.equal(states(), before, "nothing changed: nothing sent");
  await t.call("eq", "flip");
  assert.equal(states(), before + 1);
  await t.call("eq", "note", { x: "a" });
  assert.deepEqual(t.retained("home/eq/$store").seen, ["a"]);
});

test("alwaysPublish: a device that reports the same values again is still heard", async () => {
  const t = await harness();
  const d = await t.device("lamp", { state: "OFF" });
  const n = () => t.messages("home/device/lamp/state").length;
  const before = n();
  await t.call("device/lamp", "get");
  assert.equal(n(), before + 1, "the same state again, published");
  d.silent();
  await t.call("device/lamp", "get");
  assert.equal(n(), before + 1, "a silent device reports nothing");
});

test("a dry run answers a blocked request with dryRun: true; a request marked read is sent", async () => {
  const t = await harness({ dryRun: true });
  t.http.on("POST", "api.example.com/search", { hits: 3 });
  let out: any = {};
  await t.start(
    defineService({
      id: "dry",
      commands: {
        go: {
          doc: "",
          async run(ctx) {
            const write = await ctx.http.request("https://api.example.com/write", {
              json: { a: 1 },
            });
            const read = await ctx.http.request("https://api.example.com/search", {
              json: { q: "x" },
              read: true,
            });
            out = { write, read: read.body, dry: ctx.dryRun };
          },
        },
      },
    }),
  );
  await t.call("dry", "go");
  assert.equal(out.write.status, 200);
  assert.equal(out.write.dryRun, true);
  assert.deepEqual(out.read, { hits: 3 });
  assert.equal(out.dry, true);
  assert.equal(t.http.to("/write").length, 0, "never sent");
});

test("the fake HTTP client is the real one: as buffer/text/json/stream, timeoutMs, a sequence, remove", async () => {
  const t = await harness();
  t.http.on("GET", "x.test/json", { a: 1 });
  t.http.on("GET", "x.test/slow", () => new Promise(() => {}));
  t.http.sequence("GET", "x.test/seq", [new Error("down"), { n: 2 }]);
  t.http.on("GET", "x.test/bad", { status: 502, body: "Bad Gateway" });
  const r: any = {};
  await t.start(
    defineService({
      id: "h",
      commands: {
        go: {
          doc: "",
          async run(ctx) {
            r.buf = (await ctx.http.request("http://x.test/json", { as: "buffer" })).body;
            r.text = (await ctx.http.request("http://x.test/json", { as: "text" })).body;
            const s = (await ctx.http.request("http://x.test/json", { as: "stream" })).body as any;
            r.chunks = [];
            for await (const c of s) r.chunks.push(String(c));
            r.slow = await ctx.http
              .request("http://x.test/slow", { timeoutMs: 2000 })
              .catch((e) => e.message);
            r.seq1 = await ctx.http.request("http://x.test/seq").catch((e) => e.message);
            r.seq2 = (await ctx.http.request("http://x.test/seq")).body;
            r.bad = await ctx.http
              .request("http://x.test/bad", { as: "json" })
              .catch((e) => e.message);
          },
        },
      },
    }),
  );
  await t.call("h", "go");
  assert.ok(Buffer.isBuffer(r.buf));
  assert.equal(String(r.buf), '{"a":1}');
  assert.equal(r.text, '{"a":1}');
  assert.deepEqual(r.chunks, ['{"a":1}']);
  assert.match(r.slow, /no answer from http:\/\/x\.test\/slow in 2 s/);
  assert.equal(r.seq1, "down");
  assert.deepEqual(r.seq2, { n: 2 });
  assert.equal(r.bad, "HTTP 502", "the status, not a parse error");
  t.http.remove("GET", "x.test/json");
  await assert.rejects(t.host.io.http.request("http://x.test/json"), /no fake HTTP answer/);
});

test("ctx.get leaves its trace in $wiring", async () => {
  const t = await harness();
  await t.fake({ id: "sun", state: { dark: true } });
  await t.start(
    defineService({
      id: "reader",
      commands: { look: { doc: "", run: (ctx) => ctx.get("sun" as any) } },
    }),
  );
  assert.deepEqual(await t.call("reader", "look"), { dark: true });
  await t.advance("2s");
  assert.ok(t.retained("home/reader/$wiring").in.includes("sun/state"));
});

// ------------------------------------------------------------------ change a running house safely
test("settings: time, url and pattern are checked and normalised; validateSettings rules across fields", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "s",
      settings: {
        from: { type: "string", format: "time", default: "22:00", doc: "" },
        to: { type: "string", format: "time", default: "07:00", doc: "" },
        server: { type: "string", format: "url", default: "http://media.local:8096", doc: "" },
        code: { type: "string", pattern: "[A-Z]{3}", default: "ABC", doc: "" },
      },
      validateSettings: (s) => (s.from === s.to ? "from and to cannot be the same" : true),
    }),
  );
  const r = await t.settings("s", { from: "9:05", server: "http://media.local:8096/" });
  assert.equal(r.from, "09:05");
  assert.equal(r.server, "http://media.local:8096");
  await assert.rejects(t.call("s", "settings", { from: "99:99" }), /from must be a time/);
  await assert.rejects(t.call("s", "settings", { code: "abc" }), /code must match/);
  await assert.rejects(t.call("s", "settings", { from: "07:00" }), /cannot be the same/);
  assert.equal(t.instance("s").settings.from, "09:05", "a refused change changes nothing");
});

test("settings: a live setting changes ctx.settings without a restart", async () => {
  const t = await harness();
  let setups = 0;
  await t.start(
    defineService({
      id: "tune",
      settings: {
        minutes: { type: "number", default: 5, live: true, doc: "" },
        host: { type: "string", default: "a.local", doc: "" },
      },
      commands: { read: { doc: "", run: (ctx) => ctx.settings.minutes } },
      setup() {
        setups++;
      },
    }),
  );
  await t.settings("tune", { minutes: 7 });
  assert.equal(await t.call("tune", "read"), 7);
  assert.equal(setups, 1, "not restarted");
  await t.settings("tune", { host: "b.local" });
  assert.equal(setups, 2, "a setting that is not live restarts it");
});

test("settings: fromHome follows the house's facts until someone sets it", async () => {
  const t = await harness({ home: { quiet: { from: "23:00" } } });
  await t.start(
    defineService({
      id: "q",
      settings: {
        quietFrom: {
          type: "string",
          format: "time",
          fromHome: "quiet.from",
          default: "22:00",
          doc: "",
        },
      },
      commands: { read: { doc: "", run: (ctx) => ctx.settings.quietFrom } },
    }),
  );
  assert.equal(await t.call("q", "read"), "23:00");
  await t.setState("home", { quiet: { from: "23:30" } });
  await t.advance("1s");
  assert.equal(await t.call("q", "read"), "23:30", "the house changed: it follows");
  await t.settings("q", { quietFrom: "21:00" });
  await t.setState("home", { quiet: { from: "20:00" } });
  await t.advance("1s");
  assert.equal(await t.call("q", "read"), "21:00", "set here: its own");
});

test("each service's log lines are on home/<id>/$log, for any client", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "talk",
      setup(ctx) {
        ctx.warn("something to see");
      },
    }),
  );
  const lines = t.messages("home/talk/$log").map((m) => m.payload);
  assert.ok(lines.some((l) => l.level === "warn" && l.text.includes("something to see")));
  assert.equal(t.messages("home/talk/$log")[0]!.retain, false);
});

test("volatile state: reset when the service stops and when it starts after a crash", async () => {
  const t = await harness();
  const svc = defineService({
    id: "lnk",
    state: { connected: false, count: 0 },
    volatile: { connected: false },
    commands: { up: { doc: "", run: (ctx) => ctx.setState({ connected: true, count: 1 }) } },
  });
  await t.start(svc);
  await t.call("lnk", "up");
  assert.equal(t.retained("home/lnk/state").connected, true);
  await t.restart(); // kill -9: the retained state says connected
  assert.equal(t.state("lnk").connected, false, "not connected until it is");
  assert.equal(t.state("lnk").count, 1, "the rest is kept");
  await t.call("lnk", "up");
  await t.stop("lnk");
  assert.equal(t.retained("home/lnk/state").connected, false, "a clean stop says so");
});

// ------------------------------------------------------------------ the service kit
test("local: memory per instance, fresh after a restart", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "mem",
      local: () => ({ hits: 0 }),
      commands: { hit: { doc: "", run: (ctx) => ++ctx.local.hits } },
    }),
  );
  await t.call("mem", "hit");
  assert.equal(await t.call("mem", "hit"), 2);
  await t.restart();
  assert.equal(await t.call("mem", "hit"), 1);
});

test("background, sleep and signal: work outside the turn comes back in it; a stop ends it", async () => {
  const t = await harness();
  const log: string[] = [];
  await t.start(
    defineService({
      id: "bg",
      state: { result: null as any },
      commands: {
        start: {
          doc: "",
          run(ctx) {
            ctx.background(
              async () => {
                await ctx.sleep(5000);
                return 42;
              },
              (o) => {
                log.push(`then ${o.ok}`);
                if (o.ok) ctx.setState({ result: o.value });
              },
            );
            log.push("turn over");
          },
        },
        wait: {
          doc: "",
          async run(ctx) {
            const ok = await ctx.sleep(60000);
            log.push(`slept ${ok} ${ctx.signal.aborted}`);
          },
          concurrent: true,
        },
      },
    }),
  );
  await t.call("bg", "start");
  assert.deepEqual(log, ["turn over"]);
  await t.advance("5s");
  assert.equal(t.state("bg").result, 42);
  void t.callRaw("bg", "wait").catch(() => {});
  await t.advance("1s");
  await t.stop("bg");
  assert.ok(log.includes("slept false true"), log.join("; "));
});

test("ctx.loop: failed() says the error in a turn, beatAlways keeps the watchdog quiet while it backs off, retryAfterMs is honoured", async () => {
  const t = await harness();
  const starts: number[] = [];
  let mode: "ok" | "fail" | "busy" = "fail";
  await t.start(
    defineService({
      id: "poller",
      state: { error: null as string | null },
      watchdogs: { poll: { doc: "", staleMs: 90_000 } },
      setup(ctx) {
        ctx.loop("poll", {
          every: 10_000,
          backoff: { min: 1000, max: 8000 },
          beat: "poll",
          beatAlways: true,
          work: () => {
            starts.push(Date.now());
            if (mode === "fail") throw new Error("down");
            if (mode === "busy") throw Object.assign(new Error("busy"), { retryAfterMs: 60_000 });
            return 1;
          },
          run: () => ctx.setState({ error: null }),
          failed: (error, n) => ctx.setState({ error: `${error} (${n})` }),
        });
      },
    }),
  );
  assert.equal(t.state("poller").error, "down (1)");
  await t.advance("2m"); // failing all along: backing off to 8 s, beating each round
  assert.equal(t.events("poller", "watchdog").length, 0);
  assert.match(t.state("poller").error, /^down \(\d+\)$/);
  mode = "busy";
  await t.advance("8s");
  const at = starts.at(-1)!;
  await t.advance("50s");
  assert.equal(starts.at(-1), at, "waits the 60 s it was told");
  mode = "ok";
  await t.advance("11s");
  assert.equal(t.state("poller").error, null);
});

test("ctx.loop: one round at a time, work outside the turn, backoff on failure, now() on demand, ends with the service", async () => {
  const t = await harness();
  let rounds = 0,
    fail = false;
  const at: number[] = [];
  let loop: any;
  await t.start(
    defineService({
      id: "lp",
      state: { last: 0 },
      watchdogs: { poll: { doc: "", staleMs: 60000 } },
      commands: { refresh: { doc: "", run: () => loop.now() } },
      setup(ctx) {
        loop = ctx.loop("poll", {
          every: 10000,
          backoff: { min: 1000, max: 8000 },
          beat: "poll",
          async work() {
            rounds++;
            at.push(Date.now());
            await new Promise((r) => setTimeout(r, 500));
            if (fail) throw new Error("device away");
            return rounds;
          },
          run: (n) => ctx.setState({ last: n }),
        });
      },
    }),
  );
  await t.advance("1s");
  assert.equal(t.state("lp").last, 1);
  await t.advance("10s");
  assert.equal(t.state("lp").last, 2);
  fail = true;
  const from = at.length;
  await t.advance("30s");
  const gaps = at
    .slice(from)
    .map((x, i, a) => (i ? x - a[i - 1]! : 0))
    .slice(1);
  assert.ok(gaps[0]! < gaps[gaps.length - 1]!, `backs off: ${gaps.join(", ")}`);
  assert.equal(loop.error, "device away");
  assert.equal(t.logs.filter((l) => l.includes("loop poll: device away")).length, 1, "said once");
  fail = false;
  await t.advance("10s");
  assert.equal(loop.failures, 0);
  const n = rounds;
  await t.call("lp", "refresh");
  await t.advance("1s");
  assert.equal(rounds, n + 1, "now() runs a round at once");
  await t.stop("lp");
  const m = rounds;
  await t.advance("1m");
  assert.equal(rounds, m, "ends with the service");
});

test("call errors carry a code; the reason without the service.command prefix", async () => {
  const t = await harness();
  await t.fake({
    id: "dev",
    commands: {
      boom: () => {
        throw new Error("no way");
      },
    },
  });
  const seen: any[] = [];
  await t.start(
    defineService({
      id: "caller",
      commands: {
        go: {
          doc: "",
          async run(ctx) {
            for (const [s, c, a] of [
              ["dev", "boom", {}],
              ["dev", "nope", {}],
              ["ghost", "x", {}],
            ] as const)
              await ctx
                .call(s as any, c as any, a)
                .catch((e: any) => seen.push([e.code, e.reason]));
          },
        },
      },
    }),
  );
  t.host.callTimeoutMs = 500;
  await t.call("caller", "go");
  assert.deepEqual(seen[0], ["failed", "no way"]);
  assert.equal(seen[1][0], "unknown");
  assert.equal(seen[2][0], "not_running");
});

test("watch changesOnly skips the replayed value; latest reads without a turn; until waits for a state", async () => {
  const t = await harness();
  const lamp = await t.fake({ id: "lamp", state: { on: false } });
  const changes: boolean[] = [];
  let waited: any = null;
  await t.start(
    defineService({
      id: "w",
      commands: {
        peek: { doc: "", run: (ctx) => ctx.latest("lamp" as any)?.on },
        wait: {
          doc: "",
          concurrent: true,
          async run(ctx) {
            waited = await ctx
              .until("lamp" as any, (s: any) => s.on === true, 5000)
              .catch((e: any) => e.code);
          },
        },
      },
      setup(ctx) {
        ctx.watch("lamp" as any, (s: any) => changes.push(s.on), { changesOnly: true });
      },
    }),
  );
  assert.deepEqual(changes, [], "the replayed value is not a change");
  assert.equal(await t.call("w", "peek"), false);
  void t.callRaw("w", "wait");
  await t.advance("1s");
  await lamp.set({ on: true });
  assert.deepEqual(changes, [true]);
  assert.equal(await t.call("w", "peek"), true);
  assert.deepEqual(waited, { on: true });
  await lamp.set({ on: false });
  void t.callRaw("w", "wait");
  await t.advance("6s");
  assert.equal(waited, "timeout");
});

test("watch fields: only a change of those fields calls it; the same report again, or another field, does not", async () => {
  const t = await harness();
  const door = await t.device("door", { contact: true, linkquality: 120 });
  const seen: any[] = [];
  await t.start(
    defineService({
      id: "w",
      setup(ctx) {
        ctx.watch("device/door" as any, (s: any) => seen.push(s.contact), { fields: ["contact"] });
      },
    }),
  );
  assert.deepEqual(seen, [true], "the current state, once");
  await door.set({ contact: true, linkquality: 96 }); // a report with nothing new for it
  await door.set({ contact: true, linkquality: 96 }); // the very same report again
  assert.deepEqual(seen, [true]);
  await door.set({ contact: false });
  await door.set({ contact: false, battery: 90 });
  await door.set({ contact: true });
  assert.deepEqual(seen, [true, false, true]);
});

test("watch fields with changesOnly: the replay is what the first change is measured against, per id", async () => {
  const t = await harness();
  const a = await t.device("hall", { occupancy: true, illuminance: 10 });
  const b = await t.device("stairs", { occupancy: false, illuminance: 3 });
  const seen: string[] = [];
  await t.start(
    defineService({
      id: "w",
      setup(ctx) {
        ctx.watch("device/+" as any, (s: any, id: string) => seen.push(`${id}=${s.occupancy}`), {
          fields: ["occupancy"],
          changesOnly: true,
        });
      },
    }),
  );
  assert.deepEqual(seen, [], "the replay is no change");
  await a.set({ occupancy: true, illuminance: 12 }); // still somebody there (the P1 repeats it)
  await b.set({ occupancy: false, illuminance: 4 });
  assert.deepEqual(seen, []);
  await b.set({ occupancy: true });
  await a.set({ occupancy: false });
  assert.deepEqual(seen, ["device/stairs=true", "device/hall=false"]);
});

test("a timer with due: armed after setup and after every turn from what due() says; null cancels it", async () => {
  const t = await harness({ at: "2026-12-10T18:00:00Z" });
  const runs: string[] = [];
  await t.start(
    defineService({
      id: "door",
      store: { openedAt: 0, said: 0 },
      commands: {
        open: { doc: "", run: (ctx) => ctx.setStore({ openedAt: Date.now(), said: 0 }) },
        close: { doc: "", run: (ctx) => ctx.setStore({ openedAt: 0 }) },
      },
      timers: {
        remind: {
          // a minute after the opening, then every 5 min, three times
          due: (ctx) =>
            ctx.store.openedAt && ctx.store.said < 3
              ? ctx.store.openedAt + 60e3 + ctx.store.said * 300e3
              : null,
          run(ctx) {
            runs.push(new Date().toISOString().slice(11, 19));
            ctx.setStore({ said: ctx.store.said + 1 });
          },
        },
      },
    }),
  );
  assert.equal(t.store("door").$timers.remind, undefined, "not due: no timer");
  await t.call("door", "open");
  assert.equal(t.store("door").$timers.remind.at, Date.parse("2026-12-10T18:01:00Z"));
  await t.advance("20m");
  assert.deepEqual(runs, ["18:01:00", "18:06:00", "18:11:00"]);
  assert.equal(t.store("door").$timers.remind, undefined);
  await t.call("door", "open");
  await t.advance("30s");
  await t.call("door", "close");
  assert.equal(t.store("door").$timers.remind, undefined, "closed: cancelled");
  await t.advance("10m");
  assert.equal(runs.length, 3);
});

test("a timer with due fires once for a time: a run that changes nothing is not run again for it", async () => {
  const t = await harness();
  let runs = 0;
  const at = Date.now() + 60e3;
  await t.start(
    defineService({
      id: "x",
      commands: { poke: { doc: "", run: () => {} } },
      timers: { once: { due: () => at, run: () => void runs++ } },
    }),
  );
  await t.advance("2m");
  await t.call("x", "poke"); // a turn: due() still answers the time it fired for
  await t.advance("2m");
  assert.equal(runs, 1);
});

test("a timer with due: a failing run is tried again with backoff, then due() decides again", async () => {
  const t = await harness();
  let tries = 0;
  await t.start(
    defineService({
      id: "x",
      store: { done: false },
      timers: {
        work: {
          due: (ctx) => (ctx.store.done ? null : Date.now() + 1000),
          run(ctx) {
            if (++tries < 3) throw new Error("not yet");
            ctx.setStore({ done: true });
          },
        },
      },
    }),
  );
  await t.advance("1m");
  assert.equal(tries, 3, "1 s, then again 5 s and 10 s later");
  assert.equal(t.store("x").$timers.work, undefined);
});

test("a timer with due survives a restart; it cannot be armed by hand; { run } without due is refused", async () => {
  const t = await harness();
  let runs = 0;
  const spec = defineService({
    id: "x",
    store: { at: 0 },
    commands: {
      plan: { doc: "", run: (ctx) => ctx.setStore({ at: Date.now() + 10 * 60e3 }) },
      byHand: { doc: "", run: (ctx) => ctx.timer("ping").in(1000) },
    },
    timers: { ping: { due: (ctx) => ctx.store.at || null, run: () => void runs++ } },
  });
  await t.start(spec);
  await t.call("x", "plan");
  await t.restart({ downFor: "15m" });
  assert.equal(runs, 1, "overdue after the restart: runs once");
  const r = await t.callRaw("x", "byHand");
  assert.match(String(r.error), /armed by its due\(\)/);
  await assert.rejects(
    t.start(defineService({ id: "y", timers: { bad: { run: () => {} } as any } })),
    /without due/,
  );
});

test("a timer with due is not armed while the service is idle, also after a command it refuses", async () => {
  const t = await harness();
  let runs = 0;
  await t.start(
    defineService({
      id: "x",
      requires: { secrets: ["KEY"] },
      commands: { poke: { doc: "", run: () => {} } },
      timers: { ping: { due: () => Date.now() + 1000, run: () => void runs++ } },
    }),
  );
  assert.equal((await t.callRaw("x", "poke")).code, "idle");
  assert.equal(t.store("x")?.$timers?.ping, undefined, "idle: no timer");
  await t.advance("1m");
  assert.equal(runs, 0);
});

test("a timer with due is armed after a concurrent command too", async () => {
  const t = await harness({ at: "2026-12-10T18:00:00Z" });
  await t.start(
    defineService({
      id: "x",
      store: { at: 0 },
      commands: {
        plan: {
          doc: "",
          concurrent: true,
          run: (ctx) => ctx.setStore({ at: Date.now() + 60e3 }),
        },
      },
      timers: {
        ping: { due: (ctx) => ctx.store.at || null, run: (ctx) => ctx.setStore({ at: 0 }) },
      },
    }),
  );
  await t.call("x", "plan");
  assert.equal(t.store("x").$timers.ping?.at, Date.parse("2026-12-10T18:01:00Z"));
});

test("a timer armed by hand before it had a due() runs once for the time both give", async () => {
  const at = Date.parse("2026-12-10T18:01:00Z");
  const t = await harness({
    at: "2026-12-10T18:00:00Z",
    store: { x: { at, $timers: { ping: { at, data: null } } } },
  });
  let runs = 0;
  await t.start(
    defineService({
      id: "x",
      store: { at: 0 },
      timers: { ping: { due: (ctx) => ctx.store.at || null, run: () => void runs++ } },
    }),
  );
  await t.advance("5m");
  assert.equal(runs, 1);
});

test("calls on someone's behalf: by and via reach the command's meta", async () => {
  const t = await harness();
  let meta: any = null;
  await t.start(
    defineService({
      id: "target",
      commands: { act: { doc: "", run: (_c, _a, m) => (meta = m) } },
    }),
    defineService({
      id: "asker",
      commands: {
        go: {
          doc: "",
          run: (ctx) => ctx.call("target" as any, "act", {}, { by: "alice", via: "voice" }),
        },
      },
    }),
  );
  await t.call("asker", "go");
  assert.equal(meta.by, "alice");
  assert.equal(meta.via, "voice");
  assert.equal(meta.from, "asker");
});

test("arguments with a default are given to run(); a union argument takes either shape", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "args",
      commands: {
        dim: {
          doc: "",
          args: {
            level: { type: "number", default: 50 },
            target: {
              type: "union",
              variants: [{ type: "string" }, { type: "array", of: { type: "string" } }],
            },
          },
          run: (_ctx, a) => a,
        },
      },
    }),
  );
  assert.deepEqual(await t.call("args", "dim", {}), { level: 50 });
  assert.deepEqual(await t.call("args", "dim", { target: ["a", "b"] }), {
    level: 50,
    target: ["a", "b"],
  });
  await assert.rejects(t.call("args", "dim", { target: 3 }), /target/);
});

test("timers by key: one durable timer per key; storeVersion migrates an older store once", async () => {
  const t = await harness({ store: { coll: { visits: ["a", "b"], $timers: {} } } });
  const fired: string[] = [];
  await t.start(
    defineService({
      id: "coll",
      store: { visits: {} as Record<string, number> },
      storeVersion: 1,
      migrate: (old: any, from: number) =>
        from === 0 ? { visits: Object.fromEntries(old.visits.map((v: string) => [v, 1])) } : old,
      timers: { forget: (_ctx, _data, key) => fired.push(String(key)) },
      commands: {
        arm: {
          doc: "",
          args: { who: { type: "string", required: true }, s: { type: "number", required: true } },
          run: (ctx, { who, s }) => {
            ctx.timer("forget", who).in(s * 1000);
          },
        },
      },
    }),
  );
  assert.deepEqual(t.store("coll").visits, { a: 1, b: 1 });
  assert.equal(t.store("coll").$version, 1);
  await t.call("coll", "arm", { who: "a", s: 10 });
  await t.call("coll", "arm", { who: "b", s: 20 });
  await t.call("coll", "arm", { who: "a", s: 30 }); // moves a's
  await t.restart();
  await t.advance("25s");
  assert.deepEqual(fired, ["b"]);
  await t.advance("10s");
  assert.deepEqual(fired, ["b", "a"]);
  assert.deepEqual(t.store("coll").visits, { a: 1, b: 1 }, "migrated once, not again");
});

test("storeVersion: a migration can move a value from the store into a setting, once", async () => {
  const t = await harness({ store: { tuned: { minutes: 9, $settings: {} } } });
  const tuned = defineService({
    id: "tuned",
    settings: { minutes: { type: "number", default: 5, live: true, doc: "" } },
    storeVersion: 1,
    migrate: ({ minutes, ...rest }: any) => ({
      ...rest,
      $settings: { ...rest.$settings, ...(minutes !== undefined ? { minutes } : {}) },
    }),
    commands: { minutes: { doc: "", run: (ctx) => ctx.settings.minutes } },
  });
  await t.start(tuned);
  assert.equal(await t.call("tuned", "minutes"), 9, "the stored value is now the setting");
  assert.equal(t.store("tuned").minutes, undefined, "and gone from the store");
  await t.call("tuned", "settings", { minutes: 3 });
  await t.restart();
  assert.equal(await t.call("tuned", "minutes"), 3, "migrated once: a later change stays");
});

test("ctx.blob hands out a file by URL on the runtime's server", async () => {
  const t = await harness({ env: { PUBLIC_URL: "https://home.example.org/" } });
  let urls: any = {};
  await t.start(
    defineService({
      id: "b",
      commands: {
        make: {
          doc: "",
          run(ctx) {
            urls = {
              local: ctx.blob(Buffer.from("JPEG"), { type: "image/jpeg", name: "x.jpg" }),
              pub: ctx.blob("hi", { public: true }),
              page: ctx.url("/hooks/x", { public: true }),
            };
          },
        },
      },
    }),
  );
  await t.call("b", "make");
  assert.match(urls.local, /^http:\/\/127\.0\.0\.1:8780\/_blob\/[0-9a-f]+\/x\.jpg$/);
  assert.match(urls.pub, /^https:\/\/home\.example\.org\/_blob\//);
  assert.equal(urls.page, "https://home.example.org/hooks/x");
  const { blob } = await import("../../runtime/server.ts");
  const got = blob(t.host, new URL(urls.local).pathname);
  assert.equal(got.status, 200);
  assert.equal(String(got.body), "JPEG");
  assert.equal(got.headers["content-type"], "image/jpeg");
  await t.advance("2h");
  assert.equal(blob(t.host, new URL(urls.local).pathname).status, 404, "expired");
});

test("routes: a schema answers 400; a command offered as a route; maxBytes", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "web",
      routes: {
        "POST /hooks/build": {
          body: { image: { type: "string", required: true } },
          maxBytes: 1000,
          run: (_ctx, req) => ({ status: 202, body: { got: req.body.image } }),
        },
      },
      commands: {
        ring: {
          doc: "",
          route: "POST /hooks/ring",
          args: { times: { type: "number", default: 1 } },
          run: (_ctx, a) => ({ rang: a.times }),
        },
      },
    }),
  );
  assert.equal((await t.request("POST", "/hooks/build", { image: "x" })).status, 202);
  const bad = await t.request("POST", "/hooks/build", { image: 3 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /image/);
  assert.deepEqual((await t.request("POST", "/hooks/ring", { times: 2 })).body, { rang: 2 });
  assert.equal((await t.request("POST", "/hooks/ring", { times: "x" })).status, 400);
  assert.equal(t.instance("web").maxBytes("POST /hooks/build"), 1000);
});

// ------------------------------------------------------------------ links to devices
test("requires: without its settings or secrets a service is idle, says why, and refuses commands; given them, it starts", async () => {
  const t = await harness();
  let setups = 0;
  await t.start(
    defineService({
      id: "tv",
      settings: { host: { type: "string", doc: "" } },
      requires: { settings: ["host"], secrets: ["TV_KEY"] },
      commands: { on: { doc: "", run: () => "on" } },
      setup() {
        setups++;
      },
    }),
  );
  assert.equal(setups, 0);
  assert.equal(t.state("tv").error, "missing setting host; missing secret TV_KEY");
  assert.deepEqual(t.meta("tv").secrets, ["TV_KEY"]);
  const r = await t.callRaw("tv", "on");
  assert.equal(r.code, "idle");
  assert.equal(t.logs.filter((l) => l.includes("idle:")).length, 1);
  t.secrets.TV_KEY = "k";
  await t.settings("tv", { host: "tv.local" });
  assert.equal(setups, 1);
  assert.equal(t.state("tv").error, null);
  assert.equal(await t.call("tv", "on"), "on");
});

test("udp and ws from ctx: faked in tests, closed on stop, silent in a dry run", async () => {
  const t = await harness();
  t.net.onUdp("192.0.2.5", 54321, (d) => (String(d) === "ping" ? "pong" : null));
  const heard: string[] = [];
  await t.start(
    defineService({
      id: "net",
      commands: {
        go: {
          doc: "",
          async run(ctx) {
            const s = ctx.udp();
            s.on("message", (d) => heard.push(String(d)));
            s.send("ping", 54321, "192.0.2.5");
            const w = ctx.ws("wss://192.0.2.6:3001", { insecure: true });
            await w.opened();
            w.on("message", (m) => heard.push(String(m)));
            w.send(JSON.stringify({ hello: 1 }));
          },
        },
      },
    }),
  );
  await t.call("net", "go");
  await t.advance("10ms");
  const ws = t.net.last("192.0.2.6")!;
  ws.receive({ ok: true });
  assert.deepEqual(heard, ["pong", '{"ok":true}']);
  assert.deepEqual(ws.messages, [{ hello: 1 }]);
  assert.equal(ws.opts?.insecure, true);
  await t.advance("2s");
  assert.ok(t.retained("home/net/$wiring").out.includes("udp:192.0.2.5:54321"));
  await t.stop("net");
  assert.equal(ws.closed, true);
  assert.equal(t.net.udps[0]!.closed, true);

  const d = await harness({ dryRun: true });
  await d.start(
    defineService({
      id: "dry",
      commands: { go: { doc: "", run: (ctx) => ctx.udp().send("x", 1, "192.0.2.7") } },
    }),
  );
  await d.call("dry", "go");
  assert.equal(d.net.udps[0]!.sent.length, 0, "a dry run sends nothing");
});

test("ctx.link: now() tries at once after a wake-up; quiet failures are no warnings; only connected written", async () => {
  const t = await harness();
  let on = false;
  const tries: number[] = [];
  const t0 = Date.now();
  let link: any;
  await t.start(
    defineService({
      id: "tv",
      state: { connected: false, note: "mine" },
      setup(ctx) {
        link = ctx.link("tv", {
          connect: async () => {
            tries.push(Date.now() - t0);
            if (!on) throw new Error("off");
            return {};
          },
          backoff: { min: 5000, max: 300_000 },
          quiet: (e) => e === "off",
          state: { error: false },
        });
      },
      commands: {
        wake: {
          doc: "",
          run: () => {
            on = true;
            link.now();
          },
        },
      },
    }),
  );
  await t.advance("10m");
  const n = tries.length;
  assert.ok(n < 12, `backs off to 5 min: ${n} tries`);
  assert.ok(
    !t.logs.some(
      (l: any) => String(l.text ?? l).includes("WARN") && String(l.text ?? l).includes("tv: off"),
    ),
    "an off TV is no warning",
  );
  assert.equal(t.state("tv").connected, false);
  assert.equal(t.state("tv").error, undefined, "error is not written");
  await t.call("tv", "wake");
  assert.equal(tries.length, n + 1, "tried at once");
  assert.equal(t.state("tv").connected, true);
});

test("ctx.link: now() during a slow try tries again as soon as that one fails", async () => {
  const t = await harness();
  const tries: number[] = [];
  const t0 = Date.now();
  let link: any;
  await t.start(
    defineService({
      id: "tv",
      state: {},
      setup(ctx) {
        link = ctx.link("tv", {
          connect: async () => {
            tries.push(Date.now() - t0);
            await new Promise((r) => setTimeout(r, 20_000)); // a TV fully off: slow to fail
            throw new Error("off");
          },
          timeoutMs: 60_000,
          backoff: { min: 300_000, max: 300_000 },
          quiet: true,
        });
      },
      commands: { wake: { doc: "", run: () => link.now() } },
    }),
  );
  await t.advance("5s");
  await t.call("tv", "wake"); // during the first try
  await t.advance("21s");
  assert.deepEqual(tries, [0, 20_000], "again right after the slow failure, not 5 min later");
});

test("ctx.link: connects, says an error once, backs off, keeps connected/error in state, closes on stop", async () => {
  const t = await harness();
  let up = false,
    tries = 0;
  const closed: number[] = [];
  let drop: ((r?: string) => void) | null = null;
  await t.start(
    defineService({
      id: "dev",
      state: { connected: false, error: null as string | null },
      commands: { use: { doc: "", run: (ctx) => (ctx.local as any).link.require().id } },
      local: () => ({ link: null as any }),
      setup(ctx) {
        ctx.local.link = ctx.link("session", {
          backoff: { min: 1000, max: 4000 },
          async connect() {
            tries++;
            if (!up) throw new Error("refused");
            return { id: tries };
          },
          watch: (_c, d) => {
            drop = d;
          },
          close: (c) => {
            closed.push(c.id);
          },
        });
      },
    }),
  );
  await t.advance("10s");
  assert.equal(t.state("dev").connected, false);
  assert.equal(t.state("dev").error, "refused");
  assert.equal(t.logs.filter((l) => l.includes("session: refused")).length, 1, "said once");
  assert.ok(tries >= 3 && tries <= 5, `${tries} tries in 10 s with backoff`);
  assert.equal((await t.callRaw("dev", "use")).code, "not_connected");
  up = true;
  await t.advance("5s");
  assert.equal(t.state("dev").connected, true);
  assert.equal(t.state("dev").error, null);
  const id = await t.call("dev", "use");
  drop!("closed by the device");
  await t.advance("10ms");
  assert.equal(t.state("dev").connected, false);
  await t.advance("2s");
  assert.equal(t.state("dev").connected, true, "connected again");
  assert.ok(closed.includes(id));
  await t.stop("dev");
  assert.equal(closed.length, 2, "the last one closed on stop");
  assert.equal(t.retained("home/dev/state").connected, false);
});

test("contracts: a service that provides one and lacks what it promises does not start, with the reason", async () => {
  const t = await harness();
  await assert.rejects(
    t.start(defineService({ id: "badlight", provides: ["light"], state: { on: false } })),
    /provides "light" but has no command set; provides "light" but its state has no state/,
  );
  await assert.rejects(
    t.start(
      defineService({
        id: "badnote",
        provides: ["notifier"],
        commands: { send: { doc: "", args: { msg: { type: "string" } }, run: () => null } },
      }),
    ),
    /its command send does not take text/,
  );
  await t.start(
    defineService({
      id: "goodnote",
      provides: ["notifier"],
      commands: {
        send: { doc: "", args: { text: { type: "string", required: true } }, run: () => ({}) },
      },
    }),
  );
});

// ------------------------------------------------------------------ people
test("notify: every notifier, concurrently; one failing is a warning, all failing throws; durable retries across restarts", async () => {
  const t = await harness();
  const a = await t.notifier("chat-a");
  const b = await t.notifier("chat-b");
  const svc = defineService({
    id: "alarm",
    commands: {
      tell: {
        doc: "",
        args: { text: { type: "string", required: true }, durable: { type: "boolean" } },
        run: (ctx, { text, durable }) =>
          ctx.notify(text, { to: "owner", ...(durable ? { durable: { key: "k" } } : {}) }),
      },
    },
  });
  await t.start(svc);
  const r = await t.call("alarm", "tell", { text: "one" });
  assert.equal(r.sent.length, 2);
  assert.deepEqual(a.last("send"), { text: "one", chat: "owner" });
  b.failing();
  const r2 = await t.call("alarm", "tell", { text: "two" });
  assert.deepEqual(
    r2.failed.map((f: any) => f.service),
    ["chat-b"],
  );
  assert.ok(t.logs.some((l) => l.includes("notify: chat-b")));
  a.failing();
  await assert.rejects(t.call("alarm", "tell", { text: "three" }), /notify: chat-a/);
  const r4 = await t.call("alarm", "tell", { text: "four", durable: true });
  assert.equal(r4.queued, true);
  a.failing(false);
  b.failing(false);
  await t.restart({ downFor: "1s" });
  const a2 = t.instance("chat-a"),
    b2 = t.instance("chat-b");
  assert.ok(a2 && b2);
  await t.advance("1m");
  assert.equal(
    t.store("alarm").$outbox,
    undefined,
    "delivered after the restart (the fakes answer again)",
  );
});

test("notify: per gives one notifier its own extras in the same call, kept by a durable retry; a notifier without edit is left alone", async () => {
  const t = await harness();
  const chat = await t.notifier("chat-a");
  let pushDown = false;
  const push = await t.fake({
    id: "push",
    provides: ["notifier"],
    commands: {
      send: (a) => {
        if (pushDown) throw new Error("push does not answer");
        return { message_id: 7, chat: a.chat };
      },
    },
  });
  await t.start(
    defineService({
      id: "bell",
      store: { sent: null as any },
      commands: {
        ring: {
          doc: "",
          async run(ctx) {
            const sent = await ctx.notify("Doorbell", {
              to: "owner",
              per: { push: { kind: "alarm", open: "/camera" } },
              durable: { key: "ring" },
            });
            ctx.setStore({ sent });
            return sent;
          },
        },
        seen: {
          doc: "",
          run: (ctx) => ctx.notices.edit(ctx.store.sent, { text: "Doorbell (seen)" }),
        },
      },
    }),
  );
  const sent = await t.call("bell", "ring");
  assert.deepEqual(chat.last("send"), { text: "Doorbell", chat: "owner" });
  assert.deepEqual(push.last("send"), {
    text: "Doorbell",
    chat: "owner",
    kind: "alarm",
    open: "/camera",
  });
  assert.deepEqual(
    sent.sent.map((x: any) => x.service),
    ["chat-a", "push"],
  );
  await t.call("bell", "seen");
  assert.deepEqual(chat.last("edit"), { chat: "owner", message_id: 101, text: "Doorbell (seen)" });
  assert.ok(!t.logs.some((l) => l.includes("edit on push")), "push has no edit: it is not asked");
  // push is down: the notice waits for it alone, and goes again with its extras
  pushDown = true;
  const mark = push.mark();
  await t.call("bell", "ring");
  assert.deepEqual(t.store("bell").$outbox.ring.opts.via, ["push"]);
  pushDown = false;
  await t.restart({ downFor: "1s" });
  await t.advance("1m");
  assert.equal(t.store("bell").$outbox, undefined);
  assert.equal(chat.of("send").length, 2, "the chat that answered is not told again");
  assert.deepEqual(t.instance("push") && push.since(mark).at(-1)?.args, {
    text: "Doorbell",
    chat: "owner",
    kind: "alarm",
    open: "/camera",
  });
});

test("notices.answer: a pressed button is answered through the chat it came from; no callback_id, no answer", async () => {
  const t = await harness();
  const chat = await t.notifier();
  const other = await t.notifier("other-chat");
  await t.start(
    defineService({
      id: "lights",
      state: { on: false },
      setup(ctx) {
        ctx.on("telegram/event/callback", async (m) => {
          const press = { ...m.payload, via: "telegram" };
          const on = press.data === "lights:on";
          ctx.setState({ on });
          await ctx.notices.answer(press, `lights ${on ? "on" : "off"}`);
        });
      },
    }),
  );
  await chat.press("lights:on", { callback_id: "cb-1" });
  assert.equal(t.state("lights").on, true);
  assert.deepEqual(chat.last("answer"), { callback_id: "cb-1", text: "lights on" });
  await chat.press("lights:off");
  assert.equal(chat.of("answer").length, 1, "a press without a callback_id is not answered");
  assert.equal(other.of("answer").length, 0, "only the chat it came through");
});

test("harness: a notifier fails only the calls a function picks, by their arguments or command", async () => {
  const t = await harness();
  const chat = await t.notifier();
  chat.failing((a) => a.chat === "owner");
  await assert.rejects(
    t.call("telegram", "send", { text: "a", chat: "owner" }),
    /telegram does not answer/,
  );
  assert.equal((await t.call("telegram", "send", { text: "b", chat: "house" })).chat, "house");
  chat.failing((_a, command) => command === "edit" && "message too old");
  assert.equal((await t.call("telegram", "send", { text: "c", chat: "owner" })).chat, "owner");
  await assert.rejects(
    t.call("telegram", "edit", { chat: "owner", message_id: 1 }),
    /message too old/,
  );
  chat.failing("down for maintenance");
  await assert.rejects(t.call("telegram", "send", { text: "d" }), /down for maintenance/);
  chat.failing(false);
  await t.call("telegram", "send", { text: "e" });
  assert.deepEqual(chat.texts(), ["a", "b", "c", "d", "e"], "refused calls are recorded too");
});

test("changes: a changed field is a `changed` event; summary is a line for people on $summary; kind in $meta", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "tvx",
      state: { power: "off", volume: 10 },
      changes: ["power"],
      summary: (s) => `TV ${s.power}, volume ${s.volume}`,
      commands: {
        set: {
          doc: "",
          kind: "action",
          confirm: "Switch the TV?",
          hint: "only when asked",
          args: { power: { type: "string" }, volume: { type: "number" } },
          run: (ctx, a) => ctx.setState(a),
        },
        status: { doc: "", kind: "query", run: (ctx) => ctx.state },
      },
    }),
  );
  await t.call("tvx", "set", { volume: 12 });
  await t.call("tvx", "set", { power: "on" });
  assert.deepEqual(t.events("tvx", "changed"), [{ field: "power", value: "on", before: "off" }]);
  assert.equal(t.retained("home/tvx/$summary"), "TV on, volume 12");
  const m = t.meta("tvx");
  assert.equal(m.commands.set.kind, "action");
  assert.equal(m.commands.set.confirm, "Switch the TV?");
  assert.equal(m.commands.set.hint, "only when asked");
  assert.equal(m.commands.status.kind, "query");
  assert.ok(m.events.changed);
});

// ------------------------------------------------------------------ the harness
test("harness: swap is undone when the harness closes; recorders keep results and order", async () => {
  const obj = { f: () => "real" };
  const t = await harness();
  t.swap(obj, "f", () => "fake");
  assert.equal(obj.f(), "fake");
  const d = await t.fake({ id: "x", commands: { a: () => 1, b: () => 2 } });
  const mark = d.mark();
  await t.call("x", "a", { n: 1 });
  await t.call("x", "b");
  await t.call("x", "a", { n: 2 });
  assert.deepEqual(d.of("a"), [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(d.order(), ["a", "b", "a"]);
  assert.deepEqual(
    d.since(mark).map((c) => c.result),
    [1, 2, 1],
  );
  await t.close();
  assert.equal(obj.f(), "real");
});

test("harness: t.until lets time run until something holds; t.reload replaces a running service", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "slow",
      state: { done: false },
      setup(ctx) {
        ctx.timer("x").in(3000);
      },
      timers: { x: (ctx) => ctx.setState({ done: true }) },
    }),
  );
  await t.until(() => t.state("slow").done, "10s");
  await assert.rejects(
    t.until(() => false, "1s"),
    /not true within 1s/,
  );
  await t.reload(defineService({ id: "slow", state: { done: false, v: 2 } }));
  assert.equal(t.state("slow").v, 2);
  assert.equal(t.state("slow").done, true, "state carried over");
});

test("matches: + is one level, # the rest; the same answers as splitting both at every slash", () => {
  // the definition it replaced: clear, and too slow for every message against every subscription
  const reference = (filter: string, topic: string) => {
    const f = filter.split("/"),
      t = topic.split("/");
    for (let i = 0; i < f.length; i++) {
      if (f[i] === "#") return true;
      if (i >= t.length) return false;
      if (f[i] !== "+" && f[i] !== t[i]) return false;
    }
    return f.length === t.length;
  };
  for (const [filter, topic, want] of [
    ["home/+/state", "home/porch/state", true],
    ["home/+/state", "home/device/porch/state", false],
    ["home/#", "home", true],
    ["home/#", "homes/x", false],
    ["home/porch", "home/porch/state", false],
    ["home/porch/state", "home/porch", false],
    ["+/+", "a/", true],
    ["#", "", true],
    ["", "", true],
  ] as const)
    assert.equal(matches(filter, topic), want, `${filter} ~ ${topic}`);
  const parts = ["a", "b", "ab", "", "+", "#"];
  let n = 0;
  const each = (len: number, from: string[], fn: (s: string) => void, pre: string[] = []) => {
    if (pre.length === len) return fn(pre.join("/"));
    for (const p of from) each(len, from, fn, [...pre, p]);
  };
  for (let fl = 1; fl <= 3; fl++)
    each(fl, parts, (filter) => {
      for (let tl = 1; tl <= 4; tl++)
        each(tl, parts.slice(0, 4), (topic) => {
          n++;
          if (matches(filter, topic) !== reference(filter, topic))
            assert.fail(`${JSON.stringify(filter)} ~ ${JSON.stringify(topic)}`);
        });
    });
  assert.ok(n > 80000, "every filter of up to 3 levels against every topic of up to 4");
});

test("a message goes to the handlers of the subscription it came for; one that unsubscribes during a delivery gets nothing more", async () => {
  const t = await harness();
  const bus = t.bus;
  const got: string[] = [];
  let offB = () => {};
  const offA = bus.subscribe("x/+", () => {
    got.push("a");
    offB(); // b is after a on the same filter
  });
  offB = bus.subscribe("x/+", () => got.push("b"));
  const offC = bus.subscribe("x/#", () => got.push("c"));
  bus.subscribe("y/+", () => got.push("other"));
  await t.publish("x/1", 1);
  assert.deepEqual(got.sort(), ["a", "c"], "one copy per subscription, none for b or for y/+");
  offA();
  await t.publish("x/2", 2);
  assert.deepEqual(got.sort(), ["a", "c", "c"]);
  offC();
  assert.ok(!bus.handlers.some((h) => h.filter.startsWith("x/")));
  await t.publish("x/3", 3);
  assert.equal(got.length, 3, "nobody is left on x/");
});

test("bus: the mqtt-packet it sets up is the one mqtt uses", () => {
  // two copies (another major version in package.json) would undo cacheNumbers = false, silently
  const ours = createRequire(import.meta.url);
  const mqtts = createRequire(ours.resolve("mqtt"));
  assert.equal(ours.resolve("mqtt-packet"), mqtts.resolve("mqtt-packet"));
  assert.equal(mqtts("mqtt-packet").writeToStream.cacheNumbers, false);
});
