// ctl, the terminal tool (tools/ctl.ts), against the in-memory broker: what each command shows,
// its exit codes, and its errors.

import { Bus } from "../../runtime/bus.ts";
import { defineService } from "../../runtime/host.ts";
import { assert, type Harness, harness, test } from "../../runtime/testing.ts";
import { ctl, parseArgs, specText } from "../../tools/ctl.ts";

const garden = defineService({
  id: "garden",
  kind: "automation",
  title: "Luz del jardín",
  doc: "The doorbell lights the garden.",
  state: { on: false, zones: { front: { level: 1 } } },
  settings: {
    minutes: { type: "number", min: 1, max: 60, default: 3, doc: "How long it stays on" },
  },
  events: { switched: { doc: "on or off", payload: { on: { type: "boolean" } } } },
  commands: {
    light: {
      doc: "On for a while",
      args: { on: { type: "boolean", required: true } },
      run(ctx, { on }) {
        ctx.setState({ on });
        ctx.emit("switched", { on });
        if (on) ctx.timer("off").in(ctx.settings.minutes * 60e3);
        else ctx.timer("off").cancel();
        return on;
      },
    },
  },
  timers: {
    off(ctx) {
      ctx.setState({ on: false });
    },
  },
  setup(ctx) {
    ctx.on("mqtt:hap/doorbell/event/press", () => {
      ctx.setState({ on: true });
      ctx.timer("off").in(60e3);
    });
  },
});

/** Runs `ctl …` while virtual time moves (like t.call): its exit code and what it printed. */
async function run(t: Harness, ...argv: string[]) {
  const bus = await Bus.connect(`memory://${t.broker.name}`, t.root, "ctl");
  const lines: string[] = [];
  let code: number | undefined,
    err: any,
    done = false;
  ctl(bus, t.root, argv, (l) => lines.push(l)).then(
    (c) => {
      code = c;
      done = true;
    },
    (e) => {
      err = e;
      done = true;
    },
  );
  for (let i = 0; i < 600 && !done; i++) {
    await t.settle();
    if (!done) await t.advance(100);
  }
  if (err) throw err;
  return { code, out: lines.join("\n") };
}

test("ctl describe: doc, commands with their arguments, settings now and their defaults, events, state, wiring", async () => {
  const t = await harness({ settings: { garden: { minutes: 5 } } });
  await t.start(garden);
  await t.advance("2s"); // $wiring is published a second after it changes
  const { code, out } = await run(t, "describe", "garden");
  assert.equal(code, 0);
  assert.match(out, /^garden  «Luz del jardín»  automation, online, runtime test/);
  assert.match(out, /light \{ on: boolean \}  On for a while/);
  assert.match(out, /settings \{ minutes\?: number 1\.\.60 \| null \}  \[owner\]/);
  assert.match(out, /minutes = 5  \(default 3\)  number 1\.\.60  How long it stays on/);
  assert.match(out, /switched \{ on: boolean \}  on or off/);
  assert.match(out, /\{ on: boolean, zones: \{ front: \{ level: number \} \} \}/);
  assert.match(out, /in    mqtt:hap\/doorbell\/event\/press/);
});

test("ctl state and store: the whole thing or one field; an unknown service is exit 2, with what to do", async () => {
  const t = await harness();
  await t.start(garden);
  assert.deepEqual(JSON.parse((await run(t, "state", "garden", "zones.front")).out), { level: 1 });
  assert.equal((await run(t, "store", "garden")).out, "(nothing)"); // a store is retained once something is in it
  await t.call("garden", "settings", { minutes: 4 });
  assert.deepEqual(JSON.parse((await run(t, "store", "garden", "$settings")).out), { minutes: 4 });
  const r = await run(t, "state", "gardn");
  assert.equal(r.code, 2);
  assert.match(r.out, /no service "gardn" under home\/ \(ctl ls/);
});

test("ctl call: k=v or JSON arguments; refused is exit 1 with the reason; an unknown command is exit 2 at once", async () => {
  const t = await harness();
  await t.start(garden);
  const ok = await run(t, "call", "garden", "light", "on=true");
  assert.equal(ok.code, 0);
  assert.deepEqual(JSON.parse(ok.out), { ok: true, value: true });
  const refused = await run(t, "call", "garden", "settings", '{"minutes": 0}');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /minutes out of range 1\.\.60/);
  const unknown = await run(t, "call", "garden", "lite");
  assert.equal(unknown.code, 2);
  assert.match(unknown.out, /garden has no command "lite" \(it has: light, settings\)/);
  const badJson = await run(t, "call", "garden", "light", "{on:");
  assert.equal(badJson.code, 2);
  assert.match(badJson.out, /Give one JSON object/);
});

test("ctl call: a service that is offline is refused at once instead of waiting for the timeout", async () => {
  const t = await harness();
  await t.start(garden);
  await t.host.instances.get("garden")!.stop({ status: "offline" });
  const r = await run(t, "call", "garden", "light", "on=true");
  assert.equal(r.code, 2);
  assert.match(r.out, /garden is offline \(runtime test\): nobody would answer/);
});

test("ctl timers: pending durable timers and schedules with when they are due, soonest first", async () => {
  const t = await harness({ at: "2026-12-02T21:00:00+01:00" });
  await t.start(garden);
  assert.match((await run(t, "timers")).out, /no timers pending/);
  await t.call("garden", "light", { on: true });
  const { out } = await run(t, "timers", "garden");
  const due = new Date("2026-12-02T21:03:00+01:00").toTimeString().slice(0, 8); // local time, whatever TZ the tests run in
  assert.match(out, new RegExp(`^garden\\s+off\\s+${due}  in 3m 0s`));
});

