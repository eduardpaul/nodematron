// Entrance light. On while it is dark when
//   - somebody rings: for `seconds`;
//   - the doorbell's camera sees a person: motion that lasts `motionSeconds`, with gaps of
//     `gapSeconds` at most (somebody standing still, turning), lit until `seconds` after
//     the motion ends. Motion in the first `guardSeconds` after the light switched does not
//     count (the picture changes with the light). Ported from luz.js «movimiento».
// Off with a durable timer: a restart in between still switches it off on time. By hand
// from any surface: on / off stay until "auto".
import { type Ctx, defineService } from "../../runtime/host.ts";
import {
  distinctUntilChanged,
  filter,
  map,
  of,
  share,
  switchMap,
  timer,
} from "../../runtime/rx.ts";

const BULB = "device/porch-light";

async function light(ctx: Ctx, on: boolean, reason: string) {
  const changed = ctx.state.on !== on;
  if (changed) await ctx.call(BULB, "set", { state: on ? "ON" : "OFF" });
  const until = ctx.timer("off").due;
  ctx.setState({
    on,
    reason,
    until: on && until ? new Date(until).toISOString() : null,
    changedAt: changed ? Date.now() : ctx.state.changedAt,
  });
  ctx.emit("switched", { on, reason });
}

// Lights it for `seconds` from now, unless it is day or it is in manual.
async function lightFor(ctx: Ctx, reason: string) {
  if (!ctx.state.dark || ctx.state.mode !== "auto") return;
  ctx.timer("off").in(ctx.store.seconds * 1000);
  await light(ctx, true, reason);
}

const sec = { type: "number", min: 0.1, max: 3600 } as const;

export default defineService({
  id: "entrada",
  kind: "automation",
  title: "Luz de la entrada",
  doc: "Lights the entrance at night when somebody rings or stands at the door; by hand until 'auto'.",
  state: {
    on: false,
    mode: "auto",
    reason: "",
    until: null,
    dark: false,
    changedAt: 0,
    presence: false,
  },
  types: {
    mode: { type: "enum", values: ["auto", "manual"] },
    reason: {
      type: "enum",
      values: ["", "doorbell", "person", "manual", "auto", "timer"],
      doc: "why it is as it is",
    },
    until: { type: "string", nullable: true, doc: "ISO time it goes off by itself" },
  },
  store: { seconds: 300, motionSeconds: 30, gapSeconds: 5, guardSeconds: 20 },
  events: {
    switched: {
      doc: "The light was switched",
      payload: { on: { type: "boolean" }, reason: { type: "string" } },
    },
  },
  commands: {
    on: {
      doc: "Switch it on (stays on until 'auto')",
      async run(ctx) {
        ctx.timer("off").cancel();
        ctx.setState({ mode: "manual" });
        await light(ctx, true, "manual");
      },
    },
    off: {
      doc: "Switch it off (stays off until 'auto')",
      async run(ctx) {
        ctx.timer("off").cancel();
        ctx.setState({ mode: "manual" });
        await light(ctx, false, "manual");
      },
    },
    auto: {
      doc: "Back to automatic",
      async run(ctx) {
        ctx.setState({ mode: "auto" });
        if (ctx.state.on) await light(ctx, false, "auto");
      },
    },
    config: {
      doc: "Seconds it stays on; what counts as a person at the door",
      args: {
        seconds: { ...sec, doc: "on for this long" },
        motionSeconds: sec,
        gapSeconds: sec,
        guardSeconds: sec,
      },
      run(ctx, args) {
        ctx.setStore(args);
        const { seconds, motionSeconds, gapSeconds, guardSeconds } = ctx.store;
        return { seconds, motionSeconds, gapSeconds, guardSeconds };
      },
    },
  },
  timers: {
    async off(ctx) {
      if (ctx.state.mode === "auto" && ctx.state.on) await light(ctx, false, "timer");
    },
  },
  setup(ctx) {
    ctx.watch("sun", (sun) => ctx.setState({ dark: !!sun.dark }));
    ctx.on("doorbell/event/press", () => lightFor(ctx, "doorbell"));

    // The camera says when motion starts and ends; repeats don't count.
    const motion$ = ctx.event$("doorbell", "motion").pipe(
      map((e) => e.value),
      distinctUntilChanged(),
    );
    // A presence: from the first motion until it has stopped for longer than the gap.
    // share(): used twice below, one pipeline (streams are cold: each use runs its own copy).
    const presence$ = motion$.pipe(
      switchMap((on) =>
        on ? of(true) : timer(ctx.store.gapSeconds * 1000).pipe(map(() => false)),
      ),
      distinctUntilChanged(),
      share(),
    );
    // A person: a presence that goes on for motionSeconds, not just after the light switched.
    const person$ = presence$.pipe(
      switchMap((p) => (p ? timer(ctx.store.motionSeconds * 1000) : of())),
      filter(() => Date.now() - ctx.state.changedAt > ctx.store.guardSeconds * 1000),
    );

    ctx.react(presence$, (presence) => {
      ctx.setState({ presence });
      // the person left: off `seconds` from now, not from when they were first seen
      if (!presence && ctx.state.on && ctx.state.reason === "person")
        ctx.timer("off").in(ctx.store.seconds * 1000);
    });
    ctx.react(person$, () => lightFor(ctx, "person"));
  },
});
