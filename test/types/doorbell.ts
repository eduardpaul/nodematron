// A stand-in for test/types-check.ts and the studio's fixtures: a doorbell with press and motion events.
import { defineService } from "../../runtime/host.ts";
export default defineService({
  id: "doorbell",
  kind: "device",
  title: "Doorbell",
  state: { motion: false },
  events: {
    press: "somebody rang",
    motion: {
      doc: "motion seen or ended",
      payload: { value: { type: "boolean", required: true } },
    },
  },
});
