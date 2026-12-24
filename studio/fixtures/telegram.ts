// Telegram: a notifier (other services call ctx.notify) and a chat surface generated from
// every service's $meta. Nobody writes Telegram commands by hand:
//   /help                      every service and its commands
//   /<service>                 its state and commands (with a button per command without arguments)
//   /<service> <command> a=1   runs the command: arguments by name, or in the declared order
// A fixture: the transport is fake (the log and the "sent" event); "receive" stands for an incoming
// message, which the real transport would get from the Bot API.
import { type Ctx, defineService } from "../../runtime/host.ts";

function parseValue(v: string): any {
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null") return null;
  if (v !== "" && !Number.isNaN(Number(v))) return Number(v);
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function usage(id: string, name: string, c: any) {
  const args = Object.entries(c.args || {})
    .map(([k, a]: any) => (a.required ? `${k}` : `[${k}]`))
    .join(" ");
  return `/${id} ${name}${args ? " " + args : ""}: ${c.doc}`;
}

async function answer(ctx: Ctx, text: string): Promise<{ text: string; buttons?: any[] }> {
  const [head = "", ...rest] = text.trim().split(/\s+/);
  const services = ctx.services();
  if (head === "/help" || head === "/start") {
    const lines = services
      .filter((s: any) => Object.keys(s.commands).length)
      .sort((a: any, b: any) => a.id.localeCompare(b.id))
      .map((s: any) => `• /${s.id} (${s.title}): ${Object.keys(s.commands).join(", ")}`);
    return { text: `Servicios:\n${lines.join("\n")}` };
  }
  const id = head.replace(/^\//, "");
  const meta: any = services.find((s: any) => s.id === id);
  if (!meta) return { text: `No conozco «${id}». /help` };
  if (!rest.length) {
    const st = await ctx.get(id as any);
    const cmds = Object.entries(meta.commands).map(([k, c]) => usage(id, k, c));
    const buttons = Object.entries(meta.commands)
      .filter(([, c]: any) => !Object.values(c.args || {}).some((a: any) => a.required))
      .map(([k]) => ({ text: k, data: `/${id} ${k}` }));
    return {
      text: `${meta.title}\n${JSON.stringify(st)}\n\n${cmds.join("\n") || "(no commands)"}`,
      buttons,
    };
  }
  const [cmd = "", ...argv] = rest;
  const c = meta.commands[cmd];
  if (!c)
    return {
      text: `${id} no tiene «${cmd}». Órdenes: ${Object.keys(meta.commands).join(", ") || "ninguna"}`,
    };
  const names = Object.keys(c.args || {});
  const args: any = {};
  argv.forEach((a, i) => {
    const eq = a.indexOf("=");
    if (eq > 0) args[a.slice(0, eq)] = parseValue(a.slice(eq + 1));
    else if (names[i]) args[names[i]] = parseValue(a);
  });
  try {
    const v = await ctx.call(id as any, cmd, args); // ids typed in by people: dynamic
    return { text: `✅ ${id} ${cmd}${v === null ? "" : `: ${JSON.stringify(v)}`}` };
  } catch (e: any) {
    return { text: `❌ ${e.message}\n${usage(id, cmd, c)}` };
  }
}

function send(ctx: Ctx, text: string, buttons?: any[]) {
  ctx.log(
    `→ ${text.replace(/\n/g, "\n    ")}${buttons?.length ? `\n    [${buttons.map((b: any) => b.text).join("] [")}]` : ""}`,
  );
  ctx.setState({ sent: ctx.state.sent + 1, last: text });
  ctx.emit("sent", { text, buttons: buttons || [] });
  return { sent: true };
}

export default defineService({
  id: "telegram",
  kind: "integration",
  provides: ["notifier", "chat"],
  title: "Telegram",
  doc: "The house chat. Fixture: fake transport (log + 'sent' event).",
  state: { sent: 0, last: null },
  types: { last: { type: "string", nullable: true } },
  events: {
    sent: {
      doc: "A message went out",
      payload: { text: { type: "string" }, buttons: { type: "array", of: { type: "object" } } },
    },
  },
  commands: {
    send: {
      doc: "Send a message to the house chat",
      args: { text: { type: "string", required: true }, buttons: { type: "array" } },
      run: (ctx, { text, buttons }) => send(ctx, text, buttons),
    },
    receive: {
      doc: "(simulated) a message from someone in the chat",
      args: { text: { type: "string", required: true }, from: { type: "string" } },
      async run(ctx, { text, from }) {
        ctx.log(`← ${from || "?"}: ${text}`);
        const r = await answer(ctx, text);
        send(ctx, r.text, r.buttons);
        return r;
      },
    },
  },
});
