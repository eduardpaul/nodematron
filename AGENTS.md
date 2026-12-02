# Working on this repo (people and agents)

Home automations as plain TypeScript services on MQTT 5: a Node-RED replacement. Each automation
or integration is one file in a services directory, tested by `<dir>/<name>.test.ts` in memory
with a fake clock. Read `README.md` for the model (state, commands, events, `$meta`).
The day-to-day loop (run one test, read a failure, run live, inspect with `ctl`, debug): `DEVELOPER.md`.
New here, or running it in Docker: `docs/getting-started.md`.

## Where things are

| Directory | What | Whose |
|---|---|---|
| `runtime/`, `studio/`, `tools/`, `test/` | The framework: runtime, test harness, studio, `ctl`, `gen-types` | the framework |
| `integrations/` (+ `lib/`) | Built-in services: `sun`, `home`, `trace`, `z2m`; helpers any service can use: `lib/holds.ts` (reasons with an end), `lib/turns.ts` (work that outlives a turn) | the framework |
| `starter/` | A small services directory to copy: `cp -r starter services` | the framework |
| `services/` | Yours: not in git (`.gitignore`), mounted at `/app/services` in the container. For the owner it is a link to their compose data folder | you |

The owner's automations (ports of their Node-RED flows: `luz`, `calefaccion`, `casa`, `alfred`…)
and product integrations (Telegram, HomeKit, a TV, voice…) are not in this repo: they live in their
own services directory, next to their compose file. Yours go in yours, or come as npm packages in
its `package.json`.

A services directory sits at the repo's top level, so its files import the framework as
`../runtime/host.ts` and integrations as `../integrations/x.ts`, the same in a checkout and in the
container. It runs an integration through a one-line file: `export { default } from "../integrations/sun.ts";`
(see `starter/sun.ts`). Its own npm packages: its `package.json` and `node_modules/`. Its generated
types: `<dir>/services.d.ts`; its TypeScript program: `<dir>/tsconfig.json`. Work on automations in
a services directory, on reusable services in `integrations/`, and never put the owner's values
(addresses, chat ids) in `integrations/` or `starter/`: they are settings.

## Loop

```sh
.tools/bun test/run.ts            # every test, in memory, fake clock (the framework's ~200 in ~4 s, then services/'s). Filter: .tools/bun test/run.ts sun
npx tsc -p .                      # types: the framework (runtime, integrations, sim, studio, tools, test)
npm run types:test                # test/services.d.ts from test/types/ (run it if you changed an integration's $meta; no broker)
npx tsc -p starter                # the starter
npm run types && npx tsc -p services   # yours: services/services.d.ts from your services' code, then their types
.tools/bun test/e2e.ts            # the real thing on the POC broker (127.0.0.1:18830), ~40 s, on a copy of services/ (E2E_SERVICES)
```

`.tools/bun` (Bun 1.4.5) and `node_modules/` come from `tools/setup.sh`.

Never connect anything to the house broker or to real devices, Telegram, TVs, vacuums or APIs
while developing: tests use the harness, the POC broker is `127.0.0.1:18830`. Never put secrets
in code, state, store, `$meta`, tests or logs: `ctx.secret("NAME")`.

## A service

```ts
import { defineService } from "../runtime/host.ts";
export default defineService({
  id: "entrada", kind: "automation", title: "Luz de la entrada", doc: "What it does, for people.",
  state: { on: false },                 // public, retained; only this service writes it
  store: { seconds: 300 },              // private, retained: memory between restarts
  settings: { bulb: { type: "string", default: "device/luz-entrada", doc: "…" } },  // the house's configuration: ctx.settings.bulb
  types: { /* specs for state fields whose default says too little (null, {}, []) */ },
  events: { switched: { doc: "…", payload: { on: { type: "boolean" } } } },
  commands: { config: { doc: "…", args: { seconds: { type: "number", min: 1, required: true } }, run(ctx, { seconds }) { ctx.setStore({ seconds }); } } },
  timers: { off(ctx, data) { … } },     // durable: ctx.timer("off").in(ms) survives restarts
  schedules: { nightly: { cron: "10 3 * * *", run(ctx) { … } } },   // local time, durable, caught up once
  watchdogs: { session: { doc: "…", check: (ctx) => ctx.state.connected || "caída", failures: 10 } },  // restarts it
  routes: { "POST /hooks/diun": (ctx, req) => ({ status: 204 }) },   // HTTP on the runtime's server
  setup(ctx) { ctx.on("doorbell/event/press", () => …); ctx.watch("sun", (s) => …); },
});
```

