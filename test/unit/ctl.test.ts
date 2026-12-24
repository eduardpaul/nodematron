// ctl, the terminal tool (tools/ctl.ts), against the in-memory broker: what each command shows,
// its exit codes, and its errors.

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journal, memoryFiles } from "../../integrations/lib/journal.ts";
import trace from "../../integrations/trace.ts";
import { Bus } from "../../runtime/bus.ts";
import { defineService } from "../../runtime/host.ts";
import { assert, type Harness, harness, test } from "../../runtime/testing.ts";
import { type Backup, ctl, parseArgs, parseWhen, specText } from "../../tools/ctl.ts";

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

test("ctl why --at and ctl trace: the causes of a state as it was, and a span of time from the durable trace", async () => {
  // local time, as ctl prints it: in any time zone midnight passes while it is down, so that the
  // trace's lines are yesterday's and say their date
  const t = await harness({ at: "2026-12-08T22:00:00", env: { DATA_DIR: "/data" } });
  t.swap(journal, "files", memoryFiles());
  await t.start(trace);
  await t.start(garden);
  await t.call("garden", "light", { on: true });
  await t.advance("3m"); // its timer switches it off
  await t.restart({ downFor: "2h" });
  const now = await run(t, "why", "garden");
  assert.equal(now.code, 0);
  assert.match(now.out, /^home\/garden\/state {2}\{"on":false/);
  assert.match(
    now.out,
    /\n {2}← home\/garden\/cmd\/light {2}\{"on":true\}/,
    "what armed the timer",
  );
  const then = await run(t, "why", "garden", "--at", "121m");
  assert.match(then.out, /^home\/garden\/state {2}\{"on":true.*\n {2}← home\/garden\/cmd\/light/);
  const before = await run(t, "why", "garden", "--at", "2026-12-01T10:00");
  assert.match(before.out, /trace has nothing on garden's state at or before/);

  const span = await run(t, "trace", "garden", "--from", "3h");
  assert.equal(span.code, 0);
  const lines = span.out.split("\n").filter((l) => / garden\/(cmd|state|event)/.test(l));
  assert.match(lines[0]!, /^2026-12-08 22:00:00\.\d{3} {2}garden +garden\/state {2}\{"on":false/);
  assert.match(lines[1]!, / - +garden\/cmd\/light {2}\{"on":true\}$/);
  assert.match(lines[2]!, /garden +garden\/state {2}\{"on":true.*← garden\/cmd\/light$/);
  assert.ok(lines.some((l) => /garden\/event\/switched/.test(l)));
  assert.match(
    (await run(t, "trace", "mqtt:home/garden/cmd/#", "--from", "3h", "--limit", "1")).out,
    /garden\/cmd\/light/,
  );
  assert.match(
    (await run(t, "trace", "garden", "--from", "2026-12-01T10:00", "--to", "2026-12-01T11:00")).out,
    /^nothing traced between 2026-12-01 10:00:00 and 2026-12-01 11:00:00$/,
  );
  const bad = await run(t, "trace", "garden", "--from", "yesterday-ish");
  assert.equal(bad.code, 2);
  assert.match(bad.out, /"yesterday-ish" is not a time/);
  assert.equal((await run(t, "trace", "garden", "--limit", "many")).code, 2);
});

test("ctl's times: a time of day is today's, or yesterday's when still ahead; a duration is that long ago", () => {
  const now = new Date(2026, 11, 8, 10, 30, 0).getTime();
  assert.equal(parseWhen("03:10", now), new Date(2026, 11, 8, 3, 10, 0).getTime());
  assert.equal(parseWhen("23:05:30", now), new Date(2026, 11, 7, 23, 5, 30).getTime());
  assert.equal(parseWhen("2h", now), now - 2 * 3600e3);
  assert.equal(parseWhen("2026-12-01 03:10", now), new Date(2026, 11, 1, 3, 10, 0).getTime());
  assert.equal(parseWhen("2026-12-01T03:10:00Z", now), Date.parse("2026-12-01T03:10:00Z"));
  assert.equal(parseWhen("2026-12-01", now), new Date(2026, 11, 1).getTime(), "a date: its start");
  assert.throws(() => parseWhen("soon", now), /not a time/);
  assert.throws(() => parseWhen("25:99", now), /not a time/);
  // a span around now (--from 10:00 --to 11:00 at 10:30) ends today, not yesterday before it starts
  const from = parseWhen("10:00", now);
  assert.equal(parseWhen("11:00", now, from), new Date(2026, 11, 8, 11, 0, 0).getTime());
  assert.equal(parseWhen("11:00", now), new Date(2026, 11, 7, 11, 0, 0).getTime());
  assert.equal(
    parseWhen("11:00", now, parseWhen("2d", now)),
    new Date(2026, 11, 7, 11, 0, 0).getTime(),
    "yesterday's when the span started before it",
  );
});

test("ctl backup and restore: state, settings and durable timers go to a file and come back; never under a service that runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctl-backup-"));
  const file = join(dir, "house.backup.json");
  const stop = async (t: Harness, id: string) =>
    t.host.instances.get(id)!.stop({ status: "offline" });
  try {
    const t = await harness({ settings: { garden: { minutes: 5 } } });
    await t.start(garden);
    await t.call("garden", "light", { on: true });
    const made = await run(t, "backup", file);
    assert.equal(made.code, 0);
    assert.match(made.out, /house\.backup\.json: \d+ services, 1 timers, \d+ kB$/);
    assert.equal(statSync(file).mode & 0o077, 0, "settings and addresses: for its owner only");
    const backup: Backup = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(backup.services.garden!.state, { on: true, zones: { front: { level: 1 } } });
    assert.equal(backup.services.garden!.store.$settings.minutes, 5);
    assert.ok(backup.services.garden!.store.$timers.off.at > Date.now());
    assert.deepEqual(JSON.parse((await run(t, "backup", "-")).out).services, backup.services);
    const nowhere = await run(t, "backup", join(dir, "no-such-dir", "x.backup.json"));
    assert.equal(nowhere.code, 2, "a file that cannot be written is said, not thrown");
    assert.match(nowhere.out, /no-such-dir/);

    // the house goes on: another setting, the light off, its timer gone
    await t.settings("garden", { minutes: 30 });
    await t.call("garden", "light", { on: false });
    const refused = await run(t, "restore", file);
    assert.equal(refused.code, 2);
    assert.match(refused.out, /stop the runtime first/);
    assert.equal(t.state("garden").on, false, "nothing was written");
    const dry = await run(t, "restore", file, "--dry-run");
    assert.equal(dry.code, 0);
    assert.match(dry.out, /^garden +state, \$store$/m);
    assert.match(dry.out, /would restore 1 of \d+ services/);

    await stop(t, "garden");
    const r = await run(t, "restore", file, "--only", "garden");
    assert.equal(r.code, 0);
    assert.match(r.out, /^garden +state, \$store: restored$/m);
    assert.match(r.out, /restored 1 of 1 services from 20/);
    assert.match(r.out, /timers that came due meanwhile fire once/);
    assert.match(
      (await run(t, "restore", file, "--only", "garden")).out,
      /restored 0 of 1.*1 already as/,
    );
    await t.start(garden);
    assert.equal(t.state("garden").on, true);
    assert.equal(t.store("garden").$settings.minutes, 5);
    await t.advance("5m");
    assert.equal(t.state("garden").on, false, "the restored timer fired");

    // into a house that lost its broker: nothing there, everything comes back
    const fresh = await harness();
    const back = await run(fresh, "restore", file);
    assert.equal(back.code, 0);
    assert.match(back.out, /^garden +not on the broker: restored$/m);
    await fresh.start(garden);
    assert.equal(fresh.state("garden").on, true);
    assert.equal(fresh.store("garden").$settings.minutes, 5);

    assert.equal((await run(t, "restore", file, "--only", "nobody")).code, 2);
    assert.equal((await run(t, "restore", file, "--only")).code, 2, "--only without a service");
    writeFileSync(file, '{"some":"json"}');
    assert.match((await run(t, "restore", file)).out, /is not a backup made by ctl backup/);
    assert.equal((await run(t, "restore", join(dir, "none.json"))).code, 2);
    assert.equal((await run(t, "restore")).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
