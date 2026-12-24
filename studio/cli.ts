// studio from the terminal: what each service does, read from its code.
//   bun studio/cli.ts summary services             one block per service: handlers, effects, warnings
//   bun studio/cli.ts reflect services/x.ts        the model, as JSON
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { edges, type Handler, reflect, type ServiceModel, type Stream } from "./reflect.ts";
import { closeParser } from "./syntax.ts";

export const isServiceFile = (f: string) =>
  /\.(ts|js)$/.test(f) &&
  !f.startsWith(".") &&
  !f.startsWith("_") &&
  !/\.test\.(ts|js)$/.test(f) &&
  !f.endsWith(".d.ts");

export function loadAll(dir: string): Promise<ServiceModel[]> {
  const files = readdirSync(dir).filter(isServiceFile).sort();
  return Promise.all(files.map((f) => reflect(join(dir, f), readFileSync(join(dir, f), "utf8"))));
}
export function streamText(s: Stream): string {
  if (s.kind === "source") return s.trigger.label.replace(/^← /, "");
  if (s.kind === "ref") return s.name;
  if (s.kind === "combine") return `${s.fn}(${s.inputs.map(streamText).join(", ")})`;
  if (s.kind === "pipe") return `${streamText(s.base)} → ${s.ops.map((o) => o.op).join(" → ")}`;
  return "(code)";
}
export function handlerText(h: Handler): string {
  const when = h.when.length ? ` [only if ${h.when.map((c) => c.label).join(" && ")}]` : "";
  const fx = (h.fn?.effects || []).map(
    (e) =>
      `${e.label}${e.when.length ? ` (if ${e.when.map((c) => c.label).join(" && ")})` : ""}${e.via.length ? ` via ${e.via.join("→")}` : ""}`,
  );
  return `${h.label}${when}${h.stream ? `  = ${streamText(h.stream)}` : ""}\n      ${fx.join("\n      ") || "-"}`;
}

function summary(m: ServiceModel, pad = "") {
  console.log(
    `\n${pad}■ ${m.id} (${m.kind}) "${m.title}"${m.template ? " [provided]" : ""}${m.errors.length ? `  ERRORS: ${m.errors.join("; ")}` : ""}`,
  );
  console.log(
    `${pad}  state: ${Object.keys(m.state).join(", ") || "-"} | store: ${Object.keys(m.store).join(", ") || "-"} | events: ${Object.keys(m.events).join(", ") || "-"}`,
  );
  for (const h of m.handlers) console.log(`${pad}  ${handlerText(h).replace(/\n/g, `\n${pad}`)}`);
  for (const w of m.warnings) console.log(`${pad}  ⚠ ${w.message}`);
  for (const c of m.children) summary(c, pad + "    ");
}

if (import.meta.main ?? process.argv[1]?.endsWith("cli.ts")) {
  const [cmd, path] = process.argv.slice(2);
  if (cmd === "reflect" && path) {
    const m = await reflect(path, readFileSync(path, "utf8"));
    console.log(
      JSON.stringify(
        m,
        (k, v) =>
          k === "range" || (k === "code" && typeof v === "string" && v.length > 120)
            ? undefined
            : v,
        2,
      ),
    );
  } else if (cmd === "summary" && path) {
    const ms = statSync(path).isDirectory()
      ? await loadAll(path)
      : [await reflect(path, readFileSync(path, "utf8"))];
    for (const m of ms) summary(m);
    console.log("\nedges:");
    for (const e of edges(ms))
      console.log(
        `  ${e.from} --${e.how}--> ${e.to}${e.dynamic ? `  (dynamic: ${e.dynamic})` : ""}`,
      );
  } else console.log("usage: studio/cli.ts summary <dir|file> | reflect <file>");
  await closeParser();
}
