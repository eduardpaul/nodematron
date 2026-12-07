// Fixture for the studio's analyzer (studio/reflect.test.ts): the patterns AGENTS.md asks for,
// written the way services write them. It runs too (nothing here reaches the outside at start).
import { type Ctx, defineService } from "../../runtime/host.ts";

const LAMP = "device/porch-light";
const TOPICS = ["hap/a", "hap/b"];

// Its first parameter is not a ctx: `list.emit` is not an effect of this service.
function relay(list: { emit(x: string): void }, x: string) {
  list.emit(x);
}

// Lights the lamp for a while, only when it is dark.
async function lampFor(ctx: Ctx, seconds: number) {
  if (!ctx.state.dark) return;
  await ctx.call(LAMP, "set", { state: "ON" });
  ctx.timer("off").in(seconds * 1000);
}

// Inputs registered by a helper called from setup.
function wire(ctx: Ctx) {
  ctx.on("button/event/press", () => lampFor(ctx, ctx.store.seconds));
}

export default defineService({
  id: "patterns",
  kind: "automation",
  title: "Patterns",
  doc: "Fixture: guards, ctx.get checks, schedules, routes, HTTP, secrets, env flags, loops.",
  state: { dark: false, hits: 0 },
  store: { seconds: 120, items: {} as Record<string, number> },
  events: { seen: "something was seen" },
  commands: {
    config: {
      doc: "Seconds the lamp stays on",
      args: { seconds: { type: "number", min: 1, max: 3600, required: true } },
      run(ctx, { seconds }) {
        ctx.setStore({ seconds });
        return { seconds };
      },
    },
    ping: {
      doc: "Asks the outside world",
      async run(ctx) {
        const token = ctx.secret("PING_TOKEN");
        if (!token) return { ok: false };
        const r = await ctx.http.request("https://ping.example.com/v1", { bearer: token });
        return r.body;
      },
    },
    relay: {
      doc: "Calls a helper whose first parameter is not a ctx",
      run() {
        relay({ emit() {} }, "x");
      },
    },
    lamp: {
      doc: "The lamp now",
      async run(ctx) {
        await ctx.call(LAMP, "set", { state: "ON", brightness: 200 });
      },
    },
  },
  timers: {
    async off(ctx) {
      await ctx.call(LAMP, "set", { state: "OFF" });
    },
  },
  schedules: {
    nightly: {
      cron: "10 3 * * *",
      doc: "Forget the day's items",
      run(ctx) {
        ctx.setStore({ items: {} });
      },
    },
  },
  routes: {
    "POST /hooks/patterns": (ctx, req) => {
      ctx.emit("seen", { from: req.path });
      return { status: 204 };
    },
  },
  setup(ctx) {
    ctx.watch("sun", (s) => ctx.setState({ dark: !!s.dark }));
    wire(ctx);
    ctx.on("doorbell/event/press", async () => {
      const sun = await ctx.get("sun");
      if (sun?.dark !== true) return;
      await ctx.notify("Doorbell at night");
    });
    // a foreign contract, switched off with an env flag
    if (ctx.env("COMPAT_TOPICS", "1") === "1")
      ctx.on("mqtt:light/cmd", () =>
        ctx.mqtt.publish("light/state", { on: true }, { retain: true }),
      );
    for (const t of TOPICS) ctx.on(`mqtt:${t}`, () => ctx.setState({ hits: ctx.state.hits + 1 }));
  },
});
