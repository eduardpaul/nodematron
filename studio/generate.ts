// A rule, as somebody who does not write code describes it, -> an ordinary service file.
//   when    what starts it: an event, a state field becoming a value, an MQTT topic, a period
//   only    conditions on other services' state at that moment
//   then    actions: commands of other services, a message
//   after   optionally, actions N seconds later (a durable timer, so it survives restarts);
//           N becomes a setting with its own command ("config"), so it can be changed from
//           Telegram, the UI or an assistant without touching the code
// The output is the code a developer would write: there is no hidden rule format to keep in
// sync. It can be read back (reflect.ts) and edited by hand from then on.
import { toCode } from "./edit.ts";

/** A new, empty automation: the shape AGENTS.md describes, ready to fill in. */
export function templateCode(id: string, title: string, runtimeImport = "../runtime"): string {
  const q = JSON.stringify;
  return [
    `// ${title}. What it does, for people: when, what, for how long.`,
    `import { defineService } from "${runtimeImport}/host.ts";`,
    ``,
    `export default defineService({`,
    `  id: ${q(id)}, kind: "automation", title: ${q(title)},`,
    `  doc: "What it does, for people.",`,
    `  state: { on: false },`,
    `  store: { seconds: 300 },`,
    `  commands: {`,
    `    config: { doc: "Seconds it stays on", args: { seconds: { type: "number", min: 1, max: 86400, required: true } },`,
    `      run(ctx, { seconds }) { ctx.setStore({ seconds }); return { seconds }; } },`,
    `  },`,
    `  timers: {`,
    `    async off(ctx) { ctx.setState({ on: false }); },`,
    `  },`,
    `  setup(ctx) {`,
    `    // ctx.on("doorbell/event/press", async () => { ... });`,
    `  },`,
    `});`,
    ``,
  ].join("\n");
}

export type Action =
  | { call: string; command: string; args?: Record<string, any> }
  | { notify: string };
export type Rule = {
  id: string;
  title: string;
  doc?: string;
  when:
    | { event: string }
    | { state: string; field: string; becomes: any }
    | { mqtt: string }
    | { everySeconds: number };
  only?: { service: string; field: string; is: any }[];
  then: Action[];
  after?: { seconds: number; then: Action[] };
};

const q = JSON.stringify;
const action = (a: Action) =>
  "notify" in a
    ? `await ctx.notify(${q(a.notify)});`
    : `await ctx.call(${q(a.call)}, ${q(a.command)}${a.args && Object.keys(a.args).length ? `, ${toCode(a.args)}` : ""});`;

export function ruleToCode(r: Rule, runtimeImport = "../runtime"): string {
  const rx = new Set<string>();
  let source: string;
  const w = r.when as any;
  if ("event" in w) {
    const i = w.event.lastIndexOf("/");
    source = `ctx.event$(${q(w.event.slice(0, i))}, ${q(w.event.slice(i + 1))})`;
  } else if ("state" in w) {
    for (const x of ["map", "distinctUntilChanged", "filter"]) rx.add(x);
    source = `ctx.state$(${q(w.state)}).pipe(\n  map((s) => s.${w.field}),\n  distinctUntilChanged(),\n  filter((v) => v === ${q(w.becomes)}))`;
  } else if ("mqtt" in w) source = `ctx.mqtt$(${q(w.mqtt)})`;
  else {
    rx.add("interval");
    source = `interval(${w.everySeconds * 1000})`;
  }

  const body: string[] = [];
  (r.only || []).forEach((c, i) => {
    const v = `s${i || ""}`;
    body.push(
      `const ${v} = await ctx.get(${q(c.service)});`,
      `if (${v}?.${c.field} !== ${q(c.is)}) return;`,
    );
  });
  body.push(...r.then.map(action));
  if (r.after) body.push(`ctx.timer("after").in(ctx.store.seconds * 1000);`);

  const lines = [
    `// ${r.title}. Made in the studio from a rule; it is an ordinary service: edit it freely.`,
    `import { defineService } from "${runtimeImport}/host.ts";`,
    ...(rx.size ? [`import { ${[...rx].sort().join(", ")} } from "${runtimeImport}/rx.ts";`] : []),
    ``,
    `export default defineService({`,
    `  id: ${q(r.id)}, kind: "automation", title: ${q(r.title)},`,
    ...(r.doc ? [`  doc: ${q(r.doc)},`] : []),
  ];
  if (r.after)
    lines.push(
      `  store: { seconds: ${r.after.seconds} },`,
      `  commands: {`,
      `    config: { doc: "Seconds until it undoes it", args: { seconds: { type: "number", min: 1, max: 86400, required: true } },`,
      `      run(ctx, { seconds }) { ctx.setStore({ seconds }); return { seconds }; } },`,
      `  },`,
      `  timers: {`,
      `    async after(ctx) {`,
      ...r.after.then.map((a) => `      ${action(a)}`),
      `    },`,
      `  },`,
    );
  lines.push(
    `  setup(ctx) {`,
    `    ctx.react(${source.split("\n").join("\n    ")}, async () => {`,
    ...body.map((b) => `      ${b}`),
    `    });`,
    `  },`,
    `});`,
    ``,
  );
  return lines.join("\n");
}
