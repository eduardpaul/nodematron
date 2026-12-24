// The house's facts, set once and read by every service: where it is (sun, weather), who lives in
// it and who the owner is, its quiet hours, the addresses its services share (a media server),
// and who is at home now.
//
// A service refers to a fact instead of declaring its own copy: a setting with `fromHome` follows
// it until someone sets the setting in the service itself.
//
//   settings: {
//     quietFrom: { type: "string", format: "time", fromHome: "quiet.from", default: "23:00", doc: "…" },
//     media: { type: "string", format: "url", fromHome: "urls.media", doc: "…" },
//   }
//
// Presence is told to it (`presence { who, home }`) by whatever knows (a phone, a door, a router)
// and is in its state (`present`), with `arrived` and `left` events.
import { defineService } from "../runtime/host.ts";

type Person = { name: string; chat?: string | number | null };

export default defineService({
  id: "home",
  kind: "config",
  title: "Home",
  doc: "The house's facts: where it is, who lives in it (and who the owner is), its quiet hours, shared addresses, and who is at home.",
  state: {
    name: "Home",
    latitude: 40.4168,
    longitude: -3.7038,
    timezone: "Europe/Madrid",
    owner: null as string | null,
    people: {} as Record<string, Person>,
    quiet: null as { from: string; to: string } | null,
    urls: {} as Record<string, string>,
    present: [] as string[],
  },
  types: {
    latitude: { type: "number", min: -90, max: 90, unit: "°" },
    longitude: { type: "number", min: -180, max: 180, unit: "°", doc: "east positive" },
    timezone: { type: "string", doc: "IANA time zone, e.g. Europe/Madrid" },
    owner: {
      type: "string",
      nullable: true,
      doc: "the person who runs the house (an id in people)",
    },
    people: {
      type: "object",
      of: {
        type: "object",
        props: {
          name: { type: "string" },
          chat: { type: "any", required: false, doc: "where they are told (a chat id)" },
        },
      },
      doc: "who lives here, by id",
    },
    quiet: {
      type: "object",
      nullable: true,
      props: { from: { type: "string" }, to: { type: "string" } },
      doc: "quiet hours (HH:MM to HH:MM, may cross midnight): nothing that makes a sound",
    },
    urls: {
      type: "object",
      of: { type: "string" },
      doc: "addresses the services share, by name (media, cameras…)",
    },
    present: { type: "array", of: { type: "string" }, doc: "who is at home now (ids)" },
  },
  events: {
    arrived: { doc: "Someone came home", payload: { who: { type: "string" } } },
    left: { doc: "Someone left", payload: { who: { type: "string" } } },
  },
  summary: (s) =>
    `${s.name}: ${s.present.length ? `${s.present.map((p) => s.people[p]?.name ?? p).join(", ")} at home` : "nobody at home"}`,
  commands: {
    set: {
      doc: "Change the house's name, location, owner, quiet hours or shared addresses",
      kind: "config",
      access: "owner",
      args: {
        name: { type: "string" },
        latitude: { type: "number", min: -90, max: 90 },
        longitude: { type: "number", min: -180, max: 180 },
        timezone: { type: "string" },
        owner: { type: "string", nullable: true },
        quiet: {
          type: "object",
          nullable: true,
          props: {
            from: { type: "string", format: "time", required: true },
            to: { type: "string", format: "time", required: true },
          },
        },
        urls: {
          type: "object",
          of: { type: "string", format: "url" },
          doc: "replaces them all",
        },
      },
      run(ctx, args) {
        if (args.timezone) new Intl.DateTimeFormat("en", { timeZone: args.timezone }); // throws on an unknown zone
        if (args.owner && !ctx.state.people[args.owner])
          throw new Error(`no person ${args.owner} (add them with person)`);
        const patch: any = { ...args };
        if (args.urls)
          patch.urls = Object.fromEntries(
            Object.entries(args.urls).map(([k, v]) => [k, String(v).replace(/\/+$/, "")]),
          );
        if (args.quiet) {
          const pad = (t: string) => t.padStart(5, "0");
          patch.quiet = { from: pad(args.quiet.from), to: pad(args.quiet.to) };
        }
        ctx.setState(patch);
        return { ...ctx.state };
      },
    },
    person: {
      doc: "Add or change a person (remove: true takes them out)",
      kind: "config",
      access: "owner",
      args: {
        id: { type: "string", pattern: "[a-z0-9_-]+", required: true },
        name: { type: "string" },
        chat: { type: "any" },
        remove: { type: "boolean" },
      },
      run(ctx, { id, name, chat, remove }) {
        const people = { ...ctx.state.people };
        if (remove) {
          delete people[id];
          ctx.setState({
            people,
            present: ctx.state.present.filter((p) => p !== id),
            ...(ctx.state.owner === id ? { owner: null } : {}),
          });
          return null;
        }
        const was = people[id];
        if (!was && !name) throw new Error("a new person needs a name");
        people[id] = {
          name: name ?? was!.name,
          ...((chat ?? was?.chat) !== undefined ? { chat: chat ?? was?.chat } : {}),
        };
        ctx.setState({ people });
        return people[id];
      },
    },
    presence: {
      doc: "Someone came home or left",
      kind: "action",
      args: {
        who: { type: "string", required: true },
        home: { type: "boolean", required: true },
      },
      run(ctx, { who, home }) {
        if (!ctx.state.people[who]) throw new Error(`no person ${who}`);
        const here = ctx.state.present.includes(who);
        if (home === here) return { present: ctx.state.present };
        const present = home
          ? [...ctx.state.present, who].sort()
          : ctx.state.present.filter((p) => p !== who);
        ctx.setState({ present });
        ctx.emit(home ? "arrived" : "left", { who });
        return { present };
      },
    },
  },
});
