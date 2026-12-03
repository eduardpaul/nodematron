// Fixture for the studio's analyzer: code outside the patterns it understands. Each must give a
// warning in the editor, never vanish. (A service still: it starts and does nothing harmful.)
import { defineService } from "../../runtime/host.ts";

const DEFAULTS = { a: 1, b: 2 };
const seen: string[] = [];
let count = 0;

function forgotten(ctx: any) {
  ctx.emit("lost");
}

export default defineService({
  id: "odd",
  kind: "automation",
  title: "Odd",
  state: { n: 0 },
  store: DEFAULTS,
  events: { lost: "never reached" },
  commands: {
    poke: {
      doc: "Pokes",
      run(ctx: any) {
        ctx.frobnicate();
        count++;
        seen.push("x");
      },
    },
    later: {
      doc: "Later",
      run(ctx) {
        setTimeout(() => ctx.setState({ n: 1 }), 10);
      },
    },
  },
  setup(ctx) {
    const topic = String(Date.now() % 2);
    ctx.on(`mqtt:odd/${topic}`, () => ctx.setState({ n: 2 }));
    ctx.on("odd/event/x", onX);
  },
});

function onX() {
  /* not reachable with a ctx */
}
