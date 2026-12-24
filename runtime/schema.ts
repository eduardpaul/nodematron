// Types in $meta, and TypeScript generated from them.
//
// One format describes command arguments, state, event payloads and command results (TypeSpec).
// The runtime puts it in every service's $meta, so anything on MQTT (another runtime, a UI,
// an LLM) knows the shapes; generateTypes() turns all of them into a `Services` interface that
// types ctx.call / ctx.state$ / ctx.event$ in the editor.

export type TypeSpec = {
  type: "string" | "number" | "boolean" | "enum" | "object" | "array" | "union" | "any";
  values?: readonly (string | number | boolean)[]; // enum
  min?: number;
  max?: number;
  unit?: string;
  doc?: string;
  // args: optional unless required: true. State, payloads, results: present unless required: false.
  required?: boolean;
  nullable?: boolean;
  props?: Record<string, TypeSpec>; // object with known fields
  of?: TypeSpec; // array items, or the values of an object used as a map
  /** union: the value matches one of these ({ type: "union", variants: [{ type: "string" }, { type: "number" }] }). */
  variants?: readonly TypeSpec[];
  /** string: a known format, checked and normalised: "time" (HH:MM, 9:05 becomes 09:05), "url"
   * (http or https; a trailing slash is dropped), "datetime" (ISO 8601). */
  format?: "time" | "url" | "datetime";
  /** string: a regular expression the whole value must match. */
  pattern?: string;
  /** A command's argument: its value when the caller leaves it out. */
  default?: any;
};
export type Schema = Record<string, TypeSpec>;

// ---- validation (command arguments, and anything else described by a Schema)
// Unknown fields are refused, also inherited names such as __proto__ or constructor: the
// arguments are later merged into state or store with Object.assign.
export function validate(schema: Schema = {}, args: any, path = ""): string | null {
  if (args === null || args === undefined) args = {};
  if (typeof args !== "object" || Array.isArray(args))
    return `${path ? path.slice(0, -1) : "arguments"} must be an object`;
  // "*": any other field is accepted, checked against that spec
  const rest = Object.hasOwn(schema, "*") ? schema["*"] : null;
  for (const k of Object.keys(args)) {
    if (Object.hasOwn(schema, k) && k !== "*") continue;
    if (!rest || k === "__proto__" || k === "constructor" || k === "prototype")
      return `unknown argument ${path}${k}`;
    const e = check(rest, args[k], path + k);
    if (e) return e;
  }
  for (const [k, spec] of Object.entries(schema)) {
    if (k === "*") continue;
    const v = args[k];
    if (v === undefined) {
      if (spec.required) return `missing ${path}${k}`;
      continue;
    }
    const e = check(spec, v, path + k);
    if (e) return e;
  }
  return null;
}

const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const DATETIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/;
function checkString(s: TypeSpec, v: string, name: string): string | null {
  if (s.format === "time" && !TIME.test(v)) return `${name} must be a time, HH:MM (got ${v})`;
  if (s.format === "datetime" && (!DATETIME.test(v) || Number.isNaN(Date.parse(v))))
    return `${name} must be a date and time (ISO 8601)`;
  if (s.format === "url" && v !== "") {
    let ok = false;
    try {
      ok = /^https?:$/.test(new URL(v).protocol);
    } catch {}
    if (!ok) return `${name} must be an http(s) URL (got ${v})`;
  }
  if (s.pattern !== undefined && !new RegExp(`^(?:${s.pattern})$`).test(v))
    return `${name} must match ${s.pattern}`;
  return null;
}

/** A value as its format writes it: "9:05" → "09:05", "http://x:1984/" → "http://x:1984". Values
 * that do not match their format are returned as they are (check() refuses them). */
export function normalise(s: TypeSpec | undefined, v: any): any {
  if (!s || v === null || v === undefined) return v;
  if (s.type === "string" && typeof v === "string") {
    if (s.format === "time") {
      const m = TIME.exec(v.trim());
      return m ? `${m[1]!.padStart(2, "0")}:${m[2]}` : v;
    }
    if (s.format === "url") return v.trim().replace(/\/+$/, "");
    return v;
  }
  if (s.type === "array" && s.of && Array.isArray(v)) return v.map((x) => normalise(s.of, x));
  if (s.type === "object" && v && typeof v === "object" && !Array.isArray(v)) {
    if (s.props)
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalise(s.props![k], x)]));
    if (s.of) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalise(s.of, x)]));
  }
  return v;
}

