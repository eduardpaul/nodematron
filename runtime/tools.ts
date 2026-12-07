// LLM tools from the services' descriptions ($meta): one generator for every surface (`ctl tools`,
// an assistant service). A command becomes `<service>__<command>` with its doc, its hint for models
// and a JSON schema of its arguments. Left out: commands for services only (kind "internal"),
// configuration (kind "config", and the runtime's `settings`), and owner-only commands unless
// asked for. Who asks (by, via, chat…) is not the model's to say: such arguments are hidden and
// travel with the call (ctx.call's `by` and `via`).
import type { TypeSpec } from "./schema.ts";

export type Tool = { name: string; description: string; input_schema: any };
export type ToolsOptions = {
  /** Only these services (in this order); default: every one but runtimes. */
  services?: string[];
  /** Commands that are not tools, as `service.command`. */
  skip?: string[];
  /** Owner-only commands too (default false). */
  owner?: boolean;
  /** Arguments the caller fills in, never the model. */
  hide?: string[];
};

export const CONTEXT_ARGS = ["chat", "by", "voice", "via"];

function jsonSchema(s: TypeSpec | undefined): any {
  if (!s || typeof s !== "object") return {};
  const t: any =
    s.type === "enum"
      ? { type: "string", enum: s.values }
      : s.type === "number"
        ? {
            type: "number",
            ...(s.min != null ? { minimum: s.min } : {}),
            ...(s.max != null ? { maximum: s.max } : {}),
          }
        : s.type === "array"
          ? { type: "array", ...(s.of ? { items: jsonSchema(s.of) } : {}) }
          : s.type === "object"
            ? s.props
              ? objectSchema(s.props)
              : { type: "object" }
            : s.type === "union"
              ? { anyOf: (s.variants || []).map(jsonSchema) }
              : s.type === "string"
                ? {
                    type: "string",
                    ...(s.pattern ? { pattern: `^(?:${s.pattern})$` } : {}),
                    ...(s.format === "time" ? { pattern: "^\\d{1,2}:\\d{2}$" } : {}),
                    ...(s.format === "url" ? { format: "uri" } : {}),
                    ...(s.format === "datetime" ? { format: "date-time" } : {}),
                  }
                : s.type === "boolean"
                  ? { type: "boolean" }
                  : {};
  if (s.nullable && t.type) t.type = [t.type, "null"];
  if (s.doc) t.description = s.doc;
  if (s.default !== undefined) t.default = s.default;
  return t;
}

function objectSchema(props: Record<string, TypeSpec>, hide: string[] = []) {
  const properties: any = {},
    required: string[] = [];
  for (const [k, s] of Object.entries(props || {})) {
    if (k === "*" || hide.includes(k)) continue;
    properties[k] = jsonSchema(s);
    if (s.required) required.push(k);
  }
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    ...("*" in (props || {}) ? {} : { additionalProperties: false }),
  };
}

/** A command's arguments as a tool's input schema (without the arguments the caller fills in). */
export const toolSchema = (args: any, hide: string[] = CONTEXT_ARGS) => objectSchema(args, hide);
export const toolName = (service: string, command: string) =>
  `${service.replace(/[^a-zA-Z0-9_-]/g, "_")}__${command}`.slice(0, 64);

/** Whether a command is offered to a model. */
export function isTool(service: string, command: string, c: any, o: ToolsOptions = {}) {
  if (command.startsWith("$") || command === "settings") return false;
  if (c.kind === "internal" || c.kind === "config") return false;
  if (c.access === "owner" && !o.owner) return false;
  return !o.skip?.includes(`${service}.${command}`);
}

/** The tools of these services' commands. */
export function toolsFromMeta(metas: any[], o: ToolsOptions = {}): Tool[] {
  const byId = new Map(metas.filter((m) => m?.id).map((m) => [m.id, m]));
  const ids = o.services ?? [...byId.keys()].filter((id) => byId.get(id)?.kind !== "runtime");
  const tools: Tool[] = [];
  for (const id of ids) {
    const meta = byId.get(id);
    if (!meta) continue;
    for (const [command, c] of Object.entries<any>(meta.commands || {})) {
      if (!isTool(id, command, c, o)) continue;
      const notes = [
        c.hint,
        c.confirm ? `Ask the person to confirm first: ${c.confirm}` : null,
        c.kind === "query" ? "Reads only." : null,
      ].filter(Boolean);
      tools.push({
        name: toolName(id, command),
        description: `${meta.title || id}: ${c.doc || command}${notes.length ? ` (${notes.join(" ")})` : ""}`,
        input_schema: toolSchema(c.args, o.hide ?? CONTEXT_ARGS),
      });
    }
  }
  return tools;
}
