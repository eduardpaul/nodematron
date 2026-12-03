// Typechecks one service file (as it would be saved) against the runtime's API and the generated
// types of every service (the services directory's services.d.ts, or TYPES_OUT), with the repo's TypeScript.
//
// TypeScript 7 (native) checks one file with everything it imports in ~0.2 s on the Pi, in a
// child process that exits afterwards (peak ~100 MB there, nothing kept in the runtime). If it is
// missing, TypeScript 5's tsc is used (~2.7 s). The text is written next to the real file as a
// hidden file (.studio-check-…, ignored by the runtime's watcher and loader) so its relative
// imports resolve exactly as the real file's do.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { realTimers } from "../runtime/fake-clock.ts"; // the kill timer runs on real time, also under a test's fake clock

export type Diagnostic = {
  line: number;
  col: number;
  code: number;
  message: string;
  severity: "error" | "warning";
  file?: string;
};
export type CheckResult = {
  ok: boolean;
  diagnostics: Diagnostic[];
  others: Diagnostic[];
  ms: number;
  tool: string;
  skipped?: string;
};

export const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

function compiler(): { cmd: string; args: string[]; tool: string } | null {
  const native = join(
    REPO,
    "node_modules",
    "@typescript",
    `typescript-${process.platform}-${process.arch}`,
    "lib",
    process.platform === "win32" ? "tsc.exe" : "tsc",
  );
  if (existsSync(native)) return { cmd: native, args: [], tool: "tsc 7 (native)" };
  const ts7 = join(REPO, "node_modules/typescript/bin/tsc");
  try {
    if (
      JSON.parse(
        readFileSync(join(REPO, "node_modules/typescript/package.json"), "utf8"),
      ).version.startsWith("7")
    )
      return { cmd: process.execPath, args: [ts7], tool: "tsc 7" };
  } catch {}
  const ts5 = join(REPO, "node_modules/typescript5/bin/tsc");
  if (existsSync(ts5)) return { cmd: process.execPath, args: [ts5], tool: "tsc 5" };
  return null;
}

/** The generated types the editor uses: TYPES_OUT, else the services directory's services.d.ts. */
export function typesFile(dir?: string): string | null {
  const f = process.env.TYPES_OUT
    ? resolve(process.env.TYPES_OUT)
    : dir
      ? join(resolve(dir), "services.d.ts")
      : null;
  return f && existsSync(f) ? f : null;
}

let queue: Promise<unknown> = Promise.resolve();

/** Checks `text` as if it were saved at `file`. One check at a time (memory on the Pi).
 * opts.types: the generated types (default: those next to the file); opts.tsconfig: the program's
 * options (the services directory's tsconfig.json; default: the repo's). */
export function typecheck(
  file: string,
  text: string,
  opts: { timeoutMs?: number; types?: string | null; tsconfig?: string } = {},
): Promise<CheckResult> {
  const run = queue.then(() =>
    check(
      file,
      text,
      opts.timeoutMs ?? 30000,
      opts.types !== undefined ? opts.types : typesFile(dirname(file)),
      opts.tsconfig,
    ),
  );
  queue = run.catch(() => {});
  return run;
}

async function check(
  file: string,
  text: string,
  timeoutMs: number,
  types: string | null,
  tsconfig?: string,
): Promise<CheckResult> {
  const t0 = performance.now();
  const tsc = compiler();
  if (!tsc)
    return {
      ok: true,
      diagnostics: [],
      others: [],
      ms: 0,
      tool: "none",
      skipped: "no TypeScript compiler in node_modules",
    };
  const id = randomBytes(4).toString("hex");
  const tmp = join(dirname(file), `.studio-check-${id}-${basename(file)}`);
  const cfgDir = join(REPO, ".run", "studio-tsc");
  const cfg = join(cfgDir, `${id}.json`);
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(tmp, text);
  writeFileSync(
    cfg,
    JSON.stringify({
      extends: tsconfig ?? join(REPO, "tsconfig.json"),
      compilerOptions: {
        noEmit: true,
        incremental: false,
        typeRoots: [join(REPO, "node_modules/@types")],
      },
      files: [tmp, ...(types ? [types] : [])],
      include: [],
    }),
  );
  try {
    const out = await new Promise<{ code: number | null; stdout: string }>((res, rej) => {
      const p = spawn(tsc.cmd, [...tsc.args, "-p", cfg, "--pretty", "false"], {
        cwd: REPO,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      p.stdout.on("data", (d) => {
        stdout += d;
      });
      p.stderr.on("data", (d) => {
        stdout += d;
      });
      const kill = realTimers.setTimeout(() => {
        p.kill("SIGKILL");
        rej(new Error(`typecheck took more than ${timeoutMs / 1000} s`));
      }, timeoutMs);
      p.on("error", (e) => {
        realTimers.clearTimeout(kill);
        rej(e);
      });
      p.on("close", (code) => {
        realTimers.clearTimeout(kill);
        res({ code, stdout });
      });
    });
    const mine: Diagnostic[] = [],
      others: Diagnostic[] = [];
    const tmpBase = basename(tmp);
    let last: Diagnostic | null = null;
    for (const line of out.stdout.split("\n")) {
      const m = /^(.*)\((\d+),(\d+)\): (error|warning) TS(\d+): (.*)$/.exec(line);
      if (m) {
        const d: Diagnostic = {
          line: +m[2],
          col: +m[3],
          severity: m[4] as any,
          code: +m[5],
          message: m[6].replaceAll(tmpBase, basename(file)),
        };
        if (basename(m[1]) === tmpBase) mine.push(d);
        else {
          d.file = m[1];
          others.push(d);
        }
        last = d;
      } else if (last && /^\s+\S/.test(line))
        last.message += "\n" + line.trim().replaceAll(tmpBase, basename(file));
      else if (line.trim() && !last)
        others.push({ line: 0, col: 0, code: 0, severity: "error", message: line.trim() });
    }
    return {
      ok: !mine.some((d) => d.severity === "error"),
      diagnostics: mine,
      others: others.slice(0, 5),
      ms: Math.round(performance.now() - t0),
      tool: tsc.tool,
    };
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
    try {
      unlinkSync(cfg);
    } catch {}
  }
}
