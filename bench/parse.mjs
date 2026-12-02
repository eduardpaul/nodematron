// Parsing every service file: TypeScript 5's parser vs oxc-parser. Memory and time.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
const which = process.argv[2];
const gc = globalThis.Bun ? () => Bun.gc(true) : globalThis.gc;
const settle = async () => { await new Promise((r) => setTimeout(r, 200)); gc?.(); gc?.(); return process.memoryUsage().rss; };
const files = ["integrations", "house"].flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(`${d}/${f}`, "utf8")]));
const before = await settle();
let parse;
if (which === "ts5") { const ts = createRequire(import.meta.url)("typescript5"); parse = (f, src) => ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS); }
if (which === "oxc") { const { parseSync } = await import("oxc-parser"); parse = (f, src) => parseSync(f, src, { lang: "ts" }); }
const loaded = await settle();
let t = performance.now(); const asts = files.map(([f, s]) => parse(f, s)); const first = performance.now() - t;
t = performance.now(); for (let i = 0; i < 20; i++) files.map(([f, s]) => parse(f, s)); const again = (performance.now() - t) / 20;
const after = await settle();
const mb = (x) => (x / 1048576).toFixed(1);
console.log(`${which.padEnd(4)} ${globalThis.Bun ? "bun " : "node"} load ${mb(loaded - before)} MB, +parse ${mb(after - loaded)} MB | ${files.length} files: first ${first.toFixed(1)} ms, then ${again.toFixed(2)} ms`, asts.length);
process.exit(0);
