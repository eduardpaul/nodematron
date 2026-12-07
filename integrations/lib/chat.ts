// For a chat service (one that provides "chat", such as a Telegram bot): routes what people type
// and press to the services that declare it, so no service filters chat traffic by hand.
//
// A service declares its chat commands and buttons in its spec (`chat: { commands, buttons }`).
// They are in its $meta, and the runtime gives it two commands for them: `$chat` (a command was
// typed) and `$button` (a button of one of its messages was pressed: data "<service>:<payload>").
// The chat service:
//
//   const r = await routeCommand(ctx, { command: "lights", args: "on", chat, from, by });
//   if (r) send(chat, r.reply);                             // null: nobody declares /lights
//   const b = await routeButton(ctx, { data: "lights:on", callback_id, chat, from, by });
//   if (b) answer(callback_id, b.reply);
//   setMenu(chatCommands(ctx));                             // the commands, for the chat's menu
//
// Who asked travels with the call (by, via), so the service sees the person's order as theirs.
import type { ButtonPress, ChatInput, Ctx } from "../../runtime/host.ts";

export type ChatCommand = { command: string; doc: string; service: string; access?: string };

/** Button data for a service's message: "<service>:<data>". */
export const buttonData = (service: string, data: string) => `${service}:${data}`;

/** Every chat command the running services declare (the first service wins a name). */
export function chatCommands(ctx: Ctx): ChatCommand[] {
  const out = new Map<string, ChatCommand>();
  for (const m of ctx.services())
    for (const [command, c] of Object.entries<any>(m.chat?.commands || {}))
      if (!out.has(command))
        out.set(command, {
          command,
          doc: c.doc,
          service: m.id,
          ...(c.access ? { access: c.access } : {}),
        });
  return [...out.values()].sort((a, b) => a.command.localeCompare(b.command));
}

/** Runs a typed /command in the service that declares it: its reply, or null when none does. */
export async function routeCommand(
  ctx: Ctx,
  input: Omit<ChatInput, "via"> & { by?: string },
): Promise<{ service: string; reply: any } | null> {
  const c = chatCommands(ctx).find((x) => x.command === input.command);
  if (!c) return null;
  const { by, ...rest } = input;
  const reply = await ctx.call(
    c.service as any,
    "$chat" as any,
    { ...rest, args: rest.args ?? "", via: ctx.id } as any,
    { by, via: ctx.id },
  );
  return { service: c.service, reply };
}

/** A pressed button whose data is "<service>:<payload>": runs the service's $button with the
 * payload; its reply (the text to show), or null when the data names no service that takes
 * buttons. */
export async function routeButton(
  ctx: Ctx,
  press: Omit<ButtonPress, "via"> & { by?: string },
): Promise<{ service: string; reply: any } | null> {
  const i = press.data.indexOf(":");
  if (i <= 0) return null;
  const service = press.data.slice(0, i);
  const meta = ctx.services().find((m) => m.id === service);
  if (!meta?.chat?.buttons) return null;
  const { by, ...rest } = press;
  const reply = await ctx.call(
    service as any,
    "$button" as any,
    { ...rest, data: press.data.slice(i + 1), via: ctx.id } as any,
    { by, via: ctx.id },
  );
  return { service, reply };
}
