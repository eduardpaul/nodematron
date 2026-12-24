// Structured edits: the few changes the studio makes to code without the editor, made safe.
//
// Only literal-in-place edits, inside object literals the analyzer owns:
//   setField     the service's title / doc / kind, when written as a plain literal
//   setDefault   a state or store field's default, when written as a plain literal there
//                (a cast stays: `{} as Record<string, number>` keeps its type)
//   setCallArgs  the arguments object of a ctx.call written as a literal right in one handler
// Everything else is refused with the reason, and done in the editor: a default that comes from a
// constant or a spread (it may be shared), a call in a helper function (other handlers use it too),
// anything that is code rather than a literal. After the splice the file must parse, the edited
// value must read back as the value asked for, and nothing else in the model may change. The
// server then requires the file's base hash and a clean typecheck before it writes (server.ts).
//
// Settings are not code: the running value of a store field is the retained $store, which wins
// over the default in the code. settingRoute() sends a settings change to the service's `config`
// command (live, no reload) and says so when no command takes that field.
import { type Effect, type Range, reflect, type ServiceModel } from "./reflect.ts";

export type Splice = { start: number; end: number; text: string };
export type EditOp =
  | { op: "setField"; field: "title" | "doc" | "kind"; value: string }
  | { op: "setDefault"; where: "state" | "store"; field: string; value: any }
  | { op: "setCallArgs"; at: number; value: Record<string, any> };
export type EditResult = {
  src: string;
  model: ServiceModel;
  changedLines: number;
  notes: string[];
};
export class EditRefused extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "EditRefused";
  }
}

export function apply(src: string, splices: Splice[]): string {
  let out = src;
  for (const s of [...splices].sort((a, b) => b.start - a.start))
    out = out.slice(0, s.start) + s.text + out.slice(s.end);
  return out;
}

