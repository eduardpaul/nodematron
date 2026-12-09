# Developer loop

Recipes for working on services and on the framework. Rules for services: [AGENTS.md](AGENTS.md).
Setup once: `npm run setup` (Bun 1.4.5 in `.tools/`, packages, `services/` from `starter/` if
missing).

| Step | Command |
|---|---|
| Test one file | `npm test -- garden` |
| Re-test on every save | `npm run test:watch -- garden` |
| Test everything | `npm test` (on Node 26: `npm run test:node`) |
| Typecheck | `npm run typecheck`; your services: `npm run types && npx tsc -p services` |
| Format and lint | `npm run fix` (writes); `npm run lint` (checks only, as CI does) |
| Everything CI checks | `npm run check` |
| Run live | `npm run broker`, then `npm run dev` |
| Inspect | `npm run ctl -- describe garden` |

Tests are the main loop: in memory, fake clock, no broker. Go live only to see the real wiring.

## Run tests

```sh
npm test                          # runtime, integrations, studio, test/unit, starter, services
npm test -- garden                # files whose path contains "garden"
npm test -- garden restart        # ...and in them, tests whose name contains "restart"
npm test -- "by day"              # no file matches: tests whose name contains it
npm test -- .run/scratch.test.ts  # one file anywhere
```

It exits 1 when a test fails or when nothing matches. `test.only` and `test.skip` work. Run the
suite on Node too before you finish: the code stays runtime-neutral. CI
(`.github/workflows/ci.yml`) runs Biome, the tests and the typechecks on every push and builds the
image.

## Format and lint

```sh
npm run fix                              # format, sort imports, apply safe lint fixes
npm run lint                             # the same, checking only: exits 1 on a difference
```

Biome (`biome.jsonc`) formats TypeScript, JavaScript, JSON and CSS in the framework's directories;
`.editorconfig` covers the rest (Markdown, YAML, shell). A services directory is checked as a whole
with `npm run check -- <dir>` (format and lint, a review of its code, its types with the devices of
`<dir>/testdata/bridge-devices.json` if present, its tests); `--fix` writes the fixes, and
`--no-format` leaves out format and lint for a directory with its own style. `npm run check` alone
checks the framework. In VS Code, the
recommended Biome extension formats on save (`.vscode/settings.json`). A rule that is wrong for one
line: `// biome-ignore lint/<group>/<rule>: <why>`.

## Read a failing test

A failure prints the assertion, the last 30 messages with their causes, the pending timers and the
service's log (shortened here):

```
  ✘ the doorbell lights the garden at night, off after the minutes
      AssertionError: 'ON' !== 'OFF'
      #17   21:00:00.000  doorbell   doorbell/event/press  {}
      #19   21:00:00.000  garden     device/garden-light/cmd/set  {"state":"ON"}  ← #17
      #22   21:00:00.000  garden     garden/state  {"on":true}  ← #17
      --- timers pending
      garden.off at 21:02:00.000 (in 1m 0s)
```

Each line: message number, virtual time, sender (a service, `test`, `outside`, `runtime`), topic
without the root, payload, and `← #n`, the message that caused it (also across timers and
restarts). `TEST_TIMELINE=all|0|<n>` sets how many messages print; `TEST_TRACE=1` prints each
test's name first, to find one that hangs.

Inside a test: `t.timeline({ filter, last })`, `t.why("garden")`, `t.timers()`, `t.state()`,
`t.store()`, `t.retained(topic)`, `t.messages(filter)`, `t.events(id, name)`, `bulb.calls`,
`t.http.requests`, `t.logs` (or `harness({ verbose: true })`).

## Typecheck

```sh
npm run typecheck                        # the framework (tsc -p .) and the starter
npm run types:test                       # test/services.d.ts, after changing a built-in's $meta
npm run types && npx tsc -p services     # your services' generated types, then tsc
```

Regenerate types after changing a command, event, state field or setting. `gen-types` names a
service that does not start and exits 1.

## Run it live

Never point development at a real broker or real devices. Use the dev broker:

```sh
npm run broker          # mosquitto on 127.0.0.1:18830 (Docker); npm run broker:stop removes it
npm run dev             # foreground on services/: ROOT=home, hot reload, writes services.d.ts
```

Or in the background, with `ROOT=dev` and `DRY_RUN=1` by default:

```sh
npm run dev:start       # tools/dev.sh start [bun|node] [dir]; logs in .run/runtime.log
npm run dev:logs
npm run dev:stop
SIM=1 npm run dev:start # plus a fake Zigbee2MQTT
```

The fake Zigbee2MQTT (`npm run sim` alone; `DEVICES=file.json` for another device list) publishes
`porch-light`, `porch-motion`, `garden-light`, `kitchen-smoke`, `thermostat` and `repeater`.
`NODE=` picks the node binary for `start node`; `SERVICES=a,b` or `SERVICES_SKIP=a,b` runs a subset.
Every variable: the top of `runtime/main.ts`. The studio: `http://127.0.0.1:8780/studio/` (no token
on loopback).

