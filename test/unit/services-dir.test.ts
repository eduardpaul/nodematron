// A services directory that is not in the repo (yours, mounted at /app/services in the container):
// it loads and runs with its own npm packages, helpers and re-exported integrations; its tests run
// with test/run.ts. (What hot reload does with its files: test/unit/runtime.test.ts.)
// The directory is built in a temporary folder laid out like the image: the framework's runtime/
// and integrations/ next to services/ (symlinks here), so `../runtime/host.ts` resolves.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Host } from "../../runtime/host.ts";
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
    assert.match(r.diagnostics![0].message, /nope/);
    assert.equal(t.instance("plain"), before);
    assert.equal(t.retained("home/$runtime/test/reload").ok, false);
  } finally {
    done();
  }
});
