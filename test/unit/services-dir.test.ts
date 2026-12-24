// A services directory that is not in the repo (yours, mounted at /app/services in the container):
// it loads and runs with its own npm packages, helpers and re-exported integrations; its tests run
// with test/run.ts. (What hot reload does with its files: test/unit/runtime.test.ts.)
// Two layouts: a folder anywhere that imports the framework by its package name ("nodematron",
// runtime/pin.ts), and the older one laid out like the image, the framework's runtime/ and
// integrations/ next to services/ (symlinks here), so `../runtime/host.ts` resolves.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Host } from "../../runtime/host.ts";
import { frameworkFile, pinImports } from "../../runtime/pin.ts";
import { assert, harness, test } from "../../runtime/testing.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));

function makeApp() {
  const app = mkdtempSync(join(tmpdir(), "automation-app-"));
  symlinkSync(join(REPO, "runtime"), join(app, "runtime"), "dir");
  symlinkSync(join(REPO, "integrations"), join(app, "integrations"), "dir");
  const dir = join(app, "services");
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      private: true,
      type: "module",
      dependencies: { greeting: "1.0.0" },
    }),
    // an npm package of the directory's own (as `bun add greeting` would leave it)
    "node_modules/greeting/package.json": JSON.stringify({
      name: "greeting",
      version: "1.0.0",
      type: "module",
      exports: "./index.js",
    }),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the file's source, with a template literal
    "node_modules/greeting/index.js": "export const greet = (name) => `hola, ${name}`;\n",
    "lib/words.ts": 'export const WHO = "mundo";\n',
    "lib/punct.ts":
      'import { WHO } from "./words.ts";\nexport const BANG = WHO === "mundo" ? "!" : "?";\n',
    "other.ts": [
      'import { defineService } from "../runtime/host.ts";',
      'import { BANG } from "./lib/punct.ts";',
      "export default defineService({",
      '  id: "other", state: { mark: "" },',
      "  setup(ctx) { ctx.setState({ mark: BANG }); },",
      "});",
    ].join("\n"),
    "plain.ts": [
      'import { defineService } from "../runtime/host.ts";',
      'export default defineService({ id: "plain", state: { n: 0 }, setup(ctx) { ctx.setState({ n: ctx.state.n + 1 }); } });',
    ].join("\n"),
    "tools/pair.ts": 'console.log("run by hand");\n',
    "hello.ts": [
      'import { defineService } from "../runtime/host.ts";',
      'import { greet } from "greeting";',
      'import { WHO } from "./lib/words.ts";',
      'export { Host } from "../runtime/host.ts";',
      "export default defineService({",
      '  id: "hello", state: { text: "" },',
      '  commands: { again: { doc: "Greets again", run(ctx) { ctx.setState({ text: greet(WHO) + "!" }); return ctx.state.text; } } },',
      "  setup(ctx) { ctx.setState({ text: greet(WHO) }); },",
      "});",
    ].join("\n"),
    "sun.ts": 'export { default } from "../integrations/sun.ts";\n',
    "hello.test.ts": [
      'import { test, harness, assert } from "../runtime/testing.ts";',
      'import hello from "./hello.ts";',
      'test("it greets with its own package", async () => {',
      "  const t = await harness({ services: [hello] });",
      '  assert.equal(t.state("hello").text, "hola, mundo");',
      '  assert.equal(await t.call("hello", "again"), "hola, mundo!");',
      "});",
    ].join("\n"),
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return { app, dir, done: () => rmSync(app, { recursive: true, force: true }) };
}

/** A folder of its own: no links, the framework by its package name, and a copy of another
 *  "nodematron" in its node_modules (as an editor's devDependency would leave it) that must never
 *  be the one that runs. */
