// An example automation: the garden light goes on when it gets dark and off a while later.
// Copy this directory to start your own (cp -r starter services), then change or delete this file.
// What it shows: settings set in the app, another service's state (sun), a device command,
// a durable timer (it survives restarts), commands and an event. Its test: garden.test.ts.
import { type Ctx, defineService } from "../runtime/host.ts";

export default defineService({
  id: "garden",
  kind: "automation",
  title: "Garden light",
  doc: "On at dusk, off after `minutes`. `on` and `off` by hand.",
  settings: {
    light: {
      type: "string",
      default: "device/garden-light",
      doc: "The light: a Zigbee2MQTT device is device/<its friendly name>",
    },
    minutes: {
      type: "number",
      default: 240,
      min: 1,
      max: 1440,
      doc: "How long it stays on after dusk",
    },
  },
  state: { on: false, dark: false, reason: null },
  types: {
    reason: { type: "string", nullable: true, doc: "why it is as it is: dusk, command, timer" },
  },
  events: {
    switched: {
      doc: "On or off",
      payload: { on: { type: "boolean" }, reason: { type: "string" } },
    },
  },
  commands: {
    on: {
      doc: "On now; off after the minutes (the setting's, or these)",
      args: { minutes: { type: "number", min: 1, max: 1440 } },
      async run(ctx, { minutes }) {
        await light(ctx, true, "command");
        ctx.timer("off").in((minutes ?? ctx.settings.minutes) * 60_000);
      },
    },
    off: {
      doc: "Off now",
      async run(ctx) {
        ctx.timer("off").cancel();
        await light(ctx, false, "command");
      },
    },
  },
  timers: {
    async off(ctx) {
      await light(ctx, false, "timer");
    },
  },
  setup(ctx) {
    // sun's state comes first as it is now (retained), then on every change. `dark` is kept in our
    // state, so a restart in the middle of the night does not count as a new dusk.
    ctx.watch("sun", async (sun) => {
      const dark = !!sun?.dark;
      if (dark === ctx.state.dark) return;
      ctx.setState({ dark });
      if (!dark) return;
      await light(ctx, true, "dusk");
      ctx.timer("off").in(ctx.settings.minutes * 60_000);
    });
  },
});

async function light(ctx: Ctx, on: boolean, reason: string) {
  // the light's id is a setting, so it is only known at run time: `as any` opts out of the generated types
  await ctx.call(ctx.settings.light as any, "set", { state: on ? "ON" : "OFF" });
  ctx.setState({ on, reason });
  ctx.emit("switched", { on, reason });
}