Rules that keep services correct and readable (the studio draws them from the code):
- **Declare, don't hide.** Inputs in `setup` with literal ids (`ctx.on("doorbell/event/press")`,
  `ctx.watch("device/luz-entrada")`, `ctx.mqtt$("zigbee2mqtt/x")`), outputs with `ctx.call`,
  `ctx.emit`, `ctx.mqtt.publish`, `ctx.notify`. Constants at the top (`const BULB = "device/luz-entrada"`).
- **No module-level mutable state.** Everything that must survive goes in `state`/`store`; what is
  per running instance and in memory goes in a `WeakMap` keyed by `ctx` (see `integrations/sun.ts`).
- **Time:** RxJS timers only to *recognise* things (debounce, "lasts 1 s"); anything that must
  *happen* later is a durable `ctx.timer` or a `schedules` entry. Use `Date.now()` / `new Date()`
  (the fake clock drives them in tests).
- **Never schedule an "off"; hold a reason until a time, and decide again.** When several rules
  drive one thing (a light: the doorbell, motion, a sensor, a manual order), a rule that says "on
  now, off in 5 min" fights the others: the last timer wins, and a visitor still at the door is left
  in the dark. Instead each rule holds a reason with an end (`hold(store, "doorbellUntil", t)`), one
  decision looks at everything that holds (`first`/`active`/`until`) and acts only when it changes,
  and one durable timer wakes the service at the next end (`wakeAt`), where the end of one reason
  switches nothing while another holds. Helpers: `integrations/lib/holds.ts`; an example: the
  `porch` service in `integrations/lib/holds.test.ts`. Switch off only what the service switched on itself.