function makePackageDir() {
  const dir = mkdtempSync(join(tmpdir(), "nodematron-dir-"));
  const decoy =
    'export function defineService() { throw new Error("the copy in node_modules ran"); }\n';
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "node_modules/nodematron/package.json": JSON.stringify({
      name: "nodematron",
      type: "module",
      exports: { ".": "./runtime/host.ts", "./*": "./*" },
    }),
    "node_modules/nodematron/runtime/host.ts": decoy,
    "node_modules/nodematron/runtime/testing.ts":
      'export const test = () => { throw new Error("the copy in node_modules ran"); };\n',
    "lib/words.ts": 'export const WHO = "mundo";\n',
    "hello.ts": [
      'import { defineService } from "nodematron";',
      'import { since } from "nodematron/integrations/lib/time.ts";',
      'import { WHO } from "./lib/words.ts";',
      'export { Host } from "nodematron";',
      "export default defineService({",
      '  id: "hello", state: { text: "", since: "" },',
      '  setup(ctx) { ctx.setState({ text: "hola, " + WHO, since: typeof since }); },',
      "});",
    ].join("\n"),
    "sun.ts": 'export { default } from "nodematron/integrations/sun.ts";\n',
    "hello.test.ts": [
      'import { test, harness, assert } from "nodematron/runtime/testing.ts";',
      'import hello from "./hello.ts";',
      'test("it greets", async () => {',
      "  const t = await harness({ services: [hello] });",
      '  assert.equal(t.state("hello").text, "hola, mundo");',
      "});",
    ].join("\n"),
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const underBun = !!(globalThis as any).Bun; // the pinning is Bun's (runtime/pin.ts); Node resolves the package

test("a folder of its own imports the framework as nodematron: no links, and a copy in its node_modules never runs", async () => {
  if (!underBun) return;
  const { dir, done } = makePackageDir();
  try {
    const t = await harness();
    const r = await t.host.loadDir(dir);
    assert.deepEqual(r.failed, []);
    assert.deepEqual(r.files, ["hello.ts", "sun.ts"]);
    assert.equal(t.state("hello").text, "hola, mundo");
    assert.equal(t.state("hello").since, "function", "a subpath: an integration's helper");
    assert.equal(typeof t.state("sun").dark, "boolean", "the integration it re-exports runs");
    // one framework: the folder's "nodematron" is the module that runs it
    const mod = await import(pathToFileURL(join(dir, "hello.ts")).href);
    assert.equal(mod.Host, Host);
  } finally {
    done();
  }
});

test("test/run.ts runs the tests of a folder that imports nodematron, with the framework that runs them", async () => {
  if (!underBun) return;
  const { dir, done } = makePackageDir();
  try {
    const p = spawn(process.execPath, [join(REPO, "test/run.ts"), join(dir, "hello.test.ts")], {
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TEST_TIMELINE: "0" },
    });
    let out = "";
    p.stdout!.on("data", (d) => {
      out += d;
    });
    p.stderr!.on("data", (d) => {
      out += d;
    });
    const code = await new Promise<number | null>((res) => p.on("close", res));
    assert.equal(code, 0, out);
    assert.match(out, /1 passed, 0 failed/);
  } finally {
    done();
  }
});

test("the package name maps to the framework's files only: other specifiers and a way out are left alone", () => {
  assert.equal(frameworkFile("nodematron"), join(REPO, "runtime/host.ts"));
  assert.equal(frameworkFile("nodematron/integrations/sun.ts"), join(REPO, "integrations/sun.ts"));
  assert.equal(frameworkFile("nodematron/../etc/passwd"), null);
  assert.equal(frameworkFile("nodematronic"), null);
  assert.equal(frameworkFile("greeting"), null);
  const host = join(REPO, "runtime/host.ts");
  assert.equal(
    pinImports(
      'import { defineService } from "nodematron";\nimport { greet } from "greeting";\nconst x = await import(\'nodematron/runtime/rx.ts\');',
    ),
    `import { defineService } from "${host}";\nimport { greet } from "greeting";\nconst x = await import('${join(REPO, "runtime/rx.ts")}');`,
  );
  // a string that only mentions the name is not an import
  assert.equal(pinImports('const s = "nodematron";'), 'const s = "nodematron";');
});

