// Typechecks one service file (as it would be saved) against the runtime's API and the generated
// types of every service (the services directory's services.d.ts, or TYPES_OUT), with the repo's TypeScript.
//
// It asks TypeScript's own API (typescript/async) for one program: the file with everything it
// imports, ~0.2 s on the Pi. The compiler is a child process that exits after the check, so nothing
// stays in memory with the runtime (peak ~100 MB there). The text is a layer over the disk, at the
// real file's path: its imports resolve exactly as the real file's do, and nothing is written.
// (typescript/sync does the same without promises, but it does not run on Bun: it reads the child's
// pipe through Node's internals.)
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { API, Diagnostic as TsDiagnostic } from "typescript/async";
import { realTimers } from "../runtime/fake-clock.ts"; // the timeout runs on real time, also under a test's fake clock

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
export type CheckOptions = {
  timeoutMs?: number | undefined;
  /** The generated types (default: those next to the file). */
  types?: string | null | undefined;
  /** The program's options: the services directory's tsconfig.json (default: the starter's). */
  tsconfig?: string | undefined;
};

export const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** TS18003, "No inputs were found": the program is this one file, whatever the tsconfig includes. */
const NO_INPUTS = 18003;

/** TypeScript, or null where it is not installed (the slim image). */
async function compiler() {
  try {
    const [api, fs, { version }] = await Promise.all([
      import("typescript/async"),
      import("typescript/fs"),
      import("typescript"),
    ]);
    return { ...api, ...fs, version };
  } catch (e: any) {
    if (e?.code === "ERR_MODULE_NOT_FOUND") return null;
    throw e;
  }
}
type Compiler = NonNullable<Awaited<ReturnType<typeof compiler>>>;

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

/** Checks `text` as if it were saved at `file`. One check at a time (memory on the Pi). */
export function typecheck(
  file: string,
  text: string,
  opts: CheckOptions = {},
): Promise<CheckResult> {
  const run = queue.then(() => check(resolve(file), text, opts));
  queue = run.catch(() => {});
  return run;
}

async function check(file: string, text: string, opts: CheckOptions): Promise<CheckResult> {
  const t0 = performance.now();
  const ts = await compiler();
  if (!ts)
    return {
      ok: true,
      diagnostics: [],
      others: [],
      ms: 0,
      tool: "none",
      skipped: "no TypeScript compiler in node_modules",
    };
  const types = opts.types === undefined ? typesFile(dirname(file)) : opts.types;
  const api = new ts.API({ cwd: REPO });
  let found: readonly TsDiagnostic[];
  try {
    found = await within(
      opts.timeoutMs ?? 30000,
      diagnose(ts, api, file, text, types ? [resolve(types)] : [], opts.tsconfig),
      "typecheck",
    );
  } finally {
    endCompiler(api);
  }
  const mine: Diagnostic[] = [],
    others: Diagnostic[] = [];
  for (const d of found) {
    const at: Diagnostic = {
      line: d.startPosition ? d.startPosition.line + 1 : 0,
      col: d.startPosition ? d.startPosition.character + 1 : 0,
      severity: d.category === ts.DiagnosticCategory.Warning ? "warning" : "error",
      code: d.code,
      message: ts
        .flattenDiagnosticMessage(d, "\n")
        .split("\n")
        .map((l) => l.trim())
        .join("\n"),
    };
    if (!d.fileName) others.push(at);
    else if (resolve(d.fileName) === file) mine.push(at);
    else others.push({ ...at, file: relative(REPO, d.fileName) });
  }
  return {
    ok: !mine.some((d) => d.severity === "error"),
    diagnostics: mine,
    others: others.slice(0, 5),
    ms: Math.round(performance.now() - t0),
    tool: `tsc ${ts.version}`,
  };
}

/** What `tsc` would report, in its order: types are looked at only when everything parses. */
async function diagnose(
  ts: Compiler,
  api: API,
  file: string,
  text: string,
  types: string[],
  tsconfig: string | undefined,
): Promise<readonly TsDiagnostic[]> {
  // without a tsconfig.json of its own, the starter's: the repo's is as strict as the framework,
  // and takes a file for CommonJS when its package.json has no "type"
  const config = await api.parseConfigFile(
    tsconfig ? resolve(tsconfig) : join(REPO, "starter", "tsconfig.json"),
  );
  const snapshot = await api.createSnapshot({
    fileSystem: ts.createFileSystemLayer([[file, text]]),
    createPrograms: [
      {
        rootFiles: [file, ...types],
        compilerOptions: {
          ...config.options,
          // a style nobody asked for there: Bun runs `import { SomeType }` as it is
          ...(tsconfig ? {} : { verbatimModuleSyntax: false }),
          noEmit: true,
          incremental: false,
          skipLibCheck: true, // Node's and the libraries' own types: not this file's, and slow
          typeRoots: [join(REPO, "node_modules/@types")],
        },
      },
    ],
  });
  const [program] = snapshot.operation.createdPrograms;
  const configErrors = config.errors.filter((d) => d.code !== NO_INPUTS);
  const syntactic = await program.getSyntacticDiagnostics();
  if (syntactic.length) return [...configErrors, ...syntactic];
  const rest = await Promise.all([
    program.getProgramDiagnostics(),
    program.getGlobalDiagnostics(),
    program.getSemanticDiagnostics(),
  ]);
  return [...configErrors, ...rest.flat()];
}

/** Ends a compiler's process at once, also one that hangs or is in the middle of something.
 * API.close() is not enough: it first asks the compiler to forget its snapshots and waits for the
 * answer, and then only closes its stdin. Closing its client refuses what still waits. */
export function endCompiler(api: API): void {
  const { client } = api as unknown as {
    client: { process?: ChildProcess; close(): Promise<void> };
  };
  const child = client.process; // before close(), which forgets it
  client.close().catch(() => {});
  child?.kill("SIGKILL"); // it only reads: nothing is left half written
}

/** The work's result, or an error that says what took too long. */
export async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = realTimers.setTimeout(
      () => reject(new Error(`${what} took more than ${ms / 1000} s`)),
      ms,
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    realTimers.clearTimeout(timer);
  }
}
