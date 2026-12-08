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