- **Configuration is settings, set in the app.** Hosts, addresses, chat ids, URLs, feature switches:
  declare them in `settings` (typed, with a `doc` and a default) and read `ctx.settings`. The runtime
  adds an owner-only `settings` command (studio, `/x settings` in the owner's chat, `ctl call x
  settings`), keeps them in `$store.$settings`, and restarts the service when one changes (or calls
  `onSettings`). Not environment variables: those are the runtime process's (broker, port, dry run);
  `SETTINGS_FILE` only seeds settings nobody has set yet. Secrets (tokens, keys) are neither:
  `ctx.secret("NAME")`, because settings are readable by anyone on the broker.
- **Outside world only through ctx:** `ctx.http.request(url, { json, form, bearer, as })`,
  `ctx.secret()`, `ctx.mqtt.publish()`. Tests replace them; a dry run blocks them.
  Exotic transports (UDP, WebSocket, HomeKit) go in `<dir>/lib/<name>.ts` behind a small
  interface the service gets from a factory you can swap in tests (e.g. `export const io = { connect }`).
- **A link that can hang gets a watchdog, not a hand-made `every`.** Declare `watchdogs`: a `check`
  (true, or the reason as text; run every minute outside the service's turns, with a timeout) and/or
  `staleMs` with `ctx.beat(name)` in the loop. The runtime restarts the service (or calls `recover`)
  at most once per `minRestartMs`, publishes the `watchdog` event and shows it in `$health.watchdogs`.
  The fast mending (reconnect in 5 s, heartbeats) stays in the link; the watchdog is the last resort.
  A check returns true when there is nothing to watch (no settings, a dry run, bridging).
  See `test/unit/watchdog.test.ts`.
- **What a service opens, it closes in `ctx.onStop`** (sockets, sessions, child processes): politely
  (a close, a goodbye), then for good if it has not closed after a short grace period (destroy, kill).
  The runtime awaits it before the restarted instance starts (5 s at most; `test/unit/runtime.test.ts`). Streams from `ctx.*$` and `react` end by themselves; HTTP through
  `ctx.http` is cancelled by itself. Once stopped, the old `ctx` writes nothing, so a late answer is
  harmless; a cleanup cannot change state either.
- **A service must start without its settings, secrets or network** (log a warning, stay idle, set a
  `state.error`): tests, types generation, dry runs and a new install start everything.
- **Foreign MQTT contracts** (PaperGo's `luz/cmd` → `luz/state`, …) are kept by the service that owns
  the feature, through `ctx.on("mqtt:luz/cmd")` + `ctx.mqtt.publish("luz/state", …, { retain: true })`,
  and are switched on by a `compatTopics` setting (off by default), so the runtime can shadow
  Node-RED without answering twice.
- Helpers shared by several services: `<dir>/lib/` (not loaded as services). Files named
  `_x.ts` or `x.test.ts` are not services either.
- Spanish for what people read in `integrations/` and the owner's automations (messages, titles),
  English for code and docs, like the rest. `starter/` is in English: it is for anyone.

## Tests (`runtime/testing.ts`)

```ts
import { test, harness, assert } from "../runtime/testing.ts";
import luz from "./luz.ts";

test("the doorbell lights the entrance at night, off 5 min later", async () => {
  const t = await harness({ at: "2026-12-02T21:00:00+01:00", settings: { luz: { compatTopics: true } }, secrets: { TOKEN: "t" } });
  const bulb = await t.device("luz-entrada", { state: "OFF" });   // fake device/luz-entrada: `set` recorded and echoed
  const chat = await t.notifier();                                  // a stand-in notifier (id "telegram"): calls recorded
  await t.fake({ id: "sun", state: { dark: true } });              // any stand-in service (commands: { x: (args) => value })
  t.http.on("POST", "api.telegram.org", { ok: true, result: {} }); // fake HTTP (unanswered requests throw)
  await t.start(luz);
  await t.emit("doorbell", "press");                                // an event as if doorbell emitted it
  await t.publish("zigbee2mqtt/x", { occupancy: true });            // a foreign MQTT message
  assert.equal(bulb.lastSet().state, "ON");
  await t.advance("5m");                                            // virtual time: timers, debounces, schedules
  assert.equal(bulb.lastSet().state, "OFF");
  await t.restart({ downFor: "2m" });                               // kill -9 and back: retained state + durable timers
  assert.equal(await t.call("luz", "config", { seconds: 60 }), …);  // a command, validated like the real one
  await t.call("luz", "settings", { compatTopics: false }); await t.advance("100ms");  // set in the app: restarts it
  t.state("luz"); t.store("luz"); t.events("luz", "switched"); t.messages("luz/state"); chat.calls;
});
```

Write a test for every rule you port: the behaviour, the edge cases the Node-RED code handled,
and the restart case. Test names say what the house does, in plain words.

## Contracts between services

The commands, events and state that a services directory's services offer one another (a notifier,
a light, a TV) are documented in that directory's own `AGENTS.md`. Fake them in tests
(`t.fake`, `t.notifier`, `t.device`).

## The runtime (only change it with tests in test/unit/runtime.test.ts)

`runtime/bus.ts` MQTT, `instance.ts` one running service, `host.ts` the API types and the Host,
`schema.ts` specs and validation, `cron.ts`, `http.ts`, `secrets.ts`, `server.ts` HTTP,
`memory-broker.ts` + `fake-clock.ts` + `testing.ts` the harness, `main.ts` the process
(env vars documented at its top). A broker that asks for a login: `BROKER_USERNAME` (environment)
and the secret `BROKER_PASSWORD` (`runtime/secrets.ts`), for the runtime, `ctl` and the tools alike
(all connect through `Bus.connect`; logs mask a password in the URL). Deploy: the Docker image
(`docker-compose.example.yml`, `docs/getting-started.md`) or `deploy/nodematron.service` (systemd).
