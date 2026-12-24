// The syntax tree the analyzer reads: TypeScript's parser, in a process that comes and goes.
import { execFileSync } from "node:child_process";
import { sleep } from "../runtime/live.ts";
import { assert, harness, test } from "../runtime/testing.ts";
import { closeParser, type Node, parse } from "./syntax.ts";

/** Every node inside, with its text. */
function all(text: string, body: Node[]): { type: string; text: string; node: Node }[] {
  const out: { type: string; text: string; node: Node }[] = [];
  const visit = (x: any) => {
    if (Array.isArray(x)) return x.forEach(visit);
    if (!x || typeof x !== "object") return;
    if (typeof x.type === "string")
      out.push({ type: x.type, text: text.slice(x.start, x.end), node: x });
    for (const k in x) visit(x[k]);
  };
  visit(body);
  return out;
}
/** The compilers this process runs. */
const compilers = () =>
  execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter(([, parent, , ...args]) => Number(parent) === process.pid && args.includes("--api"))
    .map(([pid]) => Number(pid));

test("syntax: every node is where it is in the text, also after emoji, accents and a BOM", async () => {
  const text = `\uFEFF// 🏠 ñ\nconst title = "ñandú 🏠"; go({ a: 1, async run(ctx: Ctx) { await ctx.emit("🏠"); } });`;
  const { body, errors } = await parse(text);
  assert.deepEqual(errors, []);
  const nodes = all(text, body);
  const texts = (type: string) => nodes.filter((n) => n.type === type).map((n) => n.text);
  assert.deepEqual(texts("VariableDeclarator"), [`title = "ñandú 🏠"`]);
  assert.deepEqual(texts("AwaitExpression"), [`await ctx.emit("🏠")`]);
  assert.deepEqual(texts("Property"), ["a: 1", `async run(ctx: Ctx) { await ctx.emit("🏠"); }`]);
  // a method's function starts at its parameters, an exported declaration after `export`
  assert.deepEqual(texts("FunctionExpression"), [`(ctx: Ctx) { await ctx.emit("🏠"); }`]);
  const [exported] = (await parse("export const a = 1;")).body;
  assert.deepEqual([exported!.start, exported!.declaration.start], [0, 7]);
});

test("syntax: a file that does not parse gives its errors, with where, and what could be read", async () => {
  const text = `export default defineService({ id: "x", state: { on: } });`;
  const { body, errors } = await parse(text);
  assert.equal(errors[0]!.message, "Expression expected.");
  assert.equal(text.slice(errors[0]!.start, errors[0]!.end), "}");
  assert.ok(all(text, body).some((n) => n.type === "Property" && n.text === `id: "x"`));
});

test("syntax: files parsed at the same time do not mix, on one compiler", async () => {
  const texts = Array.from({ length: 20 }, (_, i) => `const n${i} = ${i};`);
  const read = await Promise.all(texts.map(parse));
  assert.deepEqual(
    read.map(({ body }) => body[0]!.declarations[0].id.name),
    texts.map((_, i) => `n${i}`),
  );
  assert.equal(compilers().length, 1);
});

test("syntax: a compiler that dies is replaced, and one that closed starts again", async () => {
  await parse("1");
  const [pid] = compilers();
  process.kill(pid!, "SIGKILL");
  assert.equal((await parse("const a = 1;")).body.length, 1);
  assert.ok(!compilers().includes(pid!));
  await closeParser();
  for (let i = 0; compilers().length && i < 100; i++) await sleep(20);
  assert.deepEqual(compilers(), [], "nothing stays when it closes");
  assert.equal((await parse("const a = 1;")).body.length, 1);
});

test("syntax: it parses under a test's fake clock", async () => {
  await harness({ at: "2026-12-02T21:00:00+01:00" });
  assert.equal((await parse("const a = 1;")).body.length, 1);
});
