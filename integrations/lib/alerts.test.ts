import { defineService } from "../../runtime/host.ts";
import { assert, harness, test } from "../../runtime/testing.ts";
import { type AlertOptions, ack, clear, nextDue, raise, tick } from "./alerts.ts";
import { wakeAt } from "./holds.ts";
import { minuteOfDay } from "./time.ts";

const hhmm = (m: number) => {
  const x = ((m % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(x % 60).padStart(2, "0")}`;
};

const monitor = (o: AlertOptions) =>
  defineService({
    id: "monitor",
    store: { alerts: {} as Record<string, any> },
    timers: {
      async alerts(ctx) {
        await tick(ctx, ctx.store.alerts, o);
        wakeAt(ctx, "alerts", [nextDue(ctx.store.alerts, o)]);
      },
    },
    commands: {
      raise: {
        doc: "",
        args: { key: { type: "string", required: true }, text: { type: "string", required: true } },
        async run(ctx, { key, text }) {
          await raise(ctx, ctx.store.alerts, key, text, o);
          wakeAt(ctx, "alerts", [nextDue(ctx.store.alerts, o)]);
        },
      },
      clear: {
        doc: "",
        args: { key: { type: "string", required: true } },
        async run(ctx, { key }) {
          await clear(ctx, ctx.store.alerts, key, o);
          wakeAt(ctx, "alerts", [nextDue(ctx.store.alerts, o)]);
        },
      },
      ack: {
        doc: "",
        args: { key: { type: "string", required: true } },
        run(ctx, { key }) {
          ack(ctx.store.alerts, key);
          wakeAt(ctx, "alerts", [nextDue(ctx.store.alerts, o)]);
        },
      },
    },
  });

test("an alert is told once, reminded until acknowledged, and said to be over when it clears", async () => {
  const t = await harness();
  const chat = await t.notifier();
  await t.start(monitor({ remindMs: 60 * 60e3, maxReminders: 2, notify: { to: "owner" } }));
  await t.call("monitor", "raise", { key: "bat", text: "Porch battery 5 %" });
  await t.call("monitor", "raise", { key: "bat", text: "Porch battery 5 %" });
  assert.deepEqual(chat.texts(), ["Porch battery 5 %"]);
  await t.advance("1h");
  assert.deepEqual(chat.texts().at(-1), "Still: Porch battery 5 %");
  await t.restart();
  await t.call("monitor", "ack", { key: "bat" });
  await t.advance("3h");
  assert.equal(chat.texts().length, 2, "acknowledged: no more reminders");
  await t.call("monitor", "clear", { key: "bat" });
  assert.equal(chat.texts().at(-1), "Over: Porch battery 5 %");
  assert.equal(chat.last("send").chat, "owner");
});

test("in quiet hours an alert waits for their end; one that clears before it was told says nothing", async () => {
  const t = await harness({ at: "2026-03-10T12:00:00Z" });
  const chat = await t.notifier();
  const now = minuteOfDay();
  await t.start(monitor({ quiet: { from: hhmm(now - 60), to: hhmm(now + 30) } }));
  await t.call("monitor", "raise", { key: "a", text: "A" });
  await t.call("monitor", "raise", { key: "b", text: "B" });
  await t.call("monitor", "clear", { key: "b" });
  assert.deepEqual(chat.texts(), []);
  await t.advance("31m");
  assert.deepEqual(
    chat.texts(),
    ["A"],
    "told when the quiet hours end; B was never told, nor over",
  );
});

test("an alert the notifier refused is tried again a minute later, not at once", async () => {
  const t = await harness();
  const chat = await t.notifier();
  chat.failing();
  await t.start(monitor({ notify: { to: "owner" } }));
  await t.call("monitor", "raise", { key: "bat", text: "Porch battery 5 %" });
  const tries = () => chat.calls.filter((c) => c.command === "send").length;
  assert.equal(tries(), 1);
  await t.advance("30s");
  assert.equal(tries(), 1, "no loop of retries");
  chat.failing(false);
  await t.advance("31s");
  assert.equal(tries(), 2);
  assert.equal(t.store("monitor").alerts.bat.toldAt !== null, true);
});

test("a reminder the notifier refused is not dropped: it is tried again a minute later", async () => {
  const t = await harness();
  const chat = await t.notifier();
  await t.start(monitor({ remindMs: 60 * 60e3, notify: { to: "owner" } }));
  await t.call("monitor", "raise", { key: "bat", text: "Porch battery 5 %" });
  chat.failing();
  await t.advance("1h");
  assert.equal(chat.of("send").length, 2, "the reminder was tried");
  chat.failing(false);
  await t.advance("30s");
  assert.equal(chat.of("send").length, 2, "not at once");
  await t.advance("31s");
  assert.equal(chat.texts().at(-1), "Still: Porch battery 5 %");
  assert.equal(t.store("monitor").alerts.bat.reminders, 1);
});

const GROUP = { title: "Devices unreachable" };

test("a group is one notice: another alert is a line edited into it, a cleared one leaves it, the last one says it is over", async () => {
  const t = await harness();
  const chat = await t.notifier();
  await t.start(monitor({ group: GROUP, notify: { to: "owner" } }));
  await t.call("monitor", "raise", { key: "porch", text: "Porch sensor" });
  await t.advance("20s");
  await t.call("monitor", "raise", { key: "hall", text: "Hall sensor" });
  await t.call("monitor", "raise", { key: "hall", text: "Hall sensor" });
  assert.deepEqual(chat.texts(), ["Devices unreachable:\n- Porch sensor"], "one notice");
  assert.deepEqual(chat.of("edit"), [
    { chat: "owner", message_id: 101, text: "Devices unreachable:\n- Porch sensor\n- Hall sensor" },
  ]);
  await t.restart();
  // the first alert kept the notice: the one that is left keeps it now
  await t.call("monitor", "clear", { key: "porch" });
  assert.equal(chat.last("edit").text, "Devices unreachable:\n- Hall sensor");
  await t.call("monitor", "raise", { key: "hall", text: "Hall sensor (2 h)" });
  assert.equal(chat.last("edit").text, "Devices unreachable:\n- Hall sensor (2 h)");
  await t.call("monitor", "clear", { key: "hall" });
  assert.deepEqual(chat.texts(), [
    "Devices unreachable:\n- Porch sensor",
    "Over: Devices unreachable",
  ]);
  assert.deepEqual(t.store("monitor").alerts, {});
  assert.equal(t.timers("monitor").length, 0);
});

test("a group's notice is edited only while it is fresh: a later alert, and a reminder, replace it with a new one", async () => {
  const t = await harness();
  const chat = await t.notifier();
  await t.start(
    monitor({
      group: { title: "Batteries low", freshMs: 5 * 60e3 },
      remindMs: 60 * 60e3,
      maxReminders: 1,
    }),
  );
  await t.call("monitor", "raise", { key: "a", text: "Porch 5 %" });
  await t.advance("6m");
  await t.call("monitor", "raise", { key: "b", text: "Hall 8 %" });
  assert.equal(chat.of("edit").length, 0, "an edit six minutes later would go unseen");
  assert.deepEqual(chat.texts(), [
    "Batteries low:\n- Porch 5 %",
    "Batteries low:\n- Porch 5 %\n- Hall 8 %",
  ]);
  assert.deepEqual(
    chat.of("delete").map((d: any) => d.message_id),
    [101],
    "the notice it replaces is taken back",
  );
  await t.advance("1h");
  assert.equal(chat.texts().at(-1), "Still: Batteries low:\n- Porch 5 %\n- Hall 8 %");
  assert.deepEqual(
    chat.of("delete").map((d: any) => d.message_id),
    [101, 102],
  );
  await t.advance("3h");
  assert.equal(chat.texts().length, 3, "one reminder for the group, not one per alert");
  // a line that goes edits the newest notice, whatever its age
  await t.call("monitor", "clear", { key: "a" });
  assert.deepEqual(chat.last("edit"), {
    chat: "house",
    message_id: 103,
    text: "Batteries low:\n- Hall 8 %",
  });
});

test("a group in quiet hours, or with the notifier down, is told later as one notice", async () => {
  const t = await harness({ at: "2026-03-10T12:00:00Z" });
  const chat = await t.notifier();
  const now = minuteOfDay();
  await t.start(monitor({ group: GROUP, quiet: { from: hhmm(now - 60), to: hhmm(now + 30) } }));
  await t.call("monitor", "raise", { key: "a", text: "A" });
  await t.call("monitor", "raise", { key: "b", text: "B" });
  await t.call("monitor", "raise", { key: "c", text: "C" });
  await t.call("monitor", "clear", { key: "c" });
  assert.equal(chat.calls.length, 0, "nothing in quiet hours, not even for the one that cleared");
  chat.failing((_a, command) => command === "send");
  await t.advance(30.5 * 60e3);
  assert.equal(chat.of("send").length, 1, "tried when the quiet hours end");
  chat.failing(false);
  await t.advance("31s");
  assert.deepEqual(
    chat.calls.filter((c) => !c.error).map((c) => c.args.text),
    ["Devices unreachable:\n- A\n- B"],
  );
  // quiet hours again the next day: a changed line is edited without a sound, nothing is told
  await t.advance("23h");
  await t.call("monitor", "raise", { key: "a", text: "A (a day)" });
  assert.equal(chat.of("send").length, 2);
  assert.equal(chat.last("edit").text, "Devices unreachable:\n- A (a day)\n- B");
});

test("a group's line the notifier did not take is not told: tried again, and a notice that cannot be edited is replaced", async () => {
  const t = await harness();
  const chat = await t.notifier();
  await t.start(monitor({ group: GROUP }));
  await t.call("monitor", "raise", { key: "a", text: "A" });
  // the notifier is down while the notice is fresh: neither the edit nor a new notice goes
  chat.failing();
  await t.advance("1m");
  await t.call("monitor", "raise", { key: "b", text: "B" });
  assert.equal(t.store("monitor").alerts.b.toldAt, null, "nobody saw the line");
  chat.failing(false);
  await t.advance("61s");
  assert.equal(chat.last("edit").text, "Devices unreachable:\n- A\n- B");
  assert.equal(t.store("monitor").alerts.b.toldAt !== null, true);
  // the notice is gone from the chat (or too old to edit): the line comes as a new notice
  chat.failing((_a, command) => command === "edit" && "message to edit not found");
  await t.call("monitor", "raise", { key: "c", text: "C" });
  assert.equal(chat.texts().at(-1), "Devices unreachable:\n- A\n- B\n- C");
  assert.equal(t.store("monitor").alerts.c.toldAt !== null, true);
  await t.restart();
  assert.equal(
    t.store("monitor").alerts.a.notice.sent.sent[0].message_id,
    102,
    "kept: the new one",
  );
});

test("a group is not over while an alert still waits to be told: its line takes the place of the one that cleared, and it is told when the quiet hours end", async () => {
  const t = await harness({ at: "2026-03-10T12:00:00Z" });
  const chat = await t.notifier();
  const now = minuteOfDay();
  await t.start(monitor({ group: GROUP, quiet: { from: hhmm(now + 60), to: hhmm(now + 180) } }));
  await t.call("monitor", "raise", { key: "a", text: "A" });
  await t.advance("90m"); // quiet hours now
  await t.call("monitor", "raise", { key: "b", text: "B" });
  assert.equal(chat.of("send").length, 1, "B is not told in quiet hours");
  assert.equal(chat.last("edit").text, "Devices unreachable:\n- A\n- B", "but the notice lists it");
  await t.call("monitor", "clear", { key: "a" });
  assert.deepEqual(chat.texts(), ["Devices unreachable:\n- A"], "not over: B is still there");
  assert.equal(chat.last("edit").text, "Devices unreachable:\n- B");
  await t.advance("91m");
  assert.equal(chat.texts().at(-1), "Devices unreachable:\n- B", "told when the quiet hours end");
  assert.equal(chat.texts().length, 2);
  await t.call("monitor", "clear", { key: "b" });
  assert.equal(chat.texts().at(-1), "Over: Devices unreachable");
});

test("a group's notice that can no longer be edited is replaced without a sound; with the notifier down, a minute later", async () => {
  const t = await harness();
  const chat = await t.notifier();
  await t.start(monitor({ group: { title: "Batteries low" }, notify: { to: "owner" } }));
  await t.call("monitor", "raise", { key: "a", text: "Porch 5 %" });
  await t.call("monitor", "raise", { key: "b", text: "Hall 8 %" });
  await t.call("monitor", "raise", { key: "c", text: "Attic 9 %" });
  await t.advance("3d");
  chat.failing((_a, command) => command === "edit" && "message too old to edit");
  await t.call("monitor", "clear", { key: "a" });
  assert.deepEqual(
    chat.last("send"),
    { text: "Batteries low:\n- Hall 8 %\n- Attic 9 %", chat: "owner", silent: true },
    "good news makes no sound",
  );
  assert.deepEqual(
    chat.of("delete").map((d: any) => d.message_id),
    [101],
    "the notice that still listed it is taken back",
  );
  // everything refused: the notice is stale, and brought up to date once the notifier answers
  chat.failing();
  await t.call("monitor", "clear", { key: "b" });
  assert.ok(t.store("monitor").alerts.c.notice.staleAt, "known to be stale");
  await t.restart();
  chat.failing(false);
  await t.advance("61s");
  assert.deepEqual(chat.last("edit"), {
    chat: "owner",
    message_id: 102,
    text: "Batteries low:\n- Attic 9 %",
  });
  assert.equal(t.store("monitor").alerts.c.notice.staleAt, undefined);
  assert.equal(t.timers("monitor").length, 0);
});