test("a services directory outside the repo runs: its own npm package, a helper, a re-exported integration", async () => {
  const { dir, done } = makeApp();
  try {
    const t = await harness();
    const r = await t.host.loadDir(dir);
    assert.deepEqual(r.failed, []);
    assert.deepEqual(r.files, ["hello.ts", "other.ts", "plain.ts", "sun.ts"]);
    assert.equal(t.state("hello").text, "hola, mundo");
    assert.equal(await t.call("hello", "again"), "hola, mundo!");
    assert.equal(typeof t.state("sun").dark, "boolean", "the integration it re-exports runs");
    // one framework: the directory's ../runtime/host.ts is the module the runtime runs
    const mod = await import(pathToFileURL(join(dir, "hello.ts")).href);
    assert.equal(mod.Host, Host);
  } finally {
    done();
  }
});

test("test/run.ts runs the tests of a directory outside the repo", async () => {
  const { dir, done } = makeApp();
  try {
    const p = spawn(process.execPath, [join(REPO, "test/run.ts"), join(dir, "hello.test.ts")], {
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TEST_TIMELINE: "0" },
    });
    let out = "";
    p.stdout!.on("data", (d) => {
      out += d;
    });
    p.stderr!.on("data", (d) => {
      out += d;
    });
    const code = await new Promise<number | null>((res) => p.on("close", res));
    assert.equal(code, 0, out);
    assert.match(out, /1 passed, 0 failed/);
  } finally {
    done();
  }
});

test("hot reload of a helper: the services that import it (also through another helper) reload with the new code, the others keep running", async () => {
  const { dir, done } = makeApp();
  try {
    const t = await harness();
    await t.host.loadDir(dir);
    assert.equal(t.state("other").mark, "!");
    const plain = t.instance("plain");
    writeFileSync(join(dir, "lib/words.ts"), 'export const WHO = "amigos";\n');
    const r = await t.host.reloadHelper(join(dir, "lib/words.ts"));
    await t.settle();
    assert.equal(r.ok, true);
    assert.deepEqual(r.services.map((s) => s.id).sort(), ["hello", "other"]);
    assert.equal(t.state("hello").text, "hola, amigos", "a direct user has the new code");
    assert.equal(t.state("other").mark, "?", "a user through another helper too");
    assert.equal(t.instance("plain"), plain, "a service that does not use it is not touched");
    assert.equal(t.retained("home/$runtime/test/reload").services.length, 2);
    // a helper nobody uses: nothing reloads
    const none = await t.host.reloadHelper(join(dir, "tools/pair.ts"));
    assert.deepEqual(none.services, []);
  } finally {
    done();
  }
});

test("WATCH=check: a file that does not type-check is not loaded, the running version stays, the errors are in the result", async () => {
  const { dir, done } = makeApp();
  try {
    const t = await harness();
    await t.host.loadDir(dir);
    const before = t.instance("plain");
    t.host.checkBeforeLoad = async () => [{ line: 2, col: 5, message: "Cannot find name 'nope'." }];
    const r = await t.host.reloadFile(join(dir, "plain.ts"));
    assert.equal(r.ok, false);
    assert.equal(r.error, "type errors");
    assert.match(r.diagnostics![0]!.message, /nope/);
    assert.equal(t.instance("plain"), before);
    assert.equal(t.retained("home/$runtime/test/reload").ok, false);
    // the compiler itself fails: the same, with the reason, and the next save is checked again
    t.host.checkBeforeLoad = async () => {
      throw new Error("typecheck took more than 30 s");
    };
    const failed = await t.host.reloadFile(join(dir, "plain.ts"));
    assert.equal(failed.ok, false);
    assert.match(failed.error!, /could not be type-checked: typecheck took more than 30 s/);
    assert.equal(t.instance("plain"), before);
    t.host.checkBeforeLoad = async () => null;
    assert.equal((await t.host.reloadFile(join(dir, "plain.ts"))).ok, true);
  } finally {
    done();
  }
});