/** A value as code, in the file's quote style: { a: 1, "b-c": 'x' }. */
export function toCode(v: any, quote: "'" | '"' = '"'): string {
  if (v === undefined) throw new EditRefused("undefined is not a value the studio writes");
  if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint")
    throw new EditRefused(`a ${typeof v} is not a literal`);
  if (typeof v === "number" && !Number.isFinite(v))
    throw new EditRefused(`${v} is not a literal number`);
  if (Array.isArray(v)) return `[${v.map((x) => toCode(x, quote)).join(", ")}]`;
  if (v && typeof v === "object") {
    const e = Object.entries(v).map(
      ([k, x]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${toCode(x, quote)}`,
    );
    return e.length ? `{ ${e.join(", ")} }` : "{}";
  }
  if (typeof v === "string" && quote === "'")
    return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`;
  return JSON.stringify(v);
}
const quoteOf = (src: string): "'" | '"' =>
  (src.match(/'/g) || []).length > (src.match(/"/g) || []).length ? "'" : '"';

/** Lines that differ (common prefix and suffix removed). */
export function diffLines(a: string, b: string): number {
  const x = a.split("\n"),
    y = b.split("\n");
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  let j = 0;
  while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  return Math.max(x.length - i - j, y.length - i - j);
}

/** Every effect of the model (and its children) with the handlers that reach it. */
function effectsAt(m: ServiceModel, at: number): { effect: Effect; handlers: string[] }[] {
  const out = new Map<string, { effect: Effect; handlers: string[] }>();
  const visit = (mm: ServiceModel) => {
    for (const h of mm.handlers)
      for (const e of h.fn?.effects || []) {
        if (e.range[0] !== at) continue;
        const k = `${e.range[0]}:${e.range[1]}`;
        const x = out.get(k) || { effect: e, handlers: [] };
        if (!x.handlers.includes(h.label)) x.handlers.push(h.label);
        out.set(k, x);
      }
    mm.children.forEach(visit);
  };
  visit(m);
  return [...out.values()];
}

// What an edit is allowed to change: everything else in the model must stay as it was.
function signature(m: ServiceModel, skip: string): string {
  const decl = (k: string, r: Record<string, any>) =>
    Object.entries(r)
      .filter(([f]) => `${k}.${f}` !== skip)
      .map(([f, d]) => `${k}.${f}=${JSON.stringify(d.value)}`);
  const hs = m.handlers.map(
    (h) =>
      `${h.kind}:${h.label}:${(h.fn?.effects || []).map((e) => `${e.kind}>${e.target}${e.range[0] === Number(skip.slice(5)) && skip.startsWith("call@") ? "" : `(${e.args?.code ?? ""})`}`).join(",")}`,
  );
  return JSON.stringify([
    m.id,
    m.kind,
    skip === "title" ? "" : m.title,
    skip === "doc" ? "" : m.doc,
    ...decl("state", m.state),
    ...decl("store", m.store),
    Object.keys(m.commands),
    Object.keys(m.events),
    Object.keys(m.timers),
    hs,
    m.children.map((c) => signature(c, skip)),
  ]);
}

export async function edit(file: string, src: string, op: EditOp): Promise<EditResult> {
  const before = await reflect(file, src);
  if (before.errors.length)
    throw new EditRefused(
      `${file} does not parse (${before.errors[0]}): fix it in the editor first`,
    );
  const q = quoteOf(src);
  const notes: string[] = [];
  let range: Range, newText: string, skip: string, check: (m: ServiceModel) => boolean;
  if (op.op === "setField") {
    if (!["title", "doc", "kind"].includes(op.field))
      throw new EditRefused(`${op.field} cannot be edited here`);
    if (typeof op.value !== "string") throw new EditRefused(`${op.field} must be text`);
    const d = before.fields[op.field];
    if (!d)
      throw new EditRefused(
        `the service has no ${op.field} written in its spec: add it in the editor`,
      );
    if (!d.editable || !d.lit)
      throw new EditRefused(
        `${op.field} is ${d.why || "not a plain literal"}: change it in the editor`,
      );
    range = d.lit;
    newText = toCode(op.value, q);
    skip = op.field;
    check = (m) => m.fields[op.field]?.value === op.value;
  } else if (op.op === "setDefault") {
    if (op.where !== "state" && op.where !== "store")
      throw new EditRefused(`defaults are in state or store, not ${op.where}`);
    const d = before[op.where][op.field];
    if (!d)
      throw new EditRefused(
        `${op.where}.${op.field} is not declared: add it in the editor (the studio only changes literals in place)`,
      );
    if (!d.editable || !d.lit)
      throw new EditRefused(
        `${op.where}.${op.field} cannot be changed here: ${d.why || "it is not a plain literal"}`,
      );
    range = d.lit;
    newText = toCode(op.value, q);
    skip = `${op.where}.${op.field}`;
    check = (m) => JSON.stringify(m[op.where][op.field]?.value) === JSON.stringify(op.value);
    if (op.where === "store")
      notes.push(
        `store.${op.field}: this is the default for a fresh install. The running value is the retained $store; change it with the service's config command.`,
      );
  } else if (op.op === "setCallArgs") {
    const found = effectsAt(before, op.at).filter((x) => x.effect.kind === "call");
    if (!found.length) throw new EditRefused("there is no ctx.call there");
    const { effect, handlers } = found[0]!;
    if (effect.helper)
      throw new EditRefused(
        `this call is in the function ${effect.helper}(), which ${handlers.length > 1 ? `${handlers.length} handlers use (${handlers.join("; ")})` : "other code may use"}: change it in the editor`,
      );
    if (handlers.length > 1)
      throw new EditRefused(
        `this call is reached from ${handlers.length} handlers (${handlers.join("; ")}): change it in the editor`,
      );
    if (!effect.args)
      throw new EditRefused("this call has no arguments object to change: add it in the editor");
    if (
      !/^\{[\s\S]*\}$/.test(effect.args.code.trim()) ||
      effect.argsValue === undefined ||
      /\.\.\.|\(|`|\$\{/.test(effect.args.code)
    )
      throw new EditRefused(
        `its arguments are code (${effect.args.code.slice(0, 40)}), not a literal: change them in the editor`,
      );
    if (!op.value || typeof op.value !== "object" || Array.isArray(op.value))
      throw new EditRefused("the arguments must be an object");
    range = effect.args.range;
    newText = toCode(op.value, q);
    skip = `call@${op.at}`;
    check = (m) =>
      JSON.stringify(
        effectsAt(m, op.at).find((x) => x.effect.kind === "call")?.effect.argsValue,
      ) === JSON.stringify(op.value);
  } else throw new EditRefused(`unknown edit ${(op as any).op}`);

  const out = apply(src, [{ start: range[0], end: range[1], text: newText }]);
  const model = await reflect(file, out);
  if (model.errors.length)
    throw new EditRefused(`edit refused, the result does not parse: ${model.errors[0]}`);
  if (!check(model)) throw new EditRefused("edit refused: the value does not read back as written");
  if (signature(model, skip) !== signature(before, skip))
    throw new EditRefused("edit refused: it would change more than the value asked for");
  return { src: out, model, changedLines: diffLines(src, out), notes };
}

/** Where a settings change goes: the service's config command (live), or nowhere, with why. */
export function settingRoute(
  meta: any,
  values: Record<string, any>,
): { command: string; args: Record<string, any> } | { refused: string } {
  const keys = Object.keys(values);
  if (!keys.length) return { refused: "nothing to change" };
  // declared settings: the runtime's settings command (null puts back the default)
  const declared =
    meta?.settings && meta?.commands?.settings ? keys.filter((k) => k in meta.settings) : [];
  if (declared.length === keys.length) return { command: "settings", args: values };
  if (declared.length)
    return {
      refused: `${declared.join(", ")} ${declared.length > 1 ? "are settings" : "is a setting"}, the rest is not: change them apart`,
    };
  const cfg = meta?.commands?.config;
  if (!cfg)
    return {
      refused: `${meta?.id ?? "this service"} has no config command: its settings can only change in the code, and a retained $store keeps the running value until the service writes it`,
    };
  const missing = keys.filter((k) => !(k in (cfg.args || {})) && !("*" in (cfg.args || {})));
  if (missing.length)
    return {
      refused: `config does not take ${missing.join(", ")}: add it to the command, or change the code`,
    };
  return { command: "config", args: values };
}
