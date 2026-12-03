// The runtime's guarantees, each with the failure it prevents. In memory, fake clock.

import { Bus, brokerLogin, redact } from "../../runtime/bus.ts";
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
  t.http.on("GET", "api.example/weather", (req) => ({ temp: 12, auth: req.bearer }));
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
        ctx.mqtt.publish("zigbee2mqtt/luz/set", { state: "ON" });
        ctx.emit("x" as never, {} as never);
      },
    }),
  );
  assert.equal(t.messages("zigbee2mqtt/#").length, 0);
  assert.equal(t.messages("home/dev/event/x").length, 1);
});

test("observed wiring is published for the studio", async () => {
  const t = await harness();
  await t.device("luz", { state: "OFF" });
  await t.start(
    defineService({
      id: "wired",
      setup(ctx) {
        ctx.on("doorbell/event/press", () =>
          ctx.call("device/luz" as any, "set" as any, { state: "ON" } as any),
        );
      },
    }),
  );
  await t.emit("doorbell", "press");
  await t.advance("2s");
  const w = t.retained("home/wired/$wiring");
  assert.deepEqual(w.in, ["doorbell/event/press"]);
  assert.deepEqual(w.calls, ["device/luz.set"]);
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
  await t.call("lights", "on", {}, { by: "Ana", via: "telegram" });
  assert.equal(seen.by, "Ana");
  assert.equal(seen.deep.by, "Ana");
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
  assert.match(why[0], /lamp +lamp\/state  \{"on":true\}  ← #\d+$/);
  assert.match(why[1], /outside +zigbee2mqtt\/button  \{"action":"on"\}$/);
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
  await assert.rejects(ctxOld.call("other", "x"), /h stopped: other\.x not done/);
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

test("hot reload: a service reloads, a helper restarts; packages, types, tests and hidden files do nothing", () => {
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
    ["lib/.studio-check-ab12-words.ts", "ignore"],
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
