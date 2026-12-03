// The house: where it is. Services that need the location (sun, weather) take it from here,
// so it is set once, and changing it reaches all of them at once.
import { defineService } from "../../runtime/host.ts";

export default defineService({
  id: "home",
  kind: "config",
  title: "Home",
  doc: "Where the house is: the location sun, weather and others use.",
  state: { name: "Home", latitude: 40.4168, longitude: -3.7038, timezone: "Europe/Madrid" },
  types: {
    latitude: { type: "number", min: -90, max: 90, unit: "°" },
    longitude: { type: "number", min: -180, max: 180, unit: "°", doc: "east positive" },
    timezone: { type: "string", doc: "IANA time zone, e.g. Europe/Madrid" },
  },
  commands: {
    set: {
      doc: "Change the house's name or location",
      args: {
        name: { type: "string" },
        latitude: { type: "number", min: -90, max: 90 },
        longitude: { type: "number", min: -180, max: 180 },
        timezone: { type: "string" },
      },
      run(ctx, args) {
        if (args.timezone) new Intl.DateTimeFormat("en", { timeZone: args.timezone }); // throws on an unknown zone
        ctx.setState(args);
        return { ...ctx.state };
      },
    },
  },
});
