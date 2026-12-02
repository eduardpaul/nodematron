# Nodematron: home automations as TypeScript services on MQTT

Can home automations be plain TypeScript services on MQTT, with MQTT as the only store? Can it be flexible without the wiring taking 80 % of the work, and lighter than Node-RED?

Measured on the Pi 5 on 2 Dec 2026, against a throwaway broker. No real device or chat is touched.

**Where it stands:** every Node-RED tab of the owner's house has a service with tests. This repo is
the framework: the runtime, the studio, the tools and a few built-in services (`sun`, `home`, `trace`,
`z2m`); its ~200 tests run in memory with a fake clock, ~4 s. The owner's automations and product
integrations (Telegram, HomeKit, a TV, voice…) live in their own services directory, not in this repo. Working on the repo
(people and coding agents): [AGENTS.md](AGENTS.md).
The developer loop (test, debug, run live, inspect): [DEVELOPER.md](DEVELOPER.md).

**Using it for your own house:** [docs/getting-started.md](docs/getting-started.md): clone, run it with
Docker Compose (the runtime, the studio and an MQTT 5 broker), write your first automation and its
test in `services/` (yours, not in git), add an npm package, set secrets and settings, upgrade.

| Directory | |
|---|---|
| `runtime/`, `studio/`, `tools/`, `test/` | The framework |
| `integrations/` | Built-in services: Zigbee2MQTT (`z2m`), `sun`, `home`, `trace`; helpers in `integrations/lib/` (`holds.ts`, `turns.ts`) |
| `starter/` | A small services directory to start yours from (`cp -r starter services`) |
| `services/` | Yours (`.gitignore`d; mounted at `/app/services` in the container): your automations and integrations, and npm packages in its `package.json`. The owner's live in theirs, not in this repo |

## The model

Four concepts:

| Concept | MQTT (root `home/`) | |
|---|---|---|
| **Service** | `home/<id>/$meta` (retained) | Describes itself: kind, contracts it provides, commands with typed arguments, events. Anything can discover everything. |
| **State** | `home/<id>/state` (retained) | Public. Only its owner writes it. Private data (durable timers…) goes in `home/<id>/$store` (retained). |
| **Command** | `home/<id>/cmd/<name>` | MQTT 5 request/response (response topic + correlation data). Arguments are validated against `$meta`. |
| **Event** | `home/<id>/event/<name>` | Not retained. |

How the pieces fit:
- **Specializations are contracts, not new concepts.** A device is a service that `provides: ["device", "light"]`; a chat service (Telegram, say) `provides: ["notifier", "chat"]`. `ctx.notify()` finds whoever provides `notifier`.
- **Integrations, devices, the chat and the runtime itself are services**, written with the same API as an automation.
- **Message metadata** (`x-id`, `x-cause`, `x-src`) travels in MQTT 5 user properties, so payloads stay plain JSON for anything else (PaperGo, Node-RED, Go services).
- **Escape hatch:** `ctx.on("mqtt:<any topic>")` and `ctx.mqtt.publish()` for foreign topics.
- **Configuration is settings, set in the app.** A service declares `settings` (typed, documented, with defaults) and reads `ctx.settings`; the runtime adds an owner-only `settings` command (studio, chat, `ctl`), keeps the values in its `$store`, and restarts the service when they change. Environment variables are only the process's own; secrets stay in the secret store.

```ts
export default defineService({
  id: "entrada", kind: "automation", title: "Luz de la entrada",
  state: { on: false, mode: "auto", dark: false },
  store: { seconds: 300 },
  commands: {
    config: { doc: "How long the doorbell keeps it on", args: { seconds: { type: "number", min: 1, max: 3600, required: true } },
      run(ctx, { seconds }) { ctx.setStore({ seconds }); } },
  },
  timers: { async off(ctx) { if (ctx.state.mode === "auto") await light(ctx, false, "timer"); } },
  setup(ctx) {
    ctx.watch("sun", (sun) => ctx.setState({ dark: sun.dark }));
    ctx.on("doorbell/event/press", async () => {
      if (!ctx.state.dark || ctx.state.mode !== "auto") return;
      ctx.timer("off").in(ctx.store.seconds * 1000);          // durable: survives kill -9
      await light(ctx, true, "doorbell");                     // ctx.call("device/luz-entrada", "set", …)
    });
  },
});
```

