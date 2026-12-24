import { defineService } from "../runtime/host.ts";
import { assert, harness, test } from "../runtime/testing.ts";
import { journal, memoryFiles } from "./lib/journal.ts";
import trace, { type Entry } from "./trace.ts";

const DIR = "/data/trace/home";

/** A light with an order to its bulb and a durable timer, to have causes to follow. */
const porch = defineService({
  id: "porch",
  state: { on: false },
  commands: {
    on: {
      doc: "",
      args: { minutes: { type: "number", default: 5 } },
      run(ctx, { minutes }) {
        ctx.mqtt.publish("zigbee2mqtt/porch-light/set", { state: "ON" });
        ctx.setState({ on: true });
        ctx.timer("off").in(minutes * 60e3);
      },
    },
    off: { doc: "", run: (ctx) => ctx.setState({ on: false }) },
  },
  timers: { off: (ctx) => ctx.setState({ on: false }) },
});

/** A harness whose trace writes to files in memory. */
async function durable(opts: Parameters<typeof harness>[0] = {}) {
  const t = await harness({ at: "2026-12-08T21:00:00Z", env: { DATA_DIR: "/data" }, ...opts });
  const files = t.swap(journal, "files", memoryFiles()) as ReturnType<typeof memoryFiles>;
  /** What is on disk, oldest first. */
  const written = (): Entry[] =>
    [...files.all.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([, text]) => text.split("\n").filter(Boolean))
      .map((l) => JSON.parse(l));
  return { t, files, written };
}

test("why follows the causes back from a state to the command that set it; without a data directory it is in memory", async () => {
  const t = await harness();
  await t.start(trace);
  await t.start(porch);
  await t.call("porch", "on");
  const why: string[] = await t.call("trace", "why", { service: "porch" });
  assert.match(why[0]!, /^home\/porch\/state {2}\{"on":true\} {2}\(0\.0 s ago, by porch\)$/);
  assert.match(why[1]!, /^home\/porch\/cmd\/on /);
  assert.equal(t.state("trace").durable, false);
  assert.deepEqual(await t.call("trace", "why", { service: "nobody" }), []);
  await assert.rejects(t.call("trace", "why", {}), /give a service or a topic/);
});

