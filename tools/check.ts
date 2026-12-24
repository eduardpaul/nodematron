// One command for a whole project: format and lint, types, tests. For the framework (no argument)
// or for a services directory, in a checkout and in the container alike.
//   npm run check                    the framework: lint, types (framework, starter), its tests
//   npm run check -- services        a services directory: lint, a review of its code, its types
//                                    (the Zigbee devices included), its tests
//   … --fix                          write the formatting and safe lint fixes instead of reporting
//   … --no-format                    leave out format and lint (a directory with its own style)
// Exit 0 when every step passed. The review only warns.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const fix = args.includes("--fix"),
  noFormat = args.includes("--no-format");
const dir = args.find((a) => !a.startsWith("--"));
const FRAMEWORK = [
  "runtime",
  "integrations",
  "studio",
  "tools",
  "test",
  "starter",
  "bench",
  "sim",
  "docker",
  "deploy",
  "package.json",
  "biome.jsonc",
  "tsconfig.json",
];
const bin = (name: string) => join(REPO, "node_modules", ".bin", name);
const bun = existsSync(join(REPO, ".tools", "bun"))
  ? join(REPO, ".tools", "bun")
  : process.execPath;

const results: [string, boolean, number][] = [];
function step(name: string, cmd: string, argv: string[], env: Record<string, string> = {}) {
  const t0 = performance.now();
  console.log(`\n── ${name}`);
  const r = spawnSync(cmd, argv, { cwd: REPO, stdio: "inherit", env: { ...process.env, ...env } });
  const ok = r.status === 0;
  results.push([name, ok, performance.now() - t0]);
  return ok;
}

/** What reviews of the house found, as warnings: casts on literal service ids that the generated
 * types know, and subscriptions to ctx's streams outside ctx.react (their handlers run outside
 * the service's turns). */
function review(d: string): string[] {
  const types = existsSync(join(d, "services.d.ts"))
    ? readFileSync(join(d, "services.d.ts"), "utf8")
    : "";
  const known = (id: string) => types.includes(`"${id}": {`);
  const out: string[] = [];
  const walk = (p: string) => {
    for (const n of readdirSync(p)) {
      if (n === "node_modules" || n.startsWith(".") || n === "tools") continue;
      const f = join(p, n);
      if (statSync(f).isDirectory()) walk(f);
      else if (/\.ts$/.test(n) && !n.endsWith(".d.ts")) {
        const lines = readFileSync(f, "utf8").split("\n");
        lines.forEach((line, i) => {
          for (const m of line.matchAll(
            /\b(?:ctx|t)\.(?:call|get|watch|latest|until|state\$|event\$|state|fake)\(\s*"([^"]+)"\s+as\s+any/g,
          ))
            if (known(m[1]!))
              out.push(
                `${relative(REPO, f)}:${i + 1}: "${m[1]}" as any: the generated types know this id, the cast hides them`,
              );
          if (
            !/\.test\.ts$/.test(n) &&
            /ctx\.(?:state\$|states\$|event\$|mqtt\$)\([^)]*\)[^;]*\.subscribe\(/.test(line)
          )
            out.push(
              `${relative(REPO, f)}:${i + 1}: a ctx stream subscribed by hand: ctx.react(stream$, fn) runs fn in the service's turns`,
            );
        });
      }
    }
  };
  walk(d);
  return out;
}

if (!dir) {
  if (!noFormat)
    step("format and lint", bin("biome"), ["check", ...(fix ? ["--write"] : []), ...FRAMEWORK]);
  step("types (framework)", bin("tsc"), ["-p", "."]);
  step("types (starter)", bin("tsc"), ["-p", "starter"]);
  step("tests", bun, ["test/run.ts"], {
    TEST_DIRS: "runtime,integrations,studio,test/unit,starter",
  });
} else {
  const d = resolve(dir);
  if (!existsSync(d)) {
    console.error(`no services directory ${dir}`);
    process.exit(2);
  }
  if (!noFormat) step("format and lint", bin("biome"), ["check", ...(fix ? ["--write"] : []), d]);
  const devices = [join(d, "bridge-devices.json"), join(d, "testdata", "bridge-devices.json")].find(
    existsSync,
  );
  step("generated types", bun, [
    "tools/gen-types.ts",
    d,
    join(d, "services.d.ts"),
    ...(devices ? [devices] : []),
  ]);
  const warnings = review(d);
  console.log(`\n── review: ${warnings.length ? `${warnings.length} warnings` : "nothing to say"}`);
  for (const w of warnings.slice(0, 40)) console.log(`  ${w}`);
  if (warnings.length > 40) console.log(`  (${warnings.length - 40} more)`);
  if (existsSync(join(d, "tsconfig.json"))) step("types", bin("tsc"), ["-p", d]);
  step("tests", bun, ["test/run.ts"], { TEST_DIRS: d });
}

console.log("\n── check");
for (const [name, ok, ms] of results)
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name} (${(ms / 1000).toFixed(1)} s)`);
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
