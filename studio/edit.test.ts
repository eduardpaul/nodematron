// The few edits the studio makes to code by itself: only literals in place, refused with the
// reason everywhere else; settings go to the running service's config command instead.
import { readFileSync } from "node:fs";
import { assert, test } from "../runtime/testing.ts";
import { EditRefused, edit, settingRoute, toCode } from "./edit.ts";
import { ruleToCode, templateCode } from "./generate.ts";
import { reflect } from "./reflect.ts";

const FIX = new URL("./fixtures/", import.meta.url);
const src = (name: string) => readFileSync(new URL(name, FIX), "utf8");
const refused = async (fn: () => Promise<unknown>, re: RegExp) => {
  try {
    await fn();
  } catch (e: any) {
    assert.ok(e instanceof EditRefused, e.message);
    assert.match(e.message, re);
    return;
  }
  assert.fail(`not refused (${re})`);
};

test("a default changes in place: one line, comments and the type cast kept", async () => {
  const s = src("patterns.ts");
  let r = await edit("patterns.ts", s, {
    op: "setDefault",
    where: "store",
    field: "seconds",
    value: 300,
  });
  assert.equal(r.changedLines, 1);
  assert.equal(r.model.store.seconds!.value, 300);
  assert.ok(r.src.includes("store: { seconds: 300, items: {} as Record<string, number> }"));
  assert.match(r.notes[0]!, /config command/, "a store default only counts for a fresh install");
  r = await edit("patterns.ts", s, {
    op: "setDefault",
    where: "store",
    field: "items",
    value: { a: 1 },
  });
  assert.ok(r.src.includes("items: { a: 1 } as Record<string, number>"));
  r = await edit("patterns.ts", s, { op: "setField", field: "title", value: 'Patrones "nuevos"' });
  assert.equal(r.model.title, 'Patrones "nuevos"');
  assert.equal(r.src.split("\n").length, s.split("\n").length);
});

test("the arguments of a call written right in one handler can change; in a shared helper they cannot", async () => {
  const s = src("patterns.ts");
  const m = await reflect("patterns.ts", s);
  const lamp = m.handlers
    .find((h) => h.name === "lamp")!
    .fn!.effects.find((e) => e.kind === "call")!;
  const r = await edit("patterns.ts", s, {
    op: "setCallArgs",
    at: lamp.range[0],
    value: { state: "ON", brightness: 60 },
  });
  assert.equal(r.changedLines, 1);
  assert.ok(r.src.includes(`await ctx.call(LAMP, "set", { state: "ON", brightness: 60 });`));
  const inHelper = m.handlers
    .find((h) => h.label.includes("button"))!
    .fn!.effects.find((e) => e.kind === "call")!;
  await refused(
    () =>
      edit("patterns.ts", s, { op: "setCallArgs", at: inHelper.range[0], value: { state: "OFF" } }),
    /lampFor/,
  );
  await refused(
    () => edit("patterns.ts", s, { op: "setCallArgs", at: 3, value: {} }),
    /no ctx.call there/,
  );
});

test("what is not a literal in place is refused with the reason", async () => {
  const odd = src("odd.ts");
  await refused(
    () => edit("odd.ts", odd, { op: "setDefault", where: "store", field: "a", value: 5 }),
    /cannot be changed here/,
  );
  await refused(
    () => edit("odd.ts", odd, { op: "setDefault", where: "state", field: "nope", value: 5 }),
    /not declared/,
  );
  await refused(() => edit("odd.ts", odd, { op: "setField", field: "doc", value: "x" }), /no doc/);
  await refused(
    () =>
      edit("odd.ts", "export default defineService({ id: ", {
        op: "setField",
        field: "title",
        value: "x",
      }),
    /does not parse/,
  );
  await refused(
    () =>
      edit("patterns.ts", src("patterns.ts"), {
        op: "setDefault",
        where: "state",
        field: "hits",
        value: () => 1,
      }),
    /not a literal/,
  );
  assert.equal(toCode({ "a-b": [1, "x'"], c: null }, "'"), `{ "a-b": [1, 'x\\''], c: null }`);
});

test("a setting goes to the config command, live; without one, the studio says why", async () => {
  const meta = { id: "patterns", commands: { config: { args: { seconds: { type: "number" } } } } };
  assert.deepEqual(settingRoute(meta, { seconds: 30 }), {
    command: "config",
    args: { seconds: 30 },
  });
  assert.match((settingRoute(meta, { items: {} }) as any).refused, /does not take items/);
  assert.match(
    (settingRoute({ id: "x", commands: {} }, { a: 1 }) as any).refused,
    /no config command/,
  );
  const tv = {
    id: "tele",
    settings: { host: { type: "string", doc: "" } },
    commands: {
      settings: { args: { host: { type: "string", nullable: true } } },
      config: { args: { x: { type: "number" } } },
    },
  };
  assert.deepEqual(settingRoute(tv, { host: "tv.local" }), {
    command: "settings",
    args: { host: "tv.local" },
  });
  assert.deepEqual(settingRoute(tv, { host: null }), { command: "settings", args: { host: null } });
  assert.match((settingRoute(tv, { host: "a", x: 1 }) as any).refused, /change them apart/);
});

test("a rule becomes an ordinary service that reads back as the rule", async () => {
  const code = ruleToCode({
    id: "jardin",
    title: "Jardín",
    when: { event: "doorbell/press" },
    only: [{ service: "sun", field: "dark", is: true }],
    then: [{ call: "device/garden-light", command: "set", args: { state: "ON" } }],
    after: {
      seconds: 60,
      then: [{ call: "device/garden-light", command: "set", args: { state: "OFF" } }],
    },
  });
  const m = await reflect("jardin.ts", code);
  assert.deepEqual(m.errors, []);
  const h = m.handlers.find((x) => x.label.includes("doorbell"))!;
  const on = h.fn!.effects.find((e) => e.kind === "call")!;
  assert.equal(on.target, "device/garden-light.set");
  assert.match(on.when.map((c) => c.label).join(" && "), /sun\.dark === true/);
  assert.ok(h.fn!.effects.some((e) => e.kind === "timer"));
  assert.ok(m.commands.config, "its settings are a command");
  const t = await reflect("nuevo.ts", templateCode("nuevo", "Nuevo"));
  assert.deepEqual([t.errors, t.id, t.title], [[], "nuevo", "Nuevo"]);
});
