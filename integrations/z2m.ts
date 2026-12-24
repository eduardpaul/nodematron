// Zigbee2MQTT integration: every paired device becomes a "device/<name>" service with its
// state mirrored from zigbee2mqtt/<name>, its availability, and a typed "set" command built
// from what the device exposes (only what it can actually be set to). The state's types come
// from the exposes too, so other services get them typed.
//
// A light's `set` also takes `level` (percent, for brightness), `fade` (seconds, Zigbee2MQTT's
// transition) and `color: { hex: "#ff8800" }`. With `confirm: true` it answers once the device
// reports the new values (or with `confirmed: false` after `confirmMs`): no service needs to
// publish to zigbee2mqtt/<name>/set itself. `refresh` asks the device to report everything it
// can.
import { type ArgSpec, defineService, type Msg, type ServiceSpec } from "../runtime/host.ts";
import { exposedState } from "../runtime/schema.ts";

function settable(exposes: any[], out: Record<string, ArgSpec> = {}): Record<string, ArgSpec> {
  for (const e of exposes || []) {
    // a composite with a property (a bulb's color) is set as one object; other groups (light) are containers
    if (e.features && !(e.type === "composite" && e.property)) {
      settable(e.features, out);
      if (e.type === "light" && !out.transition)
        out.transition = { type: "number", min: 0, max: 300, unit: "s", doc: "fade time" };
      continue;
    }
    if (!e.property || !(e.access & 2)) continue;
    if (e.type === "binary")
      out[e.property] = {
        type: "enum",
        values: [e.value_on, e.value_off, ...(e.value_toggle ? [e.value_toggle] : [])].map(String),
        doc: e.description,
      };
    else if (e.type === "numeric")
      out[e.property] = {
        type: "number",
        min: e.value_min,
        max: e.value_max,
        unit: e.unit,
        doc: e.description,
      };
    else if (e.type === "enum")
      out[e.property] = { type: "enum", values: e.values, doc: e.description };
    else if (e.type === "composite") {
      const props: Record<string, ArgSpec> = {};
      for (const f of e.features || [])
        if (f.property)
          props[f.property] =
            f.type === "numeric"
              ? { type: "number", min: f.value_min, max: f.value_max }
              : { type: "any" };
      const had = out[e.property]?.props;
      out[e.property] = { type: "object", props: { ...(had || {}), ...props }, doc: e.description };
    }
  }
  return out;
}

// Properties a device reports when asked (access bit 4: zigbee2mqtt/<name>/get).
function gettable(exposes: any[], out: string[] = []): string[] {
  for (const e of exposes || []) {
    if (e.features && !e.property) {
      gettable(e.features, out);
      continue;
    }
    if (e.property && e.access & 4 && !out.includes(e.property)) out.push(e.property);
  }
  return out;
}

function classes(exposes: any[]): string[] {
  const all = JSON.stringify(exposes || []);
  const c = ["device"];
  if ((exposes || []).some((e: any) => e.type === "light")) c.push("light");
  if ((exposes || []).some((e: any) => e.type === "climate")) c.push("climate");
  if (all.includes('"battery"')) c.push("battery");
  if (all.includes('"occupancy"')) c.push("motion");
  return c;
}

/** The brightness's range, if the device has one (a dimmable light). */
function brightnessMax(exposes: any[]): number | null {
  for (const e of exposes || []) {
    if (e.property === "brightness" && e.type === "numeric") return e.value_max ?? 254;
    if (e.features) {
      const m = brightnessMax(e.features);
      if (m !== null) return m;
    }
  }
  return null;
}

/** What Zigbee2MQTT is sent for `set`'s arguments: level → brightness, fade → transition. */
export function toZigbee(a: Record<string, any>, maxBrightness: number | null) {
  const { level, fade, confirm: _c, confirmMs: _m, ...out } = a;
  if (level !== undefined && maxBrightness !== null)
    out.brightness = Math.round((Math.max(0, Math.min(100, level)) * maxBrightness) / 100);
  if (fade !== undefined && out.transition === undefined) out.transition = fade;
  if (out.color?.hex && !out.color.hex.startsWith("#"))
    out.color = { ...out.color, hex: `#${out.color.hex}` };
  return out;
}

/** Whether a report shows what was sent (numbers within 2: devices round them; colour and
 * transition are not compared). */
export function reportShows(state: any, sent: Record<string, any>) {
  if (!state || typeof state !== "object") return false;
  return Object.entries(sent).every(([k, v]) => {
    if (k === "transition" || k === "color") return true;
    const s = state[k];
    if (typeof v === "number" && typeof s === "number") return Math.abs(s - v) <= 2;
    if (v && typeof v === "object") return true;
    return s === v;
  });
}

