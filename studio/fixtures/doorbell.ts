// The doorbell (HomeKit): a bridge from foreign topics (hap/doorbell/event/*, published by
// the HomeKit controller) to a service with state and events.
import { defineService } from "../../runtime/host.ts";

export default defineService({
  id: "doorbell",
  kind: "device",
  provides: ["device", "doorbell"],
  title: "Doorbell",
  doc: "The front-door doorbell, through HomeKit.",
  state: { lastPress: null, motion: false },
  types: { lastPress: { type: "string", nullable: true, doc: "ISO time of the last press" } },
  events: {
    press: "Somebody rang",
    motion: { doc: "Motion at the door started or ended", payload: { value: { type: "boolean" } } },
  },
  setup(ctx) {
    ctx.on("mqtt:hap/doorbell/event/press", () => {
      ctx.setState({ lastPress: new Date().toISOString() });
      ctx.emit("press");
    });
    ctx.on("mqtt:hap/doorbell/event/motiondetected", (m) => {
      const value = String(m.payload) === "true";
      ctx.setState({ motion: value });
      ctx.emit("motion", { value });
    });
  },
});
