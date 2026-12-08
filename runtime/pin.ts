// The framework's package name. A services directory imports the framework as a package, wherever
// the directory is: `import { defineService } from "nodematron"`, `"nodematron/runtime/testing.ts"`,
// `export { default } from "nodematron/integrations/sun.ts"` (package.json's exports: "nodematron"
// is runtime/host.ts, "nodematron/<path>" is that file of the framework).
//
// The runtime, the tests and the tools always load the framework that runs them, never another copy
// a services directory may have in its node_modules (installed only so that an editor has the
// types). Under Bun, importing this module rewrites those imports, as each file of a services
// directory loads, into this framework's own files: lines and file names stay as written. Elsewhere
// (Node, TypeScript) the name resolves as a package: node_modules/nodematron (in the image, a link
// to /app; in a checkout, `npm run setup` makes one).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** This framework's root directory (the folder with runtime/ and integrations/). */
export const FRAMEWORK = fileURLToPath(new URL("..", import.meta.url));

const NAME = "nodematron";
// an import or export specifier: `from "nodematron…"`, `import("nodematron…")`, `import "nodematron…"`
const SPEC = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])nodematron(\/[^"']*)?\2/g;

/** The framework file a specifier names ("nodematron", "nodematron/integrations/sun.ts"), or null
 *  when it names something else. */
export function frameworkFile(spec: string): string | null {
  if (spec === NAME) return join(FRAMEWORK, "runtime", "host.ts");
  if (!spec.startsWith(`${NAME}/`)) return null;
  const rest = spec.slice(NAME.length + 1);
  // a path inside the framework only: no way out of it
  if (!rest || rest.split("/").some((p) => p === ".." || p === "")) return null;
  return join(FRAMEWORK, rest);
}

/** `text` with its imports of the framework by package name turned into this framework's files. */
export function pinImports(text: string): string {
  return text.replace(SPEC, (all, pre, q, sub) => {
    const file = frameworkFile(sub ? NAME + sub : NAME);
    return file ? `${pre}${q}${file.split("\\").join("/")}${q}` : all;
  });
}

const LOADERS: Record<string, "ts" | "tsx" | "js" | "jsx"> = {
  ts: "ts",
  mts: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "js",
  jsx: "jsx",
};
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

let pinned = false;
/** Under Bun: every file loaded from outside node_modules and outside this framework gets its
 *  framework imports pinned (pinImports). Once per process; nothing under Node. */
export function pinFramework(): boolean {
  const bun = (globalThis as any).Bun;
  if (pinned || !bun?.plugin) return pinned;
  pinned = true;
  const filter = new RegExp(
    `^(?!.*[\\\\/]node_modules[\\\\/])(?!${literal(FRAMEWORK)}(?:runtime|integrations|studio|tools|test[\\\\/]unit|sim|bench)[\\\\/]).*\\.(?:m?[jt]s|[jt]sx)$`,
  );
  bun.plugin({
    name: "nodematron",
    setup(build: any) {
      build.onLoad({ filter }, (args: { path: string }) => {
        const ext = args.path.slice(args.path.lastIndexOf(".") + 1);
        return {
          contents: pinImports(readFileSync(args.path, "utf8")),
          loader: LOADERS[ext] ?? "ts",
        };
      });
    },
  });
  return true;
}

pinFramework();