## Hot reload

With `WATCH=1` (`dev`, `dev:start`, the container), saving a service restarts only it, with its
state and timers. Saving a helper (`lib/x.ts`, `_x.ts`) reloads only the services that import it,
directly or through another helper; a file in `integrations/` restarts the process. `<dir>/tools/`
(scripts run by hand) is not watched. With `WATCH=check` a saved file is type-checked first, and
one with errors is not loaded. A file that does not load leaves the previous version running, and
the log says `reload x.ts failed, the previous version keeps running: <file:line: error>`. Each
reload's result is retained on `home/$runtime/<id>/reload`, and a service's warnings and errors
on `home/<id>/$log`.

## Inspect it with ctl

`npm run ctl -- <args>` (dev broker, `ROOT=home`; after `dev:start`, `ROOT=dev`). In the container:
`docker compose exec nodematron ctl <args>`.

```sh
ctl ls                                  # every service
ctl describe garden                     # doc, commands, settings, events, state, schedules, wiring
ctl state garden [field]                # state; ctl store garden '$settings' for the store
ctl timers [id]                         # pending timers and schedules
ctl watch garden --for 30s              # live messages with causes (mqtt:<filter> for raw topics)
ctl why garden [--at 03:10]             # the causes of its state, also as it was then (the trace service)
ctl trace garden --from 03:00 --to 03:10   # what the trace kept of a span of time (default: the last hour)
ctl health                              # online, errors, failing watchdogs
ctl stats | tools | types [out]         # a runtime's memory | commands as LLM tools | types
ctl call garden on minutes=5            # a command (k=v pairs or one JSON object)
ctl call sun override dark=true         # make it night (dark=null: the real sun again)
ctl emit doorbell press                 # an event, as if doorbell emitted it
ctl pub zigbee2mqtt/garden-light '{"state":"ON"}'   # a raw message; "" --retain clears one
ctl forget garden                       # clears what a removed service left
ctl backup [file | -]                   # every service's state and store (settings, timers) in one file
ctl restore <file | -> [--dry-run]      # puts them back; the runtime stopped (a running service is refused)
```

Exit codes: 0 ok; 1 refused or unhealthy; 2 usage error, unknown service, or no broker.

## Debug

- **A test hangs.** Run it alone with `TEST_TRACE=1`. Usual causes: real I/O the fake clock does not
  move, a promise nobody resolves, a stand-in service never started.
- **"service device/x is not running"**: the test did not start what the service calls. Add
  `t.device("x")`, `t.notifier()` or `t.fake({ id, commands })`.
- **"no fake HTTP answer for POST …"**: `t.http.on("POST", "api.example.com", { ok: true })`.
- **A timer did not fire.** Is it in `t.timers()` / `ctl timers`, and did the test advance past it?
- **A command is refused.** The error names the field; `ctl describe` shows the arguments. In a
  test `t.call` throws; `t.callRaw` returns `{ ok, error }`.
- **A service did not start.** The log says `x.ts did not start:` with the error; `ctl health`
  shows `✗`. If it runs but does nothing, check `state.error` and its settings.
- **A strange state after a start** may be left from an earlier run on the same root: use your own
  `ROOT`, or `ctl forget <id>` with the service stopped.
- **A watchdog trips.** `ctl health` shows `!` with the reason; `ctl watch <id>` shows the
  `watchdog` event. See [docs/model.md](docs/model.md#watchdogs).
- **`onStop #1 still running after 5 s`.** A cleanup hangs: close politely, then destroy what has
  not closed after a short grace period.

## Measure

Before and after a change to the runtime, the same house on both:

```sh
.tools/bun bench/house.ts                 # in memory: start, turns a second, a command's round trip
.tools/bun bench/house.ts trace           # with the trace service (trace=disk: writing to a directory)
FRAMEWORK=/path/to/the/other/checkout .tools/bun bench/house.ts   # what was there before
.tools/bun --cpu-prof bench/house.ts      # where the time goes
```

Through a real mosquitto (a throwaway one: the command is at the top of `bench/house.ts`):
`BROKER=mqtt://127.0.0.1:18831 .tools/bun bench/house.ts`. The numbers of the last release:
[docs/runtime.md](docs/runtime.md#speed).

## Live checks

`.tools/bun tools/e2e-starter.ts` runs the starter in a real runtime on the dev broker (CI starts one) and checks it end to end
(CI runs it). Against the dev broker, not in CI: `.tools/bun test/rx.ts` (the stream layer),
`.tools/bun test/studio.ts` (the studio end to end), `.tools/bun test/scale.ts 50` (the memory cost
of 50 more automations). `.tools/bun studio/cli.ts summary services` prints what each service does,
read from its code.

To write a live check of your own, `runtime/live.ts` has the parts: `spawnRuntime` (a runtime on
the dev broker, `DRY_RUN=1` by default), `cleanRoot`, `waitFor`, `freePort` and `checks`.
