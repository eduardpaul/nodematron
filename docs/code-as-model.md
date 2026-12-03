# The studio: code as the model

The TypeScript is the only source of truth. The studio shows automations by *reading* their code
(static reflection against `defineService`, `ctx.*` and RxJS) and edits them by *changing* that
code. There is no flow JSON next to the code, so nothing can drift. Someone who doesn't write code
can make a rule; the rule becomes an ordinary service a developer can continue from.

It is served by the runtime at `/studio/` on its HTTP port (8780; `STUDIO=0` turns it off). In
Docker: `docker compose exec nodematron studio-url`.

## What it does

- **Left:** the services, with status and problem badges.
- **Centre:** Monaco, with the runtime's API and every service's types. Above each handler: what
  triggers it, its effects and their conditions ("→ device/porch-light.set · only if sun.dark"),
  when it last fired, timer countdowns. Type errors on their line.
- **Right:** live state and store, settings, pending timers, a form for every command, a map, and
  the log.
- **The map** merges the code's edges with each service's observed `$wiring`: solid lines were seen
  at run time, dashed ones exist only in the code.
- **Saves** are refused if the file changed underneath (409), then type-checked against the
  runtime's API and the generated types (TypeScript 7 native, ~0.2–0.3 s). A type error is shown on
  its line with "Save anyway"; a good save is hot-reloaded and running ~0.4 s after the click.
- **Structured edits** (title, doc, kind, a state or store default, the arguments of a call written
  in one handler) change only literals: the file must parse afterwards, the value must read back,
  and nothing else in the model may change. Otherwise the edit is refused with the reason, and you
  use the editor.
- **Settings** go to the running service as a command; no reload of the code.
- **Rules** (`generate.ts`): when / only if / then / after N s becomes an ordinary service that
  type-checks, runs, and reflects as a handler with that trigger and effect.

## Access

On loopback (the default `HTTP_HOST=127.0.0.1`) it needs no token, and checks the Host header
(no DNS rebinding). On any other address `STUDIO_TOKEN` is required, and without one it stays
locked; the container makes one if none is given. Writes need `x-studio: 1` and a matching Origin.
Only `.ts`, `.js` and `.json` files inside the services directory can be read or written (no hidden
files, `..` or symlinks); integrations a file re-exports are shown read-only.

## What it can read

Reflection is syntactic, so what it can draw depends on how the code is written (AGENTS.md:
"Declare, don't hide"). It recognises:

- **Declarations:** `export default defineService({ … })` with literal ids and titles, and literal
  `state`, `store`, `types`, `events`, `commands`, `timers`, `schedules`, `routes`. Spreads of
  top-level constants are followed.
- **Inputs:** `ctx.on`, `ctx.watch`, `ctx.react` over `ctx.state$` / `states$` / `event$` /
  `mqtt$` (through `.pipe(…)`, `combineLatest`, `merge`), `ctx.every`, with literal ids or top-level
  constants, also inside ifs, loops and helpers.
- **Effects:** every ctx method in one table (`CTX` in `studio/reflect.ts`): calls, emits, state and
  store writes, timers, MQTT, HTTP, notify, secrets, followed through helper functions with their
  conditions. A new ctx method means one entry there.

Anything else is shown and edited as code, never dropped; an id computed at run time shows as
"any (dynamic)", and `$wiring` fills in what ran.

## Limits

- Rules are one-way: code made from a rule cannot be edited as a rule again yet.
- The map is a view, not an editor.
- The studio sees only its own runtime's reload results and logs.

Tests: `studio/*.test.ts` (in memory) and `test/studio.ts` (live, on the dev broker).