/** A command's arguments with the defaults of those left out, normalised (see normalise). */
export function withDefaults(schema: Schema = {}, args: any): any {
  const out: Record<string, any> = { ...(args || {}) };
  for (const [k, s] of Object.entries(schema)) {
    if (k === "*") continue;
    if (out[k] === undefined && s.default !== undefined) out[k] = structuredClone(s.default);
    if (out[k] !== undefined) out[k] = normalise(s, out[k]);
  }
  return out;
}

/** One value against its spec; null when it is fine, otherwise why not. */
export function check(s: TypeSpec, v: any, name: string): string | null {
  if (v === null) return s.nullable || s.type === "any" ? null : `${name} cannot be null`;
  switch (s.type) {
    case "any":
      return null;
    case "union": {
      const variants = s.variants || [];
      if (!variants.length || variants.some((x) => check(x, v, name) === null)) return null;
      return `${name} must be ${variants.map((x) => (x.type === "enum" ? `one of ${x.values?.join(", ")}` : `a ${x.type}`)).join(" or ")}`;
    }
    case "string":
      return typeof v === "string" ? checkString(s, v, name) : `${name} must be a string`;
    case "boolean":
      return typeof v === "boolean" ? null : `${name} must be a boolean`;
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) return `${name} must be a number`;
      if ((s.min !== undefined && v < s.min) || (s.max !== undefined && v > s.max))
        return `${name} out of range ${s.min ?? ""}..${s.max ?? ""}`;
      return null;
    case "enum":
      return !s.values || s.values.includes(v)
        ? null
        : `${name} must be one of ${s.values.join(", ")}`;
    case "array":
      if (!Array.isArray(v)) return `${name} must be an array`;
      if (s.of)
        for (let i = 0; i < v.length; i++) {
          const e = check(s.of, v[i], `${name}[${i}]`);
          if (e) return e;
        }
      return null;
    case "object":
      if (typeof v !== "object" || Array.isArray(v)) return `${name} must be an object`;
      if (s.props) {
        for (const k of Object.keys(v))
          if (!Object.hasOwn(s.props, k)) return `unknown field ${name}.${k}`;
        for (const [k, p] of Object.entries(s.props)) {
          if (v[k] === undefined) {
            if (p.required) return `missing ${name}.${k}`;
            continue;
          }
          const e = check(p, v[k], `${name}.${k}`);
          if (e) return e;
        }
      } else if (s.of)
        for (const k of Object.keys(v)) {
          const e = check(s.of, v[k], `${name}.${k}`);
          if (e) return e;
        }
      return null;
    default:
      return null;
  }
}

// ---- inference from example values (a service's state defaults)
export function inferSpec(v: any, depth = 0): TypeSpec {
  if (v === null || v === undefined) return { type: "any", nullable: true };
  if (typeof v === "string") return { type: "string" };
  if (typeof v === "number") return { type: "number" };
  if (typeof v === "boolean") return { type: "boolean" };
  if (Array.isArray(v))
    return v.length && depth < 3
      ? { type: "array", of: inferSpec(v[0], depth + 1) }
      : { type: "array" };
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (!keys.length || depth >= 3) return { type: "object" };
    return {
      type: "object",
      props: Object.fromEntries(keys.map((k) => [k, inferSpec(v[k], depth + 1)])),
    };
  }
  return { type: "any" };
}

// ---- Zigbee2MQTT exposes -> the state a device publishes (access bit 1)
export function exposedState(exposes: any[], out: Schema = {}): Schema {
  for (const e of exposes || []) {
    if (e.features && !e.property) {
      exposedState(e.features, out);
      continue;
    }
    if (!e.property || !(e.access & 1)) continue;
    const spec: TypeSpec = {
      ...exposeSpec(e),
      required: false,
      ...(e.description ? { doc: e.description } : {}),
    };
    const had = out[e.property];
    // one property, several exposes (a bulb's color: xy and hue/saturation): merge the fields
    if (had?.props && spec.props) spec.props = { ...had.props, ...spec.props };
    out[e.property] = spec;
  }
  return out;
}
function exposeSpec(e: any): TypeSpec {
  switch (e.type) {
    case "binary":
      return typeof e.value_on === "boolean"
        ? { type: "boolean" }
        : { type: "enum", values: [e.value_on, e.value_off] };
    case "numeric":
      return {
        type: "number",
        ...(e.value_min !== undefined ? { min: e.value_min } : {}),
        ...(e.value_max !== undefined ? { max: e.value_max } : {}),
        ...(e.unit ? { unit: e.unit } : {}),
      };
    case "enum":
      return { type: "enum", values: e.values };
    case "text":
      return { type: "string" };
    case "list":
      return { type: "array", ...(e.item_type ? { of: exposeSpec(e.item_type) } : {}) };
    case "composite": {
      const props: Schema = {};
      for (const f of e.features || [])
        if (f.property) props[f.property] = { ...exposeSpec(f), required: false };
      return { type: "object", props };
    }
    default:
      return { type: "any" };
  }
}

