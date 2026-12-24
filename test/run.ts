// Runs every *.test.ts: the framework's (runtime/, integrations/, studio/, test/unit/, starter/)
// and the automations' (services/: yours). In memory, with a fake clock, no broker.
// Fast enough to run on every save.
//   bun test/run.ts                      all
//   bun test/run.ts services/            only your automations' tests (a word matches paths)
//   bun test/run.ts sun                  files whose path contains "sun" (if none: test names containing it)
//   bun test/run.ts sun restart          in those files, the tests whose name contains "restart"
//   bun test/run.ts path/to/x.test.ts    that file, wherever it is (a scratch test in .run/)
//   bun test/run.ts --watch [filters]    again on every save in those directories or test/
//   node test/run.ts                     same on Node
//   TEST_DIRS=../house bun test/run.ts   only the tests of those directories (comma-separated)
// Env: TEST_TRACE=1 prints each test's name before it runs (which one hangs);
//      TEST_TIMELINE=n|all|0 how many messages a failing test shows (30).
// Exits 1 when a test fails or when nothing matches the filters.

import "../runtime/pin.ts"; // first: `nodematron` imports are this framework (runtime/pin.ts)
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync, watch } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTests } from "../runtime/testing.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
// Tests are hermetic: the runtime process's settings (set in the container's image, a shell, a
// systemd unit) must not reach them. A test that needs one gives it to the harness.
for (const k of [
  "BROKER",
  "ROOT",
  "RUNTIME_ID",
  "WATCH",
  "DRY_RUN",
  "HTTP_PORT",
  "HTTP_HOST",
  "STUDIO",
  "STUDIO_TOKEN",
  "TYPES_OUT",
  "SETTINGS_FILE",
  "SECRETS_DIR",
  "CREDENTIALS_DIRECTORY",
  "SERVICES",
  "SERVICES_SKIP",
])
  delete process.env[k];
// TEST_DIRS=a,b: only those directories (npm run check uses it for one services directory)
const dirs = process.env.TEST_DIRS
  ? process.env.TEST_DIRS.split(",").map((d) => relative(root, resolve(d.trim())))
  : ["runtime", "integrations", "studio", "test/unit", "starter", "services"];
const args = process.argv.slice(2);

if (args.includes("--watch")) {
  // a fresh process per run: the module cache would keep the old code
  const rest = args.filter((a) => a !== "--watch");
  let child: ChildProcess | null = null,
    due: any;
  const run = () => {
    child?.kill();
    const line = `── ${new Date().toLocaleTimeString()}  test/run.ts ${rest.join(" ")}`;
    console.log(process.stdout.isTTY ? `\n\x1b[2m${line}\x1b[0m` : `\n${line}`);
    child = spawn(
      process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), ...rest],
      { stdio: "inherit" },
    );
  };
  for (const d of [...dirs.filter((d) => !d.startsWith("test/")), "test"]) {
    if (!existsSync(join(root, d))) continue;
    watch(join(root, d), { recursive: true }, (_e, name) => {
      const n = String(name || "");
      if (
        !/\.(ts|js)$/.test(n) ||
        n.split("/").some((p) => p.startsWith(".") || p === "node_modules")
      )
        return;
      clearTimeout(due);
      due = setTimeout(run, 200);
    });
  }
  run();
} else {
  const files: string[] = [];
  const walk = (d: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      if (n === "node_modules" || n.startsWith(".")) continue;
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.test\.(ts|js)$/.test(n)) files.push(p);
    }
  };
  for (const d of dirs) walk(join(root, d));

  // a path to a test file runs that file; otherwise the first word picks files (or, if it names
  // none, tests), the second one tests in them
  const paths = args
    .filter((a) => /\.test\.(ts|js)$/.test(a) && existsSync(a))
    .map((a) => resolve(a));
  const words = args.filter((a) => !paths.includes(resolve(a)));
  let selected = paths.length ? paths : files,
    name: string | undefined;
  if (!paths.length && words[0]) {
    const inFiles = files.filter((f) => relative(root, f).includes(words[0]!));
    if (inFiles.length) {
      selected = inFiles;
      name = words[1];
    } else name = words[0];
  } else name = words[0];

  const t0 = performance.now();
  const r = await runTests(selected.sort(), name);
  const ran = r.passed + r.failed;
  console.log(
    `\n${r.passed} passed, ${r.failed} failed${r.skipped ? `, ${r.skipped} skipped` : ""} (${((performance.now() - t0) / 1000).toFixed(1)} s, ${(globalThis as any).Bun ? "bun" : "node"})`,
  );
  if (!ran)
    console.log(
      `no test matches ${args.map((a) => JSON.stringify(a)).join(" ") || "(no test files)"}: a word picks files by path (${dirs.join(", ")}), else tests by name`,
    );
  process.exit(r.failed || !ran ? 1 : 0);
}
