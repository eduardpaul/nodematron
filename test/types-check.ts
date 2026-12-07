// Compile-time checks of the generated types (test/services.d.ts) and of defineService.
// Never run: `npx tsc -p .` fails if a line marked @ts-expect-error stops being an error,
// or if a correct line becomes one.
import { type CtxOf, defineService, type Providing } from "../runtime/host.ts";
import { filter, map } from "../runtime/rx.ts";

defineService({
  id: "types-check",
  state: { count: 0, mode: "idle", last: null },
  types: {
    mode: { type: "enum", values: ["idle", "busy"] },
    last: { type: "string", nullable: true },
  },
  store: { seconds: 5 },
  events: { done: { doc: "finished", payload: { ok: { type: "boolean" } } }, poked: "no payload" },
  commands: {
    config: {
      doc: "set it",
      args: { seconds: { type: "number", min: 1, required: true }, label: { type: "string" } },
      run(ctx, args) {
        const s: number = args.seconds; // required -> number
        // @ts-expect-error optional -> string | undefined
        const l: string = args.label;
        ctx.setStore({ seconds: s });
        // @ts-expect-error not in the store
        ctx.setStore({ secs: s });
      },
    },
  },
  async setup(ctx) {
    // ---- its own state, store and events
    ctx.setState({ count: ctx.state.count + 1, mode: "busy", last: "now" });
    // @ts-expect-error not a mode
    ctx.setState({ mode: "sideways" });
    // @ts-expect-error a typo
    ctx.setState({ cuont: 1 });
    ctx.emit("done", { ok: true });
    ctx.emit("poked");
    // @ts-expect-error the payload is described: required
    ctx.emit("done");
    // @ts-expect-error not declared
    ctx.emit("finished", {});

    // ---- other services' commands: ids, names, arguments and results from their $meta
    const r = await ctx.call("device/porch-light", "set", { state: "ON", brightness: 120 });
    const sent: Record<string, any> = r.sent;
    // @ts-expect-error a typo in the id
    await ctx.call("device/porch-ligth", "set", { state: "ON" });
    // @ts-expect-error no such command
    await ctx.call("device/porch-light", "toggle");
    // @ts-expect-error not one of ON | OFF | TOGGLE
    await ctx.call("device/porch-light", "set", { state: "MAYBE" });
    // @ts-expect-error brightness is a number
    await ctx.call("device/porch-light", "set", { brightness: "high" });
    // @ts-expect-error not an argument of set
    await ctx.call("device/porch-light", "set", { colour: "red" });
    await ctx.call("sun", "override", { dark: null });
    // @ts-expect-error dark is required
    await ctx.call("sun", "override");
    await ctx.call("light", "auto"); // no arguments: none needed
    await ctx.call(String("device/garden-light") as any, "set", { anything: 1 }); // dynamic: opt out

    // ---- streams typed from the source
    ctx.react(ctx.state$("sun").pipe(map((s) => s.dark)), (dark) => {
      const d: boolean = dark;
    });
    // @ts-expect-error a typo in a state field
    ctx.state$("sun").pipe(map((s) => s.drak));
    ctx.react(ctx.event$("doorbell", "motion"), (e) => {
      const v: boolean = e.value;
    });
    // @ts-expect-error no such event
    ctx.event$("doorbell", "ring");
    ctx.react(ctx.states$("device/+").pipe(filter((d) => d.id === "device/porch-light")), (d) => {
      if (d.id === "device/porch-light") {
        const b: number | undefined = d.state.brightness;
      }
    });
    // a device's other fields are unknown until checked (devices report more than they describe)
    ctx.watch("device/+", (st) => {
      if (typeof st.battery === "number") Math.round(st.battery);
    });
    // @ts-expect-error no services under "devices/"
    ctx.states$("devices/+");
    const lights: Providing<"light">[] = ["device/porch-light", "device/garden-light"];
    // @ts-expect-error a smoke detector is not a light
    const notLight: Providing<"light"> = "device/kitchen-smoke";
  },
});

// settings: typed from their specs; without a default they may be null
defineService({
  id: "settings-check",
  settings: {
    host: { type: "string", doc: "The TV" },
    secure: { type: "enum", values: ["auto", "wss", "ws"], default: "auto", doc: "Scheme" },
  },
  setup(ctx) {
    const s: "auto" | "wss" | "ws" = ctx.settings.secure;
    // @ts-expect-error no default: string | null
    const h: string = ctx.settings.host;
    // @ts-expect-error no such setting
    ctx.settings.hots;
  },
  onSettings(ctx, changed) {
    // @ts-expect-error only declared names
    const c: "nope"[] = changed;
  },
});

// ---- the service kit: local memory, defaults and unions in arguments, CtxOf for helpers
const kit = defineService({
  id: "types-kit",
  state: { on: false },
  store: { visits: {} as Record<string, number> },
  local: () => ({ hits: 0, sockets: [] as string[] }),
  settings: { minutes: { type: "number", default: 5, live: true, doc: "" } },
  commands: {
    dim: {
      doc: "",
      args: {
        level: { type: "number", default: 50 },
        to: {
          type: "union",
          variants: [{ type: "string" }, { type: "array", of: { type: "string" } }],
        },
      },
      run(ctx, a) {
        const level: number = a.level; // a default: always given
        const to: string | string[] | undefined = a.to;
        ctx.local.hits++;
        // @ts-expect-error not in local
        ctx.local.nope = 1;
        return { level, to };
      },
    },
  },
});
type KitCtx = CtxOf<typeof kit>;
function helper(ctx: KitCtx) {
  const n: number = ctx.store.visits.a ?? 0;
  const m: number = ctx.settings.minutes;
  ctx.setState({ on: n + m > 0 });
  // @ts-expect-error not in the state
  ctx.setState({ off: true });
  const hits: number = ctx.local.hits;
  return hits;
}
void helper;
