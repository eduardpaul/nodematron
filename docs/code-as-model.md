# Code as the model: view and edit automations through reflection

2 Dec 2026. Built in `studio/` and served by the runtime at `/studio/`. Checked by `studio/*.test.ts` (in memory) and `test/studio.ts` (13/13 on the POC broker, Bun 1.4.5 and Node 26.14).

**The idea.** The TypeScript is the only source of truth. A UI shows automations by *reading* their code (static reflection against the runtime's interfaces: `defineService`, `ctx.*`, RxJS). It edits them by *changing* that code. There is no flow JSON next to the code, so nothing can drift.

**The audience.** The product is for a broader audience than this house; the house's automations are the reference. A person who doesn't write code makes an automation from a rule. That rule becomes ordinary code, and a developer can continue from there. Both people see the same view.

## What it does

| Promise | How | Result |
|---|---|---|
| Fast and small enough | oxc-parser (native, syntax only), loaded only when the studio is first used | The 20 real services read in ~0.4 s; runtime 77 MB without the studio, 79 MB mounted and idle, ~96 MB after use |
| The view is faithful | `reflect.ts`: declarations, every handler (setup's `ctx.on/watch/react/every`, also inside ifs, loops and helpers; commands, timers, schedules, routes) with its triggers and effects. Effects are followed through helper functions, each with the conditions it depends on | Shown over the code in Monaco: "← doorbell press", "→ device/luz-entrada.set · only if sun.dark", timer countdowns, when a handler last fired. A computed target is "any (dynamic)" with its code; what it can't read is a warning at that spot, never dropped |
| What runs is shown next to what is written | The map merges the code's edges with each service's observed `$wiring` | Solid: seen at run time; dashed: only in the code |
| Edits are surgical and safe | `edit.ts`: literal edits only (title/doc/kind, a state or store default, the arguments of a call written in one handler). After the splice the file must parse, the value must read back, and nothing else in the model may change. Everything else is done in the editor | A setting = 1 line changed, comments kept; refusals say why (a default from a constant may be shared; a call in a helper is used by other handlers) |
| Settings are not code | A store field's running value is the retained `$store`: the studio sends settings to the service's `config` command | Live, no reload |
| Saves are checked | Base hash (409 when the file changed underneath), then a typecheck of the file against the runtime's API and every service's generated types (TypeScript 7, native, in a child process: ~0.2–0.3 s) | A type error is shown on its line (422) with "Save anyway"; a good save is reloaded: running ~0.4 s after the click |
| Non-developers can author | `generate.ts`: a rule (when / only if / then / after N s) becomes an ordinary service | It typechecks, runs, and reflects as a handler with that trigger and effect; its "after" delay becomes a `config` command |
| It is safe to expose | Loopback without a token (Host header checked: no DNS rebinding); elsewhere `STUDIO_TOKEN` required, locked without one. Writes need `x-studio: 1` and a matching Origin; only `.ts`/`.js`/`.json` inside the services directory it runs (`services/`), no hidden files, `..` or symlinks; atomic writes | |

## The contract that makes it work

Reflection is syntactic, so what it can show depends on how the code is written (AGENTS.md's "Declare, don't hide"). It recognises:
- **Declarations:** `export default defineService({ ... })` with literal ids and titles, and literal `state` / `store` / `types` / `events` / `commands` / `timers` / `schedules` / `routes`. Spreads of top-level constants are followed.
- **Inputs:** `ctx.on`, `ctx.watch`, `ctx.react` over `ctx.state$` / `states$` / `event$` / `mqtt$` (with `.pipe(...)` and `combineLatest` / `merge`...), `ctx.every`, with literal ids or top-level constants.
- **Effects:** every ctx method in one table (`CTX` in `reflect.ts`): calls, emits, state/store writes, timers, MQTT, HTTP, notify, provide, secrets. Adding a method to the runtime means adding one entry there; detection, labels, graph edges and the match with `$wiring` follow from it.

Anything else is shown as code and edited as code, never lost. The more declarative the code, the more of it the studio can draw; a developer can write anything.

## Limits

- **Dynamic things are dynamic.** An id built at run time or services created in a loop (z2m's devices) show as "any (dynamic)". `$wiring` and `$meta` fill that gap with what actually ran.
- **Rule mode is one-way.** A rule becomes code; reading that code back *as a rule* (to edit it in the simple form again) needs a recogniser for the generator's shape. Not done.
- **No graph editing.** The map is a view; changes are made in the code or through the literal edits.
- **The studio reads the host's log lines** for reload results and logs, so it only sees its own runtime. Structured reload events and a log topic per service would fix both.

## What this means for the product

- **One artifact, three ways in.** A rule (non-developers), the structured edits (settings, defaults, call arguments), and the editor (anything). All three produce the same file, so there is no migration path to design, because there is nothing to migrate.
- **Node-RED's editor went unused because it was the model.** Code was squeezed into function nodes inside JSON. Here, code is the model, and the drawing is a view of it.
- **The view and docs/ux-analysis.md fit together:**
  - The owner's console is the studio: the code with live state, pending timers, the observed wiring and the trace.
  - The household page is generated from `$meta`.
  - The rule editor is the on-ramp for the broader audience.
- **Next steps:** a rule recogniser (code → rule); structured reload events and per-service logs from the runtime; stream taps on the drawn pipelines (the last values through each operator).
