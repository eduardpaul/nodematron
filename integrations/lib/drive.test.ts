import { defineService } from "../../runtime/host.ts";
import { assert, harness, test } from "../../runtime/testing.ts";
import {
  borrower,
  check,
  confirm,
  type DriveOptions,
  leaseCommands,
  manualHolds,
  mayUndo,
  newOrder,
  renew,
  send,
} from "./drive.ts";

const OPTS: DriveOptions = { device: "device/lamp", timer: "confirm", confirmMs: 5000, tries: 3 };

// the service: one order for one lamp; the situation is a word the test sets
const driver = (o: Partial<DriveOptions> = {}) =>
  defineService({
    id: "driver",
    state: { result: null as any, situation: "evening" },
    store: { order: newOrder() },
    timers: {
      async confirm(ctx) {
        ctx.setState({ result: await check(ctx, ctx.store.order, { ...OPTS, ...o }) });
      },
    },
    commands: {
      want: {
        doc: "",
        args: { state: { type: "string", required: true } },
        async run(ctx, { state }) {
          if (manualHolds(ctx.store.order, ctx.state.situation)) return "manual holds";
          return send(ctx, ctx.store.order, { state }, { ...OPTS, ...o, mine: state === "ON" });
        },
      },
      off: {
        doc: "",
        async run(ctx) {
          if (!mayUndo(ctx.store.order)) return "not mine";
          return send(ctx, ctx.store.order, { state: "OFF" }, { ...OPTS, ...o, mine: false });
        },
      },
      situation: {
        doc: "",
        args: { s: { type: "string", required: true } },
        run: (ctx, { s }) => ctx.setState({ situation: s }),
      },
    },
    setup(ctx) {
      ctx.watch("device/lamp" as any, (s: any) => {
        const r = confirm(ctx, ctx.store.order, s, { ...OPTS, ...o }, ctx.state.situation);
        if (r) ctx.setState({ result: r });
      });
    },
  });

test("an order is sent, confirmed by the device's report, and not sent again when it already shows", async () => {
  const t = await harness();
  const lamp = await t.device("lamp", { state: "OFF" });
  await t.start(driver());
  assert.equal(await t.call("driver", "want", { state: "ON" }), true);
  assert.equal(t.state("driver").result, "confirmed");
  assert.equal(t.store("driver").order.ok, true);
  assert.equal(await t.call("driver", "want", { state: "ON" }), false, "it already shows it");
  assert.equal(lamp.of("set").length, 1);
});

test("an order not confirmed goes again, then fails, told once; the device answering again is told too", async () => {
  const t = await harness();
  const lamp = await t.device("lamp", { state: "OFF" });
  const told: string[] = [];
  await t.start(
    driver({
      failed: (_c, r) => void told.push(`failed: ${r}`),
      recovered: () => void told.push("back"),
    }),
  );
  lamp.silent();
  await t.call("driver", "want", { state: "ON" });
  await t.advance("5s");
  assert.equal(t.state("driver").result, "again");
  await t.restart(); // the order and its timer survive
  await t.advance("10s");
  assert.equal(t.state("driver").result, "failed");
  assert.equal(lamp.of("set").length, 3);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /did not confirm/);
  lamp.silent(false);
  await lamp.set({ state: "ON" });
  assert.deepEqual(told.at(-1), "back");
});

test("whose it is: a person's change is a manual order that holds until the situation changes; off only what it switched on", async () => {
  const t = await harness();
  const lamp = await t.device("lamp", { state: "OFF" });
  await t.start(driver());
  await t.call("driver", "want", { state: "ON" });
  await lamp.set({ state: "OFF" }); // a person switched it off
  assert.equal(t.state("driver").result, "manual");
  assert.equal(await t.call("driver", "want", { state: "ON" }), "manual holds");
  assert.equal(await t.call("driver", "off"), "not mine");
  await t.call("driver", "situation", { s: "night" });
  assert.equal(
    await t.call("driver", "want", { state: "ON" }),
    true,
    "a new situation: its rules again",
  );
  assert.equal(await t.call("driver", "off"), true, "it switched it on: it may switch it off");
});

test("leases: the borrower is who calls (meta.from), renews by calling again, and the lease ends on time", async () => {
  const t = await harness();
  await t.start(
    defineService({
      id: "lender",
      store: { leases: {} as Record<string, number> },
      commands: {
        ...leaseCommands((ctx) => ctx.store.leases),
        holder: { doc: "", run: (ctx) => borrower(ctx.store.leases) },
      },
    }),
    defineService({
      id: "scene",
      commands: { borrow: { doc: "", run: (ctx) => renew(ctx, "lender", 60e3) } },
    }),
  );
  await t.call("scene", "borrow");
  assert.equal(await t.call("lender", "holder"), "scene");
  await t.advance("50s");
  await t.call("scene", "borrow");
  await t.advance("50s");
  assert.equal(await t.call("lender", "holder"), "scene", "renewed");
  await t.advance("11s");
  assert.equal(await t.call("lender", "holder"), null);
  await assert.rejects(t.call("lender", "lend", { ms: 5000 }), /only a service/);
});