test("ctl watch <id>: its messages and its inputs, who sent each and what caused it, also from outside", async () => {
  const t = await harness({ at: "2026-12-02T21:00:00+01:00" });
  await t.start(garden);
  await t.advance("2s"); // its $wiring: the inputs watch follows
  const bus = await Bus.connect(`memory://${t.broker.name}`, t.root, "ctl");
  const lines: string[] = [];
  const done = ctl(bus, t.root, ["watch", "garden", "--for", "10s"], (l) => lines.push(l));
  await t.settle();
  await t.publish("hap/doorbell/event/press", "1"); // a foreign message: no x-id
  await t.call("garden", "light", { on: false });
  await t.emit("other", "noise"); // not garden's: not shown
  await t.advance("10s");
  assert.equal(await done, 0);
  const text = lines.join("\n");
  assert.match(text, /^watching garden for 10s/);
  assert.match(text, /outside +hap\/doorbell\/event\/press  1/);
  assert.match(
    text,
    /garden +garden\/state  \{"on":true.*← hap\/doorbell\/event\/press \(outside\)/,
  );
  assert.match(text, /garden +garden\/state  \{"on":false.*← garden\/cmd\/light/);
  assert.match(text, /garden +\$reply  \{"ok":true,"value":false\}  ← garden\/cmd\/light/);
  assert.doesNotMatch(text, /noise|\$meta/);
});

test("ctl emit and pub: an event as if a service emitted it; a raw message, retained or cleared", async () => {
  const t = await harness();
  await t.start(garden);
  assert.equal((await run(t, "emit", "doorbell", "press", "n=2")).code, 0);
  assert.deepEqual(t.events("doorbell", "press"), [{ n: 2 }]);
  await run(t, "pub", "zigbee2mqtt/x", '{"a":1}', "--retain");
  assert.deepEqual(t.retained("zigbee2mqtt/x"), { a: 1 });
  await run(t, "pub", "zigbee2mqtt/x", "", "--retain");
  assert.equal(t.retained("zigbee2mqtt/x"), undefined);
  assert.equal((await run(t, "pub", "zigbee2mqtt/#", "1")).code, 2);
});

test("ctl forget: clears what a service that is gone left behind, never one that runs", async () => {
  const t = await harness();
  await t.start(garden);
  const running = await run(t, "forget", "garden");
  assert.equal(running.code, 2);
  assert.match(running.out, /garden is online: stop it/);
  await t.host.instances.get("garden")!.stop({ status: "offline" });
  const r = await run(t, "forget", "garden");
  assert.equal(r.code, 0);
  assert.match(r.out, /cleared garden\/state, garden\/\$meta, garden\/\$status/);
  assert.equal(t.retained("home/garden/state"), undefined);
});

test("ctl: unknown commands print the usage with exit 2; why without the trace service says so", async () => {
  const t = await harness();
  await t.start(garden);
  const r = await run(t, "statte", "garden");
  assert.equal(r.code, 2);
  assert.match(r.out, /^ctl ls \| describe <id>/);
  assert.match((await run(t, "why", "garden")).out, /why needs the trace service/);
  assert.match((await run(t, "watch", "garden", "--for", "ten")).out, /^ctl: duration "ten"/);
});

test("ctl's helpers: arguments as k=v or JSON, specs in short", () => {
  assert.deepEqual(parseArgs(["minutes=5", "name=tele", "on=true", "list=[1,2]"]), {
    minutes: 5,
    name: "tele",
    on: true,
    list: [1, 2],
  });
  assert.deepEqual(parseArgs(['{"a":{"b":1}}']), { a: { b: 1 } });
  assert.deepEqual(parseArgs([]), {});
  assert.throws(() => parseArgs(["minutes"]), /give k=v pairs/);
  assert.equal(specText({ type: "enum", values: ["a", "b"], nullable: true }), '"a"|"b" | null');
  assert.equal(specText({ type: "array", of: { type: "string" } }), "string[]");
  assert.equal(specText({ type: "number", min: 0, unit: "°C" }), "number 0.. (°C)");
});

test("ctl health: a failing watchdog makes the service unhealthy, with its problem, failures/limit and restarts", async () => {
  const link = { ok: true as boolean | string };
  const t = await harness({
    services: [
      defineService({
        id: "link",
        state: {},
        watchdogs: { session: { doc: "The session answers", check: () => link.ok } },
      }),
    ],
  });
  await t.advance("2m");
  const fine = await run(t, "health");
  assert.equal(fine.code, 0);
  assert.match(fine.out, /^✓ link +online/m);
  assert.doesNotMatch(fine.out, /watchdog/);
  assert.match(
    (await run(t, "describe", "link")).out,
    /watchdogs\n  session  checked every 1m 0s, restart after 2 failures, at most every 10m 0s  The session answers/,
  );
  link.ok = "3 mensajes esperando";
  await t.advance("62s");
  const bad = await run(t, "health");
  assert.equal(bad.code, 1);
  assert.match(bad.out, /^! link +online/m);
  assert.match(
    bad.out,
    /^    watchdog session: 3 mensajes esperando \(failures 1\/2\), restarts 0$/m,
  );
});
