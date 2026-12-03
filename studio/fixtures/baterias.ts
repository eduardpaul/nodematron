// Batteries: one message when a device's battery goes low, a ✅ once it is changed. Works for
// any device that reports "battery", including ones paired later.
import { defineService } from "../../runtime/host.ts";

const WARN = 25,
  OK_AGAIN = 35;

export default defineService({
  id: "baterias",
  kind: "automation",
  title: "Baterías",
  doc: `Tells the house when a battery is below ${WARN} %, and when it has been changed.`,
  state: { levels: {} as Record<string, number>, low: [] as string[] },
  types: {
    levels: { type: "object", of: { type: "number", unit: "%" }, doc: "battery per device" },
    low: { type: "array", of: { type: "string" }, doc: "devices whose battery is low" },
  },
  store: { alerted: {} as Record<string, number> },
  commands: {
    forget: {
      doc: "Forget the alerts already sent",
      run(ctx) {
        ctx.setStore({ alerted: {} });
        ctx.setState({ low: [] });
      },
    },
  },
  setup(ctx) {
    ctx.watch("device/+", async (st, id) => {
      if (typeof st.battery !== "number") return;
      const name = id.slice("device/".length),
        pct = Math.round(st.battery);
      const alerted = { ...ctx.store.alerted };
      if (pct < WARN && !alerted[name]) {
        alerted[name] = Date.now();
        await ctx.notify(`🔋 Pila baja: ${name} (${pct} %)`, {
          buttons: [{ text: "Ya la he cambiado", data: "/baterias forget" }],
        });
      } else if (pct >= OK_AGAIN && alerted[name]) {
        delete alerted[name];
        await ctx.notify(`✅ ${name}: batería cambiada (${pct} %)`);
      }
      ctx.setStore({ alerted });
      ctx.setState({
        levels: { ...ctx.state.levels, [name]: pct },
        low: Object.keys(alerted).sort(),
      });
    });
  },
});