test("with a data directory the trace outlives a crash: days later, what a durable timer did still leads back to what armed it", async () => {
  const { t, files, written } = await durable();
  await t.start(trace);
  await t.start(porch);
  assert.equal(t.state("trace").durable, true);
  await t.call("porch", "on", { minutes: 2 * 24 * 60 });
  await t.advance("6s");
  assert.deepEqual([...files.all.keys()], [`${DIR}/2026-12-08T21.jsonl`], "a file for the hour");
  assert.equal(t.state("trace").since, "2026-12-08T21:00:00.000Z", "how far back it goes");
  const order = written().find((e) => e.topic === "home/porch/cmd/on");
  assert.ok(order, "written within seconds");
  await t.restart({ downFor: "2d" }); // the timer is overdue: it fires once the runtime is back
  assert.equal(t.state("porch").on, false);
  const why: string[] = await t.call("trace", "why", { service: "porch" });
  assert.match(why[0]!, /^home\/porch\/state {2}\{"on":false\}/);
  assert.match(
    why.at(-1) as string,
    /^home\/porch\/cmd\/on {2}\{"minutes":2880\} {2}\(2026-12-08 \d\d:00:00\.\d{3}/,
    "the order of two days ago, read from the disk, with its time",
  );
  // what the broker sent again at the start is known, and not written a second time
  await t.advance("6s");
  assert.equal(written().filter((e) => e.id === order.id).length, 1);
  assert.equal(new Set(written().map((e) => e.id)).size, written().length, "each message once");
});

test("why at a past time says how it was then; query answers a span of time, across a restart, each message once", async () => {
  const { t } = await durable();
  await t.start(trace);
  await t.start(porch);
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  await t.call("porch", "on", { minutes: 600 });
  await t.advance("1h");
  await t.call("porch", "off");
  await t.advance("1h");
  await t.restart({ downFor: "10s" });
  assert.equal(t.state("porch").on, false);
  const then: string[] = await t.call("trace", "why", { service: "porch", at: iso(-90 * 60e3) });
  assert.match(then[0]!, /^home\/porch\/state {2}\{"on":true\} {2}\(2026-12-08 /);
  assert.match(then[1]!, /^home\/porch\/cmd\/on /);
  const before: string[] = await t.call("trace", "why", { service: "porch", at: iso(-3 * 3600e3) });
  assert.deepEqual(before, [], "before it was first traced");

  const all = await t.call("trace", "query", { from: iso(-3 * 3600e3), service: "porch" });
  const topics = all.entries.map((e: Entry) => e.topic.replace("home/porch/", ""));
  assert.deepEqual(
    topics.filter((x: string) => x === "cmd/on" || x === "cmd/off" || x === "state"),
    ["state", "cmd/on", "state", "cmd/off", "state"],
    "oldest first: its first state, on, off",
  );
  assert.equal(new Set(all.entries.map((e: Entry) => e.id)).size, all.entries.length);
  assert.equal(all.more, false);
  const hour = await t.call("trace", "query", { service: "porch" });
  assert.ok(
    hour.entries.every((e: Entry) => e.at >= Date.now() - 3600e3),
    "the last hour unless it says",
  );
  const orders = await t.call("trace", "query", {
    from: iso(-3 * 3600e3),
    topic: "zigbee2mqtt/+/set",
    contains: "ON",
  });
  assert.deepEqual(
    orders.entries.map((e: Entry) => [e.topic, e.payload, e.src]),
    [["zigbee2mqtt/porch-light/set", '{"state":"ON"}', "porch"]],
  );
  const two = await t.call("trace", "query", { from: iso(-3 * 3600e3), limit: 2 });
  assert.equal(two.entries.length, 2);
  assert.equal(two.more, true, "the newest two, and there are more");
  await assert.rejects(
    t.call("trace", "query", { from: iso(0), to: iso(-1000) }),
    /from is after to/,
  );
});

test("a device's report right after an order to it is taken as its answer, and said to be a guess; a later report has no cause", async () => {
  const t = await harness();
  await t.start(trace);
  await t.start(porch);
  await t.call("porch", "on");
  await t.advance(400);
  await t.publish("zigbee2mqtt/porch-light", { state: "ON" });
  const why: string[] = await t.call("trace", "why", { topic: "zigbee2mqtt/porch-light" });
  assert.match(why[0]!, /^zigbee2mqtt\/porch-light {2}\{"state":"ON"\}.*taken as the answer/);
  assert.match(why[1]!, /^zigbee2mqtt\/porch-light\/set {2}\{"state":"ON"\}.*by porch\)$/);
  assert.match(why[2]!, /^home\/porch\/cmd\/on /);
  await t.advance("30s");
  await t.publish("zigbee2mqtt/porch-light", { state: "OFF" }); // the wall switch
  assert.equal((await t.call("trace", "why", { topic: "zigbee2mqtt/porch-light" })).length, 1);
});

test("a disk that fails is said in the state, and what waited is written once it works again", async () => {
  const { t, files, written } = await durable();
  await t.start(trace);
  await t.start(porch);
  files.failing();
  await t.call("porch", "on");
  await t.advance("6s");
  assert.match(t.state("trace").error, /no space left/);
  assert.equal(files.all.size, 0);
  files.failing(false);
  await t.advance("1m");
  assert.equal(t.state("trace").error, null);
  assert.ok(written().some((e) => e.topic === "home/porch/cmd/on"));
});

test("a dry run writes nothing; a clean stop writes what is left; old hours go by keepDays", async () => {
  const dry = await durable({ dryRun: true });
  await dry.t.start(trace);
  await dry.t.start(porch);
  await dry.t.call("porch", "on");
  await dry.t.advance("10s");
  assert.equal(dry.t.state("trace").durable, false);
  assert.equal(dry.files.all.size, 0);
  await dry.t.close();

  const { t, files, written } = await durable({ settings: { trace: { keepDays: 1 } } });
  await t.start(trace);
  await t.start(porch);
  await t.call("porch", "on");
  await t.stop("trace");
  assert.ok(
    written().some((e) => e.topic === "home/porch/cmd/on"),
    "no five seconds lost on a clean stop",
  );
  await t.start(trace);
  for (let day = 0; day < 3; day++) {
    await t.advance("1d");
    await t.call("porch", "off");
  }
  await t.advance("1h");
  const names = [...files.all.keys()].map((k) => k.slice(DIR.length + 1)).sort();
  assert.ok(names.length >= 1 && names.every((n) => n >= "2026-12-10T21"), names.join(" "));
  assert.equal(t.state("trace").since?.slice(0, 13), names[0]!.slice(0, 13));
  assert.ok(t.state("trace").bytes > 0);
});

test("a long journal is read back from the end: the newest of a span and a topic's last message, not the whole of it", async () => {
  const { t, files } = await durable();
  let reads = 0;
  const read = files.read;
  files.read = (dir, file) => {
    reads++;
    return read(dir, file);
  };
  await t.start(trace);
  for (let i = 0; i < 30; i++) {
    await t.publish("zigbee2mqtt/meter", { i });
    await t.advance("1h");
  }
  await t.restart({ downFor: "1s" }); // nothing of it in memory any more
  const from = new Date(Date.now() - 40 * 3600e3).toISOString();
  reads = 0;
  const two = await t.call("trace", "query", { from, topic: "zigbee2mqtt/meter", limit: 2 });
  assert.deepEqual(
    two.entries.map((e: Entry) => e.payload),
    ['{"i":28}', '{"i":29}'],
  );
  assert.equal(two.more, true);
  assert.ok(reads <= 4, `the newest hours only (${reads} of ${files.all.size} files read)`);
  reads = 0;
  const why: string[] = await t.call("trace", "why", { topic: "zigbee2mqtt/meter" });
  assert.match(why[0]!, /^zigbee2mqtt\/meter {2}\{"i":29\}/);
  assert.ok(reads <= 3, `back from the end until it is found (${reads} files read)`);
  assert.deepEqual(await t.call("trace", "why", { topic: "zigbee2mqtt/nobody" }), []);
});

test("a message is written once: through two filters that overlap, and when a later hour's file cannot be written", async () => {
  const { t, files, written } = await durable({
    at: "2026-12-08T21:00:02Z",
    settings: { trace: { foreign: ["zigbee2mqtt/#", "zigbee2mqtt/bridge/#"] } },
  });
  let broken = false;
  const add = files.append;
  files.append = async (dir, file, text) => {
    if (broken && file === "2026-12-08T22.jsonl") throw new Error("no space left on device");
    return add(dir, file, text);
  };
  await t.start(trace);
  await t.advance("10s");
  await t.publish("zigbee2mqtt/bridge/state", { state: "online" });
  await t.advance("6s");
  const lines = (topic: string) => written().filter((e) => e.topic === topic).length;
  assert.equal(lines("zigbee2mqtt/bridge/state"), 1, "both filters match it");
  // one round of writing holds the end of an hour and the start of the next, whose file fails
  await t.advance(Date.parse("2026-12-08T21:59:58Z") - Date.now());
  broken = true;
  await t.publish("zigbee2mqtt/a", { n: 1 });
  await t.advance("3s");
  await t.publish("zigbee2mqtt/b", { n: 2 });
  await t.advance("2m");
  assert.match(t.state("trace").error, /no space left/);
  assert.equal(lines("zigbee2mqtt/b"), 0);
  broken = false;
  await t.advance("10m");
  assert.equal(t.state("trace").error, null);
  assert.equal(lines("zigbee2mqtt/b"), 1);
  assert.equal(lines("zigbee2mqtt/a"), 1, "what the first file took is not written again");
});

test("its settings: other foreign topics are followed after a restart of its own, fewer days prune at once; without a data directory the state says so", async () => {
  const { t, files } = await durable();
  await t.start(trace);
  for (let day = 0; day < 3; day++) {
    await t.publish("zigbee2mqtt/meter", { day });
    await t.advance("1d");
  }
  assert.equal(t.state("trace").since?.slice(0, 10), "2026-12-08");
  await t.settings("trace", { keepDays: 1 });
  await t.settle();
  assert.ok(
    [...files.all.keys()].every((k) => k.slice(DIR.length + 1) >= "2026-12-10T21"),
    "the hours of the first days went at once",
  );
  assert.equal(t.state("trace").since?.slice(0, 10) >= "2026-12-10", true);

  await t.settings("trace", { foreign: ["shellies/#"] });
  await t.publish("shellies/plug", { on: true });
  await t.publish("zigbee2mqtt/meter", { day: 9 });
  const now = await t.call("trace", "query", { contains: "day" });
  assert.equal(now.entries.at(-1)?.payload !== '{"day":9}', true, "no longer followed");
  assert.equal((await t.call("trace", "why", { topic: "shellies/plug" })).length, 1);

  // the runtime comes back without DATA_DIR: nothing of the disk is claimed any more
  delete t.env.DATA_DIR;
  await t.restart({ downFor: "1s" });
  const s = t.state("trace");
  assert.deepEqual([s.durable, s.since, s.bytes], [false, null, 0]);
});

test("a retained message made while the trace was not listening is written when it is seen again, with the time it was made, and once", async () => {
  const { t, written } = await durable();
  await t.start(porch);
  await t.call("porch", "on"); // nobody traces yet
  const madeAt = Date.now();
  await t.advance("8s");
  await t.start(trace);
  await t.advance("6s");
  const state = () => written().filter((e) => e.topic === "home/porch/state");
  assert.deepEqual(
    state().map((e) => [e.payload, e.at]),
    [['{"on":true}', madeAt]],
    "the state it found, with the time it was made, not the time it was seen",
  );
  // the trace stops, the house goes on, the trace is back: only what it missed is written
  await t.stop("trace");
  await t.call("porch", "off");
  await t.advance("1h");
  await t.start(trace);
  await t.advance("6s");
  await t.restart({ downFor: "10s" });
  await t.advance("6s");
  assert.deepEqual(
    state().map((e) => e.payload),
    ['{"on":true}', '{"on":false}'],
    "each once, across two more starts",
  );
  const then: string[] = await t.call("trace", "why", {
    service: "porch",
    at: new Date(madeAt + 5000).toISOString(),
  });
  assert.match(then[0]!, /^home\/porch\/state {2}\{"on":true\}/, "how it was before the trace ran");
});
