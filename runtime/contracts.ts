// Contracts: what a service that `provides` one promises to the others. Written once here, checked
// when such a service starts (a missing command, argument or state field refuses the start, with
// the reason), and used by the test harness's stand-ins. A contract that is not listed here is a
// plain name (`provides: ["tv"]`): nothing is checked.
import type { Schema } from "./schema.ts";

export type Contract = {
  doc: string;
  /** Commands it has, with their arguments. A command is required unless `optional`; of its
   * arguments, the required ones must be taken (a "*" argument takes all); the rest document what
   * a caller may give and an implementation may ignore. */
  commands?: Record<string, { doc: string; args?: Schema; returns?: Schema; optional?: boolean }>;
  /** State fields it must declare (in state or types), unless its state is open. */
  state?: Schema;
  /** Events it emits (documented; not checked). */
  events?: Record<string, { doc: string; payload?: Schema }>;
};

const chatArg = {
  type: "any",
  doc: '"owner", "house" (the default) or a chat id',
} as const;

export const CONTRACTS: Record<string, Contract> = {
  notifier: {
    doc: "Tells people: a message to the owner or the house, which can be changed or taken back. ctx.notify uses every notifier.",
    commands: {
      send: {
        doc: "Sends a message; answers { message_id, chat }",
        args: {
          text: { type: "string", required: true },
          chat: chatArg,
          buttons: {
            type: "array",
            doc: 'rows of { text, data } (data: "<service>:<payload>") or { text, url }; a flat list is one row',
          },
          photo: { type: "string", doc: "a picture's URL" },
          silent: { type: "boolean", doc: "no sound" },
        },
        returns: { message_id: { type: "any" }, chat: { type: "any" } },
      },
      edit: {
        optional: true,
        doc: "Changes a sent message (buttons: [] removes them)",
        args: {
          chat: { ...chatArg, required: true },
          message_id: { type: "any", required: true },
          text: { type: "string" },
          buttons: { type: "array" },
        },
      },
      delete: {
        optional: true,
        doc: "Takes a sent message back",
        args: { chat: { ...chatArg, required: true }, message_id: { type: "any", required: true } },
      },
    },
    events: {
      callback: {
        doc: 'A button was pressed: data is "<service>:<payload>"',
        payload: {
          data: { type: "string" },
          chat: { type: "any" },
          from: { type: "any" },
          message_id: { type: "any" },
          callback_id: { type: "any" },
        },
      },
    },
  },
  chat: {
    doc: "A chat people type in: it routes /commands and button presses to the services that declare them (`chat` in their spec; integrations/lib/chat.ts).",
    commands: {
      answer: {
        optional: true,
        doc: "Answers a button press (a short text shown to who pressed it)",
        args: { callback_id: { type: "any", required: true }, text: { type: "string" } },
      },
    },
    events: {
      command: { doc: "A /command typed in the chat" },
      message: { doc: "A message typed in the chat" },
    },
  },
  device: {
    doc: "A thing in the house the runtime talks to. `available`: whether it can be reached now (null: not known yet).",
    state: { available: { type: "boolean", nullable: true } },
  },
  light: {
    doc: 'A light: state "ON" or "OFF"; set takes state, and level in percent where it dims.',
    state: { state: { type: "enum", values: ["ON", "OFF"] } },
    commands: {
      set: {
        doc: "Switches it, dims it",
        args: { state: { type: "enum", values: ["ON", "OFF"] } },
      },
    },
  },
};

/** What a service's $meta lacks of the contracts it provides (empty: nothing). */
export function contractProblems(meta: any, contracts = CONTRACTS): string[] {
  const out: string[] = [];
  for (const name of meta.provides || []) {
    const c = contracts[name];
    if (!c) continue;
    for (const [cmd, spec] of Object.entries(c.commands || {})) {
      const have = meta.commands?.[cmd];
      if (!have) {
        if (!spec.optional) out.push(`provides "${name}" but has no command ${cmd}`);
        continue;
      }
      const args = have.args || {};
      if (Object.hasOwn(args, "*")) continue;
      for (const [a, as] of Object.entries(spec.args || {}))
        if (as.required && !Object.hasOwn(args, a))
          out.push(`provides "${name}" but its command ${cmd} does not take ${a}`);
    }
    if (!meta.openState)
      for (const f of Object.keys(c.state || {}))
        if (!meta.state || !Object.hasOwn(meta.state, f))
          out.push(`provides "${name}" but its state has no ${f}`);
  }
  return out;
}
