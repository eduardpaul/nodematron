// Zigbee2MQTT integration: every paired device becomes a "device/<name>" service with its
// state mirrored from zigbee2mqtt/<name>, its availability, and a typed "set" command built
// from what the device exposes (only what it can actually be set to). The state's types come
// from the exposes too, so other services get them typed.
import { type ArgSpec, defineService, type Msg, type ServiceSpec } from "../../runtime/host.ts";
import { exposedState } from "../../runtime/schema.ts";

function settable(exposes: any[], out: Record<string, ArgSpec> = {}): Record<string, ArgSpec> {
  for (const e of exposes || []) {
    if (e.features) {
      settable(e.features, out);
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
    else if (e.type === "composite") out[e.property] = { type: "object", doc: e.description };
  }
  return out;
}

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

function deviceSpec(d: any): ServiceSpec {
  const name = d.friendly_name,
    def = d.definition || {};
  const args = settable(def.exposes);
  const readable = gettable(def.exposes);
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
    commands: {
      ...(Object.keys(args).length
        ? {
            set: {
              doc: `Set ${name}: ${Object.keys(args).join(", ")}`,
              args,
              returns: { type: "object", props: { sent: { type: "object" } } },
              run(ctx: any, a: any) {
                ctx.mqtt.publish(`zigbee2mqtt/${name}/set`, a);
                return { sent: a };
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
              run(ctx: any, a: any) {
                const f = a.fields?.length ? a.fields : readable;
                const body = Object.fromEntries(f.map((k: string) => [k, ""]));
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
    const known = new Set<string>();
    ctx.on("mqtt:zigbee2mqtt/bridge/state", (m) =>
      ctx.setState({ bridge: m.payload?.state ?? m.payload }),
    );
    ctx.on("mqtt:zigbee2mqtt/bridge/devices", async (m) => {
      for (const d of m.payload || []) {
        if (d.type === "Coordinator" || !d.definition || known.has(d.friendly_name)) continue;
        known.add(d.friendly_name);
        await ctx.provide(deviceSpec(d));
      }
      ctx.setState({ devices: [...known].sort() });
    });
  },
});