function deviceSpec(d: any): ServiceSpec {
  const name = d.friendly_name,
    def = d.definition || {};
  const args = settable(def.exposes);
  const readable = gettable(def.exposes);
  const maxB = brightnessMax(def.exposes);
  if (Object.keys(args).length) {
    if (maxB !== null)
      args.level = { type: "number", min: 0, max: 100, unit: "%", doc: "brightness in percent" };
    if (args.transition)
      args.fade = { type: "number", min: 0, max: 300, unit: "s", doc: "fade time (transition)" };
    if (args.color?.props)
      args.color.props.hex = {
        type: "string",
        pattern: "#?[0-9a-fA-F]{6}",
        doc: "a colour as #rrggbb",
      };
    args.confirm = {
      type: "boolean",
      doc: "answer once the device reports the new values ({ confirmed })",
    };
    args.confirmMs = { type: "number", min: 100, max: 30000, doc: "how long to wait (5000)" };
  }
  return {
    id: `device/${name}`,
    kind: "device",
    provides: classes(def.exposes),
    title: [def.vendor, def.description].filter(Boolean).join(" ") || name,
    doc: `Zigbee device ${name} (${def.model || "?"}), through Zigbee2MQTT.`,
    state: { available: null },
    // what it reports, from its exposes; it may report more (last_seen, update...)
    types: {
      ...exposedState(def.exposes),
      available: { type: "boolean", nullable: true, doc: "online in Zigbee2MQTT" },
    },
    openState: true,
    // a device that reports the same values again (an answer to `get`) is still alive: say it
    alwaysPublish: true,
    commands: {
      ...(Object.keys(args).length
        ? {
            set: {
              doc: `Set ${name}: ${Object.keys(args)
                .filter((k) => k !== "confirm" && k !== "confirmMs")
                .join(", ")}`,
              args,
              returns: {
                type: "object",
                props: {
                  sent: { type: "object" },
                  confirmed: { type: "boolean", required: false },
                },
              },
              kind: "action",
              // waiting for the report must not hold the turns that apply it
              concurrent: true,
              timeoutMs: 35000,
              async run(ctx: any, a: any) {
                const sent = toZigbee(a, maxB);
                ctx.mqtt.publish(`zigbee2mqtt/${name}/set`, sent);
                if (!a.confirm) return { sent };
                const shown = Object.fromEntries(
                  Object.entries(sent).filter(([k]) => k !== "transition"),
                );
                try {
                  await ctx.until(ctx.id, (s: any) => reportShows(s, shown), a.confirmMs ?? 5000);
                  return { sent, confirmed: true };
                } catch {
                  return { sent, confirmed: false };
                }
              },
            },
          }
        : {}),
      ...(readable.length
        ? {
            get: {
              doc: `Ask ${name} to report ${readable.join(", ")} now (the answer arrives as state)`,
              args: {
                fields: {
                  type: "array",
                  of: { type: "enum", values: readable },
                  doc: "default: all it can report on request",
                },
              },
              kind: "query",
              run(ctx: any, a: any) {
                const f = a.fields?.length ? a.fields : readable;
                const body = Object.fromEntries(f.map((k: string) => [k, ""]));
                ctx.mqtt.publish(`zigbee2mqtt/${name}/get`, body);
                return { sent: body };
              },
            },
            refresh: {
              doc: `Ask ${name} to report everything it can now (the device contract's refresh)`,
              kind: "query",
              run(ctx: any) {
                const body = Object.fromEntries(readable.map((k: string) => [k, ""]));
                ctx.mqtt.publish(`zigbee2mqtt/${name}/get`, body);
                return { sent: body };
              },
            },
          }
        : {}),
    },
    setup(ctx) {
      ctx.on(`mqtt:zigbee2mqtt/${name}`, (m: Msg) => {
        if (m.payload && typeof m.payload === "object") ctx.setState(m.payload);
      });
      ctx.on(`mqtt:zigbee2mqtt/${name}/availability`, (m: Msg) =>
        ctx.setState({ available: m.payload?.state === "online" }),
      );
    },
  };
}

export default defineService({
  id: "z2m",
  kind: "integration",
  title: "Zigbee2MQTT",
  doc: "Turns Zigbee2MQTT's devices into device services.",
  state: { bridge: "unknown", devices: [] as string[] },
  setup(ctx) {
    ctx.on("mqtt:zigbee2mqtt/bridge/state", (m) =>
      ctx.setState({ bridge: m.payload?.state ?? m.payload }),
    );
    // the whole device list each time: a new device starts, an unpaired one stops being
    // advertised, and one that does not start (it must not keep the rest from starting) is tried
    // again with the next list
    ctx.on("mqtt:zigbee2mqtt/bridge/devices", async (m) => {
      const list = (m.payload || []).filter((d: any) => d.type !== "Coordinator" && d.definition);
      const { failed } = await ctx.provideAll(list.map(deviceSpec));
      for (const f of failed) ctx.warn(`${f.id} did not start: ${f.error}`);
      const bad = new Set(failed.map((f) => f.id));
      ctx.setState({
        devices: list
          .map((d: any) => d.friendly_name as string)
          .filter((n: string) => !bad.has(`device/${n}`))
          .sort(),
      });
    });
  },
});