`config` above becomes:
- `/entrada config 60` in Telegram
- an LLM tool (`entrada__config`, with a JSON schema)
- `ctl call entrada config '{"seconds":60}'`
- `home/entrada/cmd/config` for anything on MQTT

Nobody writes those by hand.

(This was the POC's first automation. It has since grown into the owner's `luz` (in their services
directory, not in this repo), which runs both light zones with all of Node-RED's rules; the example
stays because it is short.)

## What is here

| Path | |
|---|---|
| `runtime/bus.ts` | One MQTT 5 connection per runtime: reconnects until the broker answers, local routing, last-value cache, `sync()`, request/reply, causality, dry run; a broker login (`BROKER_USERNAME` + the secret `BROKER_PASSWORD`) |
| `runtime/host.ts` | The service API (`defineService`, `Ctx`) and the `Host`: loading, hot reload with fallback to the previous version, ownership between runtimes, HTTP routes |
| `runtime/instance.ts` | One running service: hydration from retained messages, `$meta`, a queue with a turn watchdog, declared `watchdogs`, commands (validated, deduplicated, re-entrant along a call chain), durable timers and `schedules`, `$health`, `$wiring` |
| `runtime/testing.ts` | The test harness: in-memory broker, fake clock, fake HTTP, devices, notifier and any stand-in service, restarts. `test/run.ts` runs every `*.test.ts` |
| `runtime/cron.ts`, `secrets.ts`, `log.ts`, `server.ts` | Schedules (local time), secrets (env, `_FILE`, systemd credentials), logging, the HTTP server (routes + studio) |
| `runtime/rx.ts` | RxJS for services, from its single-file build (see Streams) |
| `runtime/solar.ts` | Sunrise, sunset, dawn, dusk: NOAA's algorithm, no network, no dependency |
| `runtime/http.ts` | `ctx.http.request`: JSON, forms, multipart, bearer, timeouts; the cheapest transport on each runtime (see Sun and weather) |
| `runtime/schema.ts` | `TypeSpec` (args, state, payloads, results), validation, inference, Zigbee2MQTT exposes → state, TypeScript generation |
| `<dir>/services.d.ts` | Generated: every service's types, per services directory (`services/services.d.ts`; `tools/gen-types.ts`, no broker needed; or the runtime with `TYPES_OUT`) |
| `docs/ux-analysis.md` | How to put a user-friendly UI on top of this |
| `studio/` | Code as the model: `reflect.ts` (source → model), `edit.ts` (model edits → source splices), `generate.ts` (rule → service), `server.ts` + `app/` (the web studio on the runtime's HTTP port, `/studio`). See docs/code-as-model.md |
| `runtime/main.ts` | The process (env vars at its top). The runtime is a service too (`runtime/main` → `stats`). Un-advertises services that are gone |
| `integrations/` | Built-ins: `z2m` (each device becomes `device/<name>`), `home` (where the house is), `sun`, `trace` (`why`). Helpers any service can use in `integrations/lib/`: `holds.ts` (reasons with an end), `turns.ts` (work that outlives a turn) |
| `starter/`, `services/` | A services directory to copy; yours (see docs/getting-started.md) |
| `Dockerfile`, `docker-compose.example.yml`, `docker/` | The image (Bun 1.4.5, Alpine, arm64/amd64; runtime + studio, or `--target slim`) and an example with mosquitto |
| `deploy/nodematron.service` | systemd unit (dry run by default) for `services/`, for running it without Docker |
| `sim/fake-z2m.ts` | Zigbee2MQTT stand-in, using the house's real `bridge/devices` |
| `tools/ctl.ts` | `ls`, `describe`, `state`, `store`, `timers`, `watch`, `call` (`k=v` args), `emit`, `pub`, `why`, `health` (with watchdogs), `forget`, `tools` (LLM tool definitions), `stats`, `types`. See DEVELOPER.md |
| `test/e2e.ts`, `test/scale.ts`, `test/rx.ts` | The checks on the real POC broker below |
| `test/unit/runtime.test.ts` | The runtime's guarantees, in memory (restarts, timers, clock jumps, deadlocks, duplicates, ownership…) |
| `test/types-check.ts` | Compile-time checks: mistakes that must stay errors (`@ts-expect-error`), against `test/services.d.ts` (`npm run types:test`, from the re-exports in `test/types/`) |
| `test/studio.ts` | Reflection, edits, rules and the live loop (20 checks) |
| `bench/runtime.mjs` | Node vs Bun vs Deno |
| `bench/rx-import.mjs`, `bench/rx-overhead.ts` | What RxJS costs: loading it, per message |
| `broker/` | POC mosquitto (127.0.0.1:18830): `docker run … --name poc-mosquitto` |

```sh
.tools/bun test/run.ts        # every service and runtime test, in memory (filter: test/run.ts luz)
npm run types:test && npx tsc -p .    # the framework's types (yours: npm run types && npx tsc -p services)
./poc.sh start bun            # services/ (or: ./poc.sh start bun <dir>); node instead of bun; logs: ./poc.sh logs
.tools/bun tools/ctl.ts ls
.tools/bun tools/ctl.ts call sun override '{"dark":true}'
.tools/bun test/e2e.ts        # on a copy of services/ (E2E_SERVICES=<dir>); or node test/e2e.ts
.tools/bun test/rx.ts         # the stream layer's guarantees
.tools/bun test/studio.ts     # reflection, edits, rules, live loop
.tools/bun studio/cli.ts summary services   # what each service does, read from its code
# the studio: http://127.0.0.1:8780/studio/ while the runtime runs
```

## Results: 25/25 on Bun 1.4.5 and on Node 26.14

`test/e2e.ts` on the POC broker, with the owner's services (a copy of their services directory: `luz` and the rest), a fake Zigbee2MQTT and no secrets (Telegram, TV, vacuums… stay on their fake transports). Last run 2 Dec 2026.

| Check | Bun | Node 26 |
|---|---|---|
| Start, 27 services (devices discovered from Zigbee2MQTT) | 0.53 s | 0.83 s |
| Doorbell press → bulb command (raw HomeKit topic → doorbell → luz → device → z2m set) | ~60 ms (incl. the fake bulb's 30 ms) | ~59 ms |
| Command round trip (client → service → reply) | 9.2 ms | 9.2 ms |
| `why luz` → `luz/state ← device/luz-entrada/state ← zigbee2mqtt/luz-entrada` | ✔ | ✔ |
| … through a durable timer: `luz/state ← doorbell/event/motion ← hap/doorbell/event/motiondetected` | ✔ | ✔ |
| `kill -9` while a timer runs; restart after it was due → state back from MQTT, timer fires | 0.6 s after start | 0.9 s |
| Hot reload of an edited file, state kept | 0.63 s | 0.63 s |
| A person at the door (motion with a short gap, 1 s) lights it; a 0.5 s blip does not; off motionMinutes after the presence ends | 1.06 s / 2.46 s | ✔ |
| After a hot reload, one press switches once (no leftover handlers or streams) | ✔ | ✔ |
| The editor's types follow a hot reload (save → `services.d.ts` rewritten) | 0.53 s | ✔ |
| `/luz auto` through casa's panel; a generated command refuses `brightness=999` ("out of range 0..254") | ✔ | ✔ |
| Broker restart: retained state survives, runtime reconnects | ✔ | ✔ |
| **Runtime RSS, 27 services** (all of Node-RED's tabs ported, idle) | **88 MB** | 139 MB |

The first POC (16 services, before the ports) measured 72–77 MB on Bun; each automation costs 0.13–0.23 MB and ~6 ms of start. The studio adds ~2 MB mounted and idle, ~19 MB once its analyzer has run.

For comparison, Node-RED today: 150–160 MB, running the same tabs.

Runtime benchmark (`bench/runtime.mjs`, the 29 function nodes from flows.json as plain functions):

| | Node 24 | Node 26 | Bun 1.4.5 | Deno 2.9.8 |
|---|---|---|---|---|
| Idle process | 45 MB | 46 MB | **29 MB** | 45 MB |
| 29 nodes | 55 MB | 58 MB | **42 MB** | 52 MB |
| Baterías tick / device message / 27 KB message | 5.5 / 7.7 / 209 µs | 3.4 / 7.2 / 206 µs | 6.0 / 5.5 / 148 µs | 3.2 / 9.8 / 228 µs |
| Same in a Node-RED-style `vm` context: tick | 25 µs | 24 µs | 88 µs | 24 µs |

So: Bun by default, about 30 % less memory at the same speed. The code stays runtime-neutral (it passes on Node 26). No `vm`.

## Sun and weather (from Node-RED's external calls)

Node-RED called Open-Meteo twice, and kept both answers where nothing else could use them.
`home` and `sun` are built-ins; `weather` (Open-Meteo) is now one of the owner's services, not in
this repo, and its notes stay here as what was measured.

| In Node-RED | What it did | Here |
|---|---|---|
| luz.js `CFG.sun` | 7 days of sunrise/sunset, fetched at start, at 03:10, when older than 26 h, retried hourly; without it, the nearest day's clock times or 08:00/18:00. Kept in luz's flow context, for `dark` | `sun`: **computed** (NOAA's algorithm, `runtime/solar.ts`). Same times as Open-Meteo's within 8 s (its own are computed too; suncalc was 80–104 s off). No network, so no fallbacks |
| Calefacción, "lecturas a PaperGo" | `current=temperature_2m` once an hour, only to put it in PaperGo's reading | `weather`: current conditions and today's and tomorrow's forecast as **state on MQTT**, for anyone (`ctx.get("weather").temperature`) |
| Latitude, longitude, zone | Repeated in both function nodes | `home`: set once (`home set`), sun and weather follow at once |

- **`sun`** publishes `dark`, `sunrise`, `sunset`, `dawn`, `dusk`, `night {from, until}` (the dark period now or next, with the margin), `polar`, `override`; the `changed {dark}` event. Dark is from sunset + 30 min to sunrise − 30 min (luz.js's rule; `config marginMinutes`). It wakes exactly when dark or the date changes, never on a polling tick, and publishes only the fields that changed.
- **"Today" is the sun's day at the house** (solar midnight to solar midnight), not the zone's calendar day: asking `Intl` for a zone's date loads ICU's time zone data, **+5–6 MB RSS on Bun, +8 MB on Node**. Dark is identical either way (checked every 10 min for a year); only the labels for "today's" times change over at solar midnight (Madrid: 1–2 h after midnight).
- **`weather`** asks every 15 min (`config minutes`); at once for a new location. A failure keeps the last values, sets `error` (and `stale` after 3 periods), and is retried after `retrySeconds`. After a restart it does not ask again if the retained answer is still fresh.
- **HTTP costs memory on the first request**, and the cheapest call is opposite on the two runtimes, so services use `getJSON` from `runtime/http.ts`, which picks it:

  | A real HTTPS request (RSS after GC) | Bun | Node |
  |---|---|---|
  | `fetch` | **+5–6 MB** | +22–23 MB (undici) |
  | `node:https` | +17–18 MB | **+8–10 MB** |

- **Cost:** home + sun +1–2 MB (Bun), < 1 MB (Node); weather +1 MB (Bun), +5–6 MB (Node) before its first HTTPS answer. Moving the location: weather asks again and sun recomputes in 20–45 ms.
- **Not done:** PaperGo's hourly reading can now take `ctx.get("weather").temperature`, but PaperGo's flow has not been ported. The zone (`home.timezone`) is only used for Open-Meteo's daily values.

## Streams (RxJS)

Events are streams. A service composes them with RxJS and acts on them with `ctx.react`:

| | |
|---|---|
| `ctx.state$("sun")` | another service's state, every time it changes; the current one first (it's retained) |
| `ctx.states$("device/+")` | several services' state: `{ id, state }` |
| `ctx.event$("doorbell", "press")` | an event's payload |
| `ctx.mqtt$("hap/doorbell/event/+")` | any MQTT topic: `{ topic, payload, text }` |
| `ctx.react(stream$, fn)` | where a stream acts: `fn` runs in the service's turn, with the right cause, only while the service runs |
| `ctx.on(…)`, `ctx.watch(…)` | the simple forms, now built on the same streams |

The doorbell camera's «movimiento» rule from `luz.js`, as the POC first wrote it:

```ts
const motion$ = ctx.mqtt$("hap/doorbell/event/motiondetected").pipe(map((m) => m.text === "true"), distinctUntilChanged());
// a presence: from the first motion until it has stopped for longer than the gap
const presence$ = motion$.pipe(
  switchMap((on) => (on ? of(true) : timer(ctx.store.gapSeconds * 1000).pipe(map(() => false)))),
  distinctUntilChanged(), share());
// a person: a presence that goes on for motionSeconds, not just after the light switched
const person$ = presence$.pipe(
  switchMap((p) => (p ? timer(ctx.store.motionSeconds * 1000) : of())),
  filter(() => Date.now() - ctx.state.changedAt > ctx.store.guardSeconds * 1000));
ctx.react(person$, () => lightFor(ctx, "person"));
```

In `luz.js` the same thing is ~60 lines of hand-kept state (`motion()`, `settlePresence()`, `endPresence()`, `presenceCounts()` and part of the tick), checked every 5 s.

The full port (the owner's `luz`, not in this repo) went the other way: with the maximum presence, the cap with its pause and the kept episodes, a presence is something that must survive a restart, so it lives in the store as plain data with pure functions and durable timers, and RxJS stays for recognising short things. That is the rule below.

**What it costs** (measured):
- **Loading:** the package entry (`import "rxjs"`) loads ~250 modules: +8–16 MB RSS. Its single-file build loads in 1.6–2.5 MB, so `runtime/rx.ts` re-exports that, with the same types.
- **Runtime:** 14 services 65–70 MB on Bun (same as before, within noise).
- **Per automation:** same on Bun; +0.08 MB per automation written with streams on Node.
- **Per message:** 25–40 ns for an Observable with map/filter/distinct against a plain callback, next to 5–8 µs for handling the MQTT message: under 1 %.

**Traps found and absorbed** (`test/rx.ts`, 5/5 on both runtimes):
1. **The cause after a timer.** A value released by `debounceTime`/`delay`/`timer` runs with the cause that was active when the timer was *set* (AsyncLocalStorage), so `why` named the first message of a burst, not the last. The bus now marks when it is delivering a message; outside a delivery, `react` uses the last message that entered the service's streams. Turning the fix off makes the test fail (`cause = first`).
2. **An error ends a stream for good**, and an unhandled one is rethrown by RxJS 7 from a timer: it would kill the runtime. `react` logs it and subscribes again (state streams replay their current value); unhandled errors are logged (`config.onUnhandledError`).
3. **Teardown.** Every stream from `ctx` ends when its service stops or reloads, also one subscribed by hand with `.subscribe()`; an effect pending in a `delay` does nothing after the stop. The bus's unsubscribe became idempotent (a double teardown would drop a shared subscription's count twice).
4. **Streams are cold:** each use of `presence$` would run its own copy of the timers. `share()` when a stream is used twice. Not something the runtime can do for you; it is the main RxJS concept a user has to learn.

**The rule for time.** RxJS timers live in memory. Use them to *recognise* a situation (seconds: gaps, debounces, "lasts 1 s"). Anything that must *happen* later (switch off in 5 min) goes in a durable `ctx.timer`, as `luz` does. Streams built on state are safe across restarts anyway: retained state replays at start, so they recompute. Streams built on events lose what was in progress (a presence half-way is forgotten), which is harmless for recognising.

**Types:** see the next section. Pipelines take their types from the source (`ctx.state$("sun")` is typed from `sun`'s `$meta`), and TypeScript follows them through every operator.

## Types from $meta

Every `$meta` now carries schemas (`runtime/schema.ts`, one `TypeSpec` format):
- **State:** one spec per field. It is inferred from the defaults; `types` corrects the fields whose default says too little (`null`, `{}`).
- **Devices:** state built from their Zigbee2MQTT exposes (types, ranges, units, docs). `openState` marks that a device reports fields it doesn't describe.
- **Events:** `{ doc, payload }`.
- **Commands:** `args` and `returns`.

So any client of the broker (another runtime, a UI, an LLM) knows the shapes, not just TypeScript.

The runtime turns all the `$meta` on the broker (every runtime's) into a `services.d.ts`, a `Services` interface:
- **It stays current.** The file is rewritten when a service starts, changes or goes away, and only if it changed. It is 0.5 s behind a save, so the editor follows hot reloads.
- **It is shared.** The file is the contract between services written by different people or in different runtimes.
- **Producing it:** set `TYPES_OUT` (poc.sh does), or run `ctl types` (CI, another machine).

What the editor then checks (`test/types-check.ts`; `tsc` fails if any of these stops being an error):

```ts
await ctx.call("device/luz-entrada", "set", { state: "ON", brightness: 120 });  // ok; returns { sent }
await ctx.call("device/luz-entrda", "set", …)        // ✗ no such service
await ctx.call("device/luz-entrada", "toggle")       // ✗ no such command
… { state: "MAYBE" }  /  { brightness: "high" }  /  { colour: "red" }  // ✗ enum, type, unknown argument
await ctx.call("sun", "override")                    // ✗ dark is required
ctx.state$("sun").pipe(map((s) => s.drak))           // ✗ typo in a state field
ctx.event$("doorbell", "motion")                     // Observable<{ value: boolean }>; "ring" ✗
ctx.states$("device/+")                              // { id, state } per device: narrow on id
const l: Providing<"light"> = "device/humo-cocina"   // ✗ not a light
```

Inside a service, `defineService` types its own side, without generation:
- its `state` (from the defaults plus `types`, so `mode: "sideways"` is an error), its store, and its events in `ctx.emit` (an undeclared event or a missing payload is an error);
- each command's `args` from its spec: `required` means present, otherwise `| undefined`.

Hover shows each field's doc, unit and range.

**Opting out** for ids that are only known at run time (Telegram parses them from text): `ctx.call(id as any, …)`.

**What it costs:** nothing at run time (types are erased; the runtime writes a file only when `TYPES_OUT` is set). Runtime memory is the same (65.7 MB, 14 services, Bun).

**What is not typed yet:**
- A command's own return value is not checked against its `returns`.
- Helper functions that take `ctx: Ctx` get an untyped context, unless they spell out `Ctx<State>`.
- Contracts are only names: "any light" (`Providing<"light">`) doesn't give you a common `set`. That needs contract schemas (see docs/ux-analysis.md §2.3).

## Code as the model (studio)

The TypeScript stays the only source of truth. A UI shows automations by reflecting their code and edits them by splicing it. A rule made by someone who doesn't code becomes an ordinary service. Details, limits and next steps: [docs/code-as-model.md](docs/code-as-model.md).

**The web studio** is served by the runtime at `http://127.0.0.1:8780/studio/` (`STUDIO=0` turns it off).
- **Left:** the services, with status and problem badges.
- **Centre:** Monaco, with the runtime's API and every service's types. Above each handler, what triggers it, its effects and conditions ("only if sun.dark"), when it last fired, and timer countdowns. Live state and store, typecheck errors on the line.
- **Right:** live state, settings (through `config`), pending timers, forms for every command, a map (code edges merged with what was seen at run time: `$wiring`), and the log.
- **Save (Ctrl+S):** typechecked (~200 ms), refused when the file changed underneath, then hot-reloaded (~0.4 s from click to running).
- **Access:** loopback only without a token. On any other address `STUDIO_TOKEN` is required. Only files in the services directory it runs can be read or written; the integrations a file re-exports are shown, read-only.

| | |
|---|---|
| Reflect the 20 real services (oxc-parser, loaded on first use) | ~0.4 s; 3.5–8 MB to load (TypeScript 5's parser: 48–55 MB) |
| Effects resolved through helpers and constants, with their conditions; unknown code is a warning, never dropped | ✔ |
| A literal edit (a default, a call's arguments) | 1 line, comments kept; refused with the reason when it is not a literal in one place |
| A save: base hash, then a typecheck (TypeScript 7 native) | ~0.2–0.3 s; a type error is shown on its line |
| A rule → a service that runs, with a durable timer and a `config` command | ✔ |
| From the click on save to the new code running (hot reload) | ~0.4 s |
| The studio's live test on the POC broker (`test/studio.ts`): rule → service, edit → typecheck → save → reload, conflict, SSE | 13/13 |

## Traps found and absorbed by the runtime (services never see them)

1. **Mosquitto 2 sends one copy per matching subscription.** `trace`'s `home/#` doubled every message for everyone. Fixed with MQTT 5 subscription identifiers: each copy goes to the handlers of the subscription it came for.
2. **A second subscriber to a filter gets no retained message** (the Node-RED trap). Fixed with a last-value cache in the bus.
3. **Nagle and delayed ACKs: 48–90 ms per command.** `TCP_NODELAY` on the client and `set_tcp_nodelay true` on the broker brought it to 8.6 ms.
4. **mqtt-packet allocates 65,536 Buffers on its first write.** `cacheNumbers = false` saves 13.5 MB (Node) and 8 MB (Bun).
5. **Startup order.** An overdue timer fired before `z2m` had created the device, and the call was lost. Now `ctx.call` waits until the target is running, and timers are at-least-once (retried after 5 s).
6. **Bun's module cache ignores query strings,** so hot reload kept the old code. The runtime now imports a uniquely named copy. Every reload keeps the old module in memory; that's fine for editing, but would need a process restart after very many reloads.
7. **A foreign message's copies got different ids,** which broke the trace. Now they share one.
8. **A service calling its own command deadlocks** (one handler at a time). Refused with a clear error.
9. **Orphans.** A removed service stays advertised forever (retained `$meta`). Each runtime keeps a retained list of the services it runs; at startup it clears `$meta` and `$status` of those that are gone, and keeps their state.
   - **The list is now written as soon as each service starts.** It used to be written only 5 s after start, so a runtime killed earlier (every scale-test run) left 50 services advertised that nobody would ever clear. The types file exposed it.
   - **It also keeps the previous run's entries until they are cleaned.**
   - **A runtime only clears services whose `$meta` still names it,** since another runtime may have taken one over.
10. **A retained `online` outlives its runtime.** A test waited for `online`, got the one left by an interrupted earlier run, and called a service that was not listening yet: the command was lost. Now a clean stop (SIGTERM, Ctrl-C) marks every service `offline`, and a service says `online` only after it listens for commands. A `kill -9` still leaves `online`; then only the runtime's last will tells.
11. **The retain flag cannot tell new from old.** The bus subscribes with retain-as-published (so its cache stays exact), so live retained messages also arrive with `retain` set. To wait for a *new* message, ignore what arrives before `sync()` resolves (the tests' `waitFresh`).
12. **Tests left runtimes behind.** An interrupted test kept its runtime running on the same root, which answered every press twice. The tests now kill their child processes on exit, including errors and Ctrl-C.

## What the runtime guarantees (tested in memory: `test/unit/runtime.test.ts`)

Each line is a test with a fake clock and an in-memory broker; the same harness tests every service.

- **Start and connection.** It starts with the broker down (it waits for it), and reconnects. After a broker restart it says again that it is online.
  - A second runtime with the same id refuses to start.
  - A service another runtime runs is not started twice.
  - A service whose setup throws is stopped with `$status: error` and `$health`; the others run. A hot reload that fails keeps the previous version running.
- **Turns and commands.** One turn at a time per service, with a watchdog: a hung handler fails its turn after 30 s (or the command's declared `timeoutMs`), and the service goes on.
  - A → B → A along one call chain runs without deadlock (`x-chain`). `concurrent` commands don't wait for the queue.
  - A retained command is refused and cleared. A repeated correlation id runs once and gets the same answer.
  - Arguments are validated recursively against `$meta`, including nested objects and arrays, with no prototype keys.
  - A command knows who called it (`from`), and who asked first along the chain (`by`, `via`).
- **Time.** Durable timers survive `kill -9` and fire once when overdue.
  - A 30-day timer waits in steps instead of firing at once (`setTimeout`'s 24.8-day limit).
  - A failing timer is retried with backoff (5 s doubling to 5 min).
  - `schedules` are cron in local time, durable, and a missed run is caught up once.
  - A wall-clock jump (NTP after boot) re-arms timers.
- **Stopping** (a restart, reload, settings change or watchdog). The old instance is done once it stops:
  - A late answer in it (a hung request, a dead link) changes nothing: its state, store, timers, events and publishes are ignored, so it cannot overwrite the instance that follows.
  - Its HTTP requests in flight are cancelled, and its calls and new requests fail.
  - Its cleanups (`ctx.onStop`, last first, then `stop()`) are awaited before the new instance starts, at most 5 s in all (`stopDeadlineMs`). A cleanup that hangs is left behind and logged.
  - A crash (`kill -9`) runs no cleanup.
- **Watchdogs** (`test/unit/watchdog.test.ts`). A service declares what "working" means: a `check` the runtime runs every minute, outside the service's turns and with a timeout, and/or a `staleMs` its loop must `ctx.beat()` within.
  - After `failures` failed checks in a row (2 by default), or an overdue beat, the runtime restarts the service, or calls the watchdog's `recover()`.
  - At most once per `minRestartMs` (10 min by default). That limit is kept in `$store`, so it holds across a crash.
  - Each trip is a `watchdog` event (`name`, `reason`, `action`, `restarts`), for any service to act on (the owner's tells them on Telegram). The current state is in `$health.watchdogs` and the declarations are in `$meta.watchdogs`.
  - In use in the owner's services: a Telegram loop that stopped (messages left waiting, which was Node-RED's watchdog) and a HomeKit session down for 10 min (a last resort behind the link's own heartbeat and reconnect).
- **Settings.** Validated against their specs, kept across crashes, a change restarts the service (or calls `onSettings`), `null` puts back the default; a preset (`SETTINGS_FILE`, tests) is applied once.
- **Outside world.** `ctx.http`, `ctx.secret`, `ctx.env` and HTTP `routes` (webhooks) run in the service's turn, and tests replace them.
  - `DRY_RUN=1` computes everything and sends nothing outside the root: MQTT, non-GET HTTP, UDP, WebSocket.
- **Visibility.** `$health` (turns, failures, last error) and `$wiring` (what a service actually listened to, called, emitted and published) feed the studio and `ctl health`.

## MQTT as the only store: assessment

**What makes it worth it:**
- One source of truth that everything can already read: PaperGo, phones over wss, Go services, Node-RED during a migration.
- No database to run.
- Proven here: state and timers come back after `kill -9` in 0.3 s, and survive a broker restart.
- Services could move between processes or machines without migrating data.

**Costs and rules:**
- **Durability depends on the broker's autosave.** Mosquitto's default is every 1800 s, which is what the house broker uses now. A runtime crash loses nothing, because the broker holds the state in memory. But if the *broker* or the Pi dies hard, up to 30 min of changes are lost.
  - The POC saves on every change. That rewrites the whole `mosquitto.db` each time (400 KB in the house today), which is too much disk wear at a few changes per second.
  - A sensible setting is `autosave_interval` 30–60 s, accepting up to a minute's loss on a power cut.
- **Last value only, no history.** A history service (subscribes and writes to SQLite or files) would be a separate, optional service.
- **Everyone who can read the broker reads everything, `$store` included.** That calls for per-service ACLs (also to enforce "only the owner writes its state"), and secrets never go in state or store (use Docker secrets or env).
- **State and `$store` are two messages,** not one atomic write. A crash between them is possible, though harmless so far. If needed, they can merge into one document.
- **Keep payloads small (KBs).** Maps, pictures and recordings don't belong in MQTT.

## Not proven yet

- **Contract schemas** (`light`, `climate`…: common fields and commands), so code and UIs can work with "any light". Typed per service already works (see Types from $meta).
- **A household UI** (docs/ux-analysis.md). The studio is built, but it is for whoever writes the automations. Still open in the runtime:
  - a durable trace: the trace is in memory and only explains the latest state (the cause now does survive a durable timer, also across a restart);
  - honest liveness: a clean stop marks services `offline`, but after a `kill -9` a service's `$status` stays `online` (only `$runtime/<id>/status` tells);
  - structured reload results and a log topic per service: the studio reads the host's log lines today, so it only sees its own runtime's logs.
- ACLs on the broker. Commands can declare `access: "owner"`, but the broker does not enforce who may publish what.
- Everything that needs the real devices: the services are tested against fakes of their transports, not the real Telegram, HomeKit, TV, vacuums, gocalis or PaperGo.

Done since the first version: idempotent command ids (duplicates answered once), the web studio, several runtimes on one broker (a service runs in one, a second runtime with the same id refuses to start), the real Telegram transport, the assistant on the generated tools, and every Node-RED tab ported as services with tests.
