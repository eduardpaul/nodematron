// The studio's type check: TypeScript's API over the text in memory, with the files around it on disk.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sleep } from "../runtime/live.ts";
import { assert, test } from "../runtime/testing.ts";
import { REPO, typecheck } from "./typecheck.ts";

const noCompiler = !existsSync(join(REPO, "node_modules/typescript")); // the slim image

/** The compilers this process runs. */
const compilers = () =>
  execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter(([, parent, , ...args]) => Number(parent) === process.pid && args.includes("--api"))
    .map(([pid]) => Number(pid));

/** A services directory in .run/ with these files; gone afterwards. */
async function inDir(files: Record<string, string>, run: (dir: string) => Promise<void>) {
  mkdirSync(join(REPO, ".run"), { recursive: true });
  const dir = mkdtempSync(join(REPO, ".run", "typecheck-test-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("typecheck: the text is checked, not the file on disk, and nothing is written next to it", async () => {
  if (noCompiler) return;
  await inDir({ "a.ts": "export const a: number = 1;\n" }, async (dir) => {
    const file = join(dir, "a.ts");
    const bad = await typecheck(file, `// one\nexport const a: { b: number } = { b: "x" };\n`);
    assert.equal(bad.ok, false);
    assert.deepEqual(
      bad.diagnostics.map((d) => [d.line, d.col, d.code, d.severity]),
      [[2, 35, 2322, "error"]],
    );
    assert.equal((await typecheck(file, "export const a: number = 2;\n")).ok, true);
    assert.deepEqual(readdirSync(dir), ["a.ts"]);
  });
});

test("typecheck: a file that does not exist yet, with a syntax error: only what does not parse is said", async () => {
  if (noCompiler) return;
  await inDir({}, async (dir) => {
    const r = await typecheck(join(dir, "new.ts"), "const n: number = 'x';\nexport default {");
    assert.equal(r.ok, false);
    assert.deepEqual(
      r.diagnostics.map((d) => [d.line, d.code]),
      [[2, 1005]],
    );
    assert.deepEqual(readdirSync(dir), []);
  });
});

test("typecheck: an error in a file it imports is told apart and does not refuse this one", async () => {
  if (noCompiler) return;
  await inDir({ "helper.ts": "export const n: number = 'x';\n" }, async (dir) => {
    const text = `import { n } from "./helper.ts";\nexport const m: number = n;\n`;
    const r = await typecheck(join(dir, "a.ts"), text);
    assert.equal(r.ok, true);
    assert.deepEqual(r.diagnostics, []);
    assert.equal(r.others.length, 1);
    assert.match(r.others[0]!.file!, /helper\.ts$/);
  });
});

test("typecheck: a directory without a tsconfig.json is not held to the framework's own strictness", async () => {
  if (noCompiler) return;
  // no "type" in its package.json either: that alone does not make its files CommonJS
  await inDir({ "package.json": "{}" }, async (dir) => {
    const text = `import { defineService } from "nodematron";
import { ServiceSpec } from "nodematron";
const ROOMS = ["a", "b"];
const first = (xs) => xs[0];
const room: string = ROOMS[0];
const spec: ServiceSpec = { id: "x", state: { on: first(ROOMS) === room } };
export default defineService(spec);
`;
    const r = await typecheck(join(dir, "a.ts"), text);
    assert.deepEqual([r.diagnostics, r.others], [[], []]);
    const bad = await typecheck(join(dir, "a.ts"), "export const n: number = 'x';\n");
    assert.equal(bad.ok, false, "strict all the same");
  });
});

test("typecheck: a long message keeps its chain, one line each", async () => {
  if (noCompiler) return;
  await inDir({}, async (dir) => {
    const text = `export const f: (x: string) => void = (x: number) => {};\n`;
    const [d] = (await typecheck(join(dir, "a.ts"), text)).diagnostics;
    const lines = d!.message.split("\n");
    assert.ok(lines.length > 1, d!.message);
    assert.ok(
      lines.every((l) => l === l.trim()),
      d!.message,
    );
  });
});

test("typecheck: past its time it is given up, and the next check runs", async () => {
  if (noCompiler) return;
  await inDir({}, async (dir) => {
    const file = join(dir, "a.ts");
    await assert.rejects(typecheck(file, "export {};\n", { timeoutMs: 1 }), /took more than/);
    assert.equal((await typecheck(file, "export {};\n")).ok, true);
  });
});

test("typecheck: a compiler that hangs in the middle of a check is ended, and the next check runs", async () => {
  if (noCompiler) return;
  await inDir({}, async (dir) => {
    const file = join(dir, "a.ts");
    const text = `import { defineService } from "../../runtime/host.ts";\nexport { defineService };\n`;
    const before = compilers(); // the parser's
    // stopped at several moments: while it starts, reads the files, checks them
    for (const ms of [0, 40, 80]) {
      const checked = typecheck(file, text, { timeoutMs: 800 }).catch((e: Error) => e);
      let mine: number[] = [];
      for (let i = 0; !mine.length && i < 200; i++) {
        await sleep(5);
        mine = compilers().filter((pid) => !before.includes(pid));
      }
      await sleep(ms);
      for (const pid of mine) {
        try {
          process.kill(pid, "SIGSTOP");
        } catch {} // it had finished
      }
      const r = await Promise.race([checked, sleep(5000).then(() => "never answered")]);
      assert.notEqual(r, "never answered");
      for (let i = 0; compilers().some((pid) => mine.includes(pid)) && i < 100; i++)
        await sleep(20);
      assert.ok(!compilers().some((pid) => mine.includes(pid)), "its process is gone");
    }
    assert.equal((await typecheck(file, "export {};\n")).ok, true);
  });
});
