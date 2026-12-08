import { defineService } from "../../runtime/host.ts";
import { assert, harness, test } from "../../runtime/testing.ts";
import { buttonData, chatCommands, routeButton, routeCommand } from "./chat.ts";

const lamp = defineService({
  id: "lamp",
  state: { on: false, by: null as string | null },
  chat: {
    commands: {
      lamp: {
        doc: "The lamp: /lamp on, /lamp off",
        run(ctx, { args }) {
          ctx.setState({ on: args === "on" });
          return `lamp ${args}`;
        },
      },
    },
    buttons(ctx, { data }) {
      ctx.setState({ on: data === "on" });
      return data;
    },
  },
  commands: {
    who: { doc: "", run: () => null },
  },
});

// a chat service: what people type and press, routed with chat.ts
const bot = defineService({
  id: "bot",
  provides: ["chat"],
  commands: {
    typed: {
      doc: "",
      args: { line: { type: "string", required: true }, by: { type: "string" } },
      async run(ctx, { line, by }) {
        const [, command, args] = /^\/(\S+)\s*(.*)$/.exec(line)!;
        return (
          (await routeCommand(ctx, { command, args, chat: 1, from: 9, by }))?.reply ?? "unknown"
        );
      },
    },
    pressed: {
      doc: "",
      args: { data: { type: "string", required: true } },
      async run(ctx, { data }) {
        return (await routeButton(ctx, { data, callback_id: 7, by: "alice" }))?.reply ?? null;
      },
    },
    menu: { doc: "", run: (ctx) => chatCommands(ctx) },
  },
});

test("a chat service routes /commands and buttons to the services that declare them, on the person's behalf", async () => {
  const t = await harness();
  let meta: any = null;
  await t.start(
    lamp,
    defineService({
      id: "spy",
      chat: { commands: { spy: { doc: "who asks", run: (_c, _a) => "ok" } } },
      commands: { x: { doc: "", run: (_c, _a, m) => (meta = m) } },
    }),
    bot,
  );
  assert.equal(await t.call("bot", "typed", { line: "/lamp on" }), "lamp on");
  assert.equal(t.state("lamp").on, true);
  assert.equal(await t.call("bot", "typed", { line: "/nope" }), "unknown");
  assert.equal(await t.call("bot", "pressed", { data: buttonData("lamp", "off") }), "off");
  assert.equal(t.state("lamp").on, false);
  assert.equal(await t.call("bot", "pressed", { data: "spy:x" }), null, "spy takes no buttons");
  assert.deepEqual(
    (await t.call("bot", "menu")).map((c: any) => [c.command, c.service]),
    [
      ["lamp", "lamp"],
      ["spy", "spy"],
    ],
  );
  assert.equal(meta, null);
});