// ---- TypeScript
const ident = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
const docOf = (s: { doc?: string; unit?: string; min?: number; max?: number }, pad: string) => {
  const parts = [
    s.doc,
    s.unit ? `(${s.unit})` : "",
    s.min !== undefined || s.max !== undefined ? `${s.min ?? ""}..${s.max ?? ""}` : "",
  ].filter(Boolean);
  return parts.length ? `${pad}/** ${parts.join(" ").replace(/\*\//g, "* /")} */\n` : "";
};

export function tsType(s: TypeSpec | undefined, pad = ""): string {
  if (!s) return "any";
  let t: string;
  switch (s.type) {
    case "string":
      t = "string";
      break;
    case "number":
      t = "number";
      break;
    case "boolean":
      t = "boolean";
      break;
    case "enum":
      t = s.values?.length ? s.values.map((v) => JSON.stringify(v)).join(" | ") : "string";
      break;
    case "union":
      t = s.variants?.length ? s.variants.map((v) => tsType(v, pad)).join(" | ") : "any";
      break;
    case "array":
      t = s.of ? `Array<${tsType(s.of, pad)}>` : "any[]";
      break;
    case "object":
      t = s.props
        ? tsObject(s.props, "data", pad)
        : `Record<string, ${s.of ? tsType(s.of, pad) : "any"}>`;
      break;
    default:
      t = "any";
  }
  return s.nullable && t !== "any" ? `${t} | null` : t;
}

// mode "args": optional unless required; "data": present unless required: false.
export function tsObject(
  schema: Schema | undefined,
  mode: "args" | "data",
  pad = "",
  open = false,
): string {
  const entries = Object.entries(schema || {})
    .filter(([k]) => k !== "*")
    .sort(([a], [b]) => a.localeCompare(b));
  const rest = schema && Object.hasOwn(schema, "*") ? schema["*"] : null;
  if (!entries.length && !open && !rest) return "{}";
  const inner = pad + "  ";
  const lines = entries.map(([k, s]) => {
    const optional = mode === "args" ? !s.required : s.required === false;
    return `${docOf(s, inner)}${inner}${ident(k)}${optional ? "?" : ""}: ${tsType(s, inner)};`;
  });
  if (rest) lines.push(`${inner}[field: string]: ${tsType(rest, inner)};`);
  else if (open) lines.push(`${inner}[field: string]: unknown;`);
  return `{\n${lines.join("\n")}\n${pad}}`;
}

// Every service's $meta -> a declaration file that fills the runtime's `Services` interface.
export function generateTypes(metas: any[], hostModule: string): string {
  const out: string[] = [
    "// Generated by the runtime from every service's $meta. Do not edit: it is rewritten when",
    "// a service starts, changes or goes away (runtime with TYPES_OUT, or `ctl types`).",
    "export {};",
    `declare module ${JSON.stringify(hostModule)} {`,
    "  interface Services {",
  ];
  for (const m of [...metas].sort((a, b) => a.id.localeCompare(b.id))) {
    const p = "      ";
    const commands = Object.entries<any>(m.commands || {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([k, c]) =>
          `${docOf(c, p + "  ")}${p}  ${ident(k)}: { args: ${tsObject(c.args, "args", p + "  ")}; returns: ${tsType(c.returns, p + "  ")} };`,
      );
    const events = Object.entries<any>(m.events || {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([k, e]) =>
          `${docOf(e, p + "  ")}${p}  ${ident(k)}: ${e.payload ? tsObject(e.payload, "data", p + "  ") : "any"};`,
      );
    out.push(
      `${docOf({ doc: [m.title, m.doc].filter(Boolean).join(": ") }, "    ")}    ${JSON.stringify(m.id)}: {`,
      `${p}kind: ${JSON.stringify(m.kind)};`,
      `${p}provides: ${(m.provides || []).map((x: string) => JSON.stringify(x)).join(" | ") || "never"};`,
      `${p}state: ${Array.isArray(m.state) ? "any" : tsObject(m.state, "data", p, !!m.openState)};`,
      `${p}commands: {${commands.length ? `\n${commands.join("\n")}\n${p}` : ""}};`,
      `${p}events: {${events.length ? `\n${events.join("\n")}\n${p}` : ""}};`,
      "    };",
    );
  }
  out.push("  }", "}", "");
  return out.join("\n");
}
