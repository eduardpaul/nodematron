// A stand-in for test/types-check.ts: a light service with a command that takes no arguments.
import { defineService } from "../../runtime/host.ts";
export default defineService({
  id: "light",
  title: "Light",
  state: { on: false },
  commands: {
    auto: {
      doc: "back to automatic",
      run(ctx) {
        ctx.setState({ on: false });
      },
    },
  },
});
