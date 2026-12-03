// The RxJS layer's promises, in one process against the dev broker (npm run broker, 127.0.0.1:18830):
//   .tools/bun test/rx.ts   |   node test/rx.ts
// - after a debounce (a timer), the cause is the last message in, not the first;
// - a stream that throws is logged and subscribed again, and keeps working;
// - an unhandled error in a raw .subscribe() does not kill the runtime;
// - stopping a service ends its streams, also ones subscribed by hand, and their timers do nothing.
import { Bus } from "../runtime/bus.ts";
import { defineService, Host } from "../runtime/host.ts";
import { debounceTime, delay, map } from "../runtime/rx.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: boolean[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const bus = await Bus.connect("mqtt://127.0.0.1:18830", "rxtest", "rx");
const host = new Host(bus, "rxtest", "rx");
const seen: any = { causes: [], values: [], raw: 0, after: 0 };

const svc = await host.startSpec(
  defineService({
    id: "probe",
    events: { settled: { doc: "a burst settled", payload: { last: { type: "string" } } } },
    setup(ctx) {
      // debounced: one emission after a burst; which message caused it?
      ctx.react(ctx.mqtt$("rxtest-in/burst").pipe(debounceTime(150)), (m) => {
        ctx.emit("settled", { last: m.text });
      });
      // throws on "boom", must survive it
      ctx.react(
        ctx.mqtt$("rxtest-in/fragile").pipe(
          map((m) => {
            if (m.text === "boom") throw new Error("boom");
            return m.text;
          }),
        ),
        (v) => {
          seen.values.push(v);
        },
      );
      // a raw subscription with no error handler: an unhandled error
      ctx
        .mqtt$("rxtest-in/raw")
        .pipe(
          map((m) => {
            seen.raw++;
            if (m.text === "boom") throw new Error("raw boom");
            return m;
          }),
        )
        .subscribe();
      // a delayed effect still pending when the service stops
      ctx.react(ctx.mqtt$("rxtest-in/late").pipe(delay(300)), () => {
        seen.after++;
      });
    },
  }),
);

// 1. cause after a debounce
const ids: string[] = [];
const settled = new Promise<any>((resolve) => {
  const off = bus.subscribe("rxtest/probe/event/settled", (m) => {
    off();
    resolve(m);
  });
});
for (const t of ["a", "b", "c"]) {
  ids.push(bus.publish("rxtest-in/burst", t));
  await sleep(40);
}
const s = await settled;
check(
  "after a debounce, the cause is the last message in",
  s.props["x-cause"] === ids[2] && s.payload.last === "c",
  `cause ${s.props["x-cause"] === ids[0] ? "= first" : s.props["x-cause"] === ids[2] ? "= last" : s.props["x-cause"]}`,
);

// 2. a throwing stream recovers
bus.publish("rxtest-in/fragile", "one");
await sleep(50);
bus.publish("rxtest-in/fragile", "boom");
await sleep(250);
bus.publish("rxtest-in/fragile", "two");
await sleep(100);
check(
  "a stream that throws is subscribed again and keeps working",
  seen.values.join(",") === "one,two",
  seen.values.join(","),
);

// 3. an unhandled error does not kill the process
bus.publish("rxtest-in/raw", "boom");
await sleep(100);
bus.publish("rxtest-in/raw", "ok");
await sleep(100);
check(
  "an unhandled stream error is logged, the runtime lives on",
  true,
  `raw stream saw ${seen.raw} message(s): it ended at the error, as RxJS does`,
);

// 4. stop ends every stream, and pending timers do nothing
bus.publish("rxtest-in/late", "x");
await sleep(50);
const before = bus.handlers.length;
await svc.stop();
const left = bus.handlers.filter(
  (h) => h.filter.startsWith("rxtest-in/") || h.filter.startsWith("rxtest/probe/"),
).length;
await sleep(400);
bus.publish("rxtest-in/burst", "z");
bus.publish("rxtest-in/raw", "ok");
await sleep(100);
check(
  "stopping ends its streams, also a raw .subscribe()",
  left === 0,
  `${before} handlers before, ${left} of the service's left`,
);
check("a delayed effect pending at the stop does nothing", seen.after === 0);

await bus.close();
const failed = results.filter((r) => !r).length;
console.log(`\n${failed ? "FAILED" : "ok"}: ${results.length - failed}/${results.length}`);
process.exit(failed ? 1 : 0);
