# Working on this repo (people and coding agents)

Home automations as plain TypeScript services on MQTT 5. Each automation or integration is one file
in a services directory, tested by `<dir>/<name>.test.ts` in memory with a fake clock. The model:
[docs/model.md](docs/model.md). The day-to-day loop: [DEVELOPER.md](DEVELOPER.md). Running it:
[docs/getting-started.md](docs/getting-started.md).

## Where things are

| Directory | What |
|---|---|
| `runtime/`, `studio/`, `tools/`, `test/` | The framework: runtime, test harness, studio, `ctl`, `gen-types` |
| `integrations/` (+ `lib/`) | Built-in services `sun`, `home`, `trace`, `z2m`; helpers `lib/holds.ts` (reasons with an end), `lib/drive.ts` (orders, ownership, leases), `lib/alerts.ts`, `lib/chat.ts`, `lib/time.ts`, `lib/keep.ts`, `lib/journal.ts` (a log on disk, read by time) |
| `starter/` | A small services directory to copy (in English: it is for anyone) |
| `services/` | The user's: not in git, mounted at `/app/services` in the container |

A services directory can be anywhere. Its files import the framework by its package name:
`"nodematron"` (the API, `runtime/host.ts`) and `"nodematron/<path>"` (any file of the framework:
`nodematron/runtime/testing.ts`, `nodematron/integrations/lib/holds.ts`). The runtime, the tests and
the tools always use the framework that runs them (`runtime/pin.ts`); a `nodematron` in the
directory's `node_modules` is only for an editor's types. It runs a built-in through a one-line
file: `export { default } from "nodematron/integrations/sun.ts";`. It has its own `package.json`
and `node_modules/`, its generated types (`services.d.ts`) and its `tsconfig.json`; no links into
the framework. (Older files that import `../runtime/host.ts` still run in the container and in a
checkout's `services/`.) Work on
automations in a services directory and on reusable services in `integrations/`. Never put anyone's
values (addresses, chat ids) in `integrations/` or `starter/`: they are settings.

## Loop

```sh
npm run setup                              # once: Bun 1.4.5 in .tools/, node_modules/, services/
npm test                                   # every test, in memory (filter: npm test -- sun)
npm run fix                                # format, lint and sort imports (Biome); CI runs lint
npm run typecheck                          # the framework and the starter
npm run types:test                         # test/services.d.ts, if you changed a built-in's $meta
npm run types && npx tsc -p services       # a services directory's types
npm run check -- services                  # a services directory as a whole: review, types, tests
```

**Safety:** never point development at a real broker or at real devices, chats, TVs or APIs. Use
the in-memory harness, or the dev broker (`npm run broker`, `127.0.0.1:18830`) with `npm run dev`
or `npm run dev:start` (`ROOT=dev`, `DRY_RUN=1`). Never put secrets in code, state, store, `$meta`,
tests or logs: `ctx.secret("NAME")`.

## A service

```ts
import { defineService } from "nodematron";
export default defineService({
  id: "porch", kind: "automation", title: "Porch light", doc: "What it does, for people.",
  state: { on: false },                 // public, retained; only this service writes it
  store: { onSince: 0 },                // private, retained: memory between restarts
  local: () => ({ presses: 0 }),        // memory per running instance: ctx.local, never on the broker
  settings: {                           // ctx.settings.light; live: changes apply without a restart
    light: { type: "string", default: "device/porch-light", doc: "…" },
    seconds: { type: "number", default: 300, min: 1, live: true, doc: "…" },
  },
  requires: { secrets: ["TOKEN"] },     // without them: idle, state.error says why, commands refused
  types: { /* specs for state fields whose default says too little (null, {}, []) */ },
  events: { switched: { doc: "…", payload: { on: { type: "boolean" } } } },
  commands: { on: { doc: "…", args: { minutes: { type: "number", default: 5 } }, run(ctx, { minutes }, meta) { … } } },  // meta.from, meta.by
  timers: { off(ctx, data) { … } },     // durable: ctx.timer("off").in(ms) survives restarts
  schedules: { nightly: { cron: "10 3 * * *", run(ctx) { … } } },   // local time, durable, caught up once
  watchdogs: { session: { doc: "…", check: (ctx) => ctx.state.connected || "down", failures: 10 } },
  routes: { "POST /hooks/build": (ctx, req) => ({ status: 204 }) },  // HTTP on the runtime's server
  setup(ctx) { ctx.on("doorbell/event/press", () => …); ctx.watch("sun", (s) => …); },
});
```

Rules (the studio draws services from their code, and tests depend on them):

- **Declare, don't hide.** Inputs in `setup` with literal ids (`ctx.on("doorbell/event/press")`,
  `ctx.watch("device/porch-light")`, `ctx.mqtt$("zigbee2mqtt/porch-motion")`); outputs through
  `ctx.call`, `ctx.emit`, `ctx.mqtt.publish`, `ctx.notify`. Constants at the top.
- **No module-level mutable state.** What must survive goes in `state` or `store`; per-instance
  memory goes in `local` (see `integrations/sun.ts`). A helper takes `ctx: CtxOf<typeof service>`.
  A store whose shape changes gets `storeVersion` and `migrate`.
- **Time.** RxJS timers only to *recognise* things (debounce, "lasts 1 s"); anything that must
  *happen* later is a durable `ctx.timer` (by key: `ctx.timer("remind", id)`) or a `schedules`
  entry; when the time follows from state (an hour after the door opened, a minute after the last
  detection), declare it: `timers: { remind: { due: (ctx) => time | null, run } }`, armed by the
  runtime after every turn, instead of re-arming it in each handler. Use `Date.now()` / `new Date()`: the fake clock drives them in tests. Windows and times of
  day: `integrations/lib/time.ts` (`inWindow`, `nextAt`, `since`, `hhmm`).
- **Watch what matters.** A device reports often (link quality, the same detection again):
  `ctx.watch("device/door", fn, { fields: ["contact"], changesOnly: true })` calls `fn` only when
  those fields change, and not for the replay at a start. A chat user's name: `personName(from)`
  (`integrations/lib/chat.ts`).
- **Keep turns short.** What waits on the outside world runs beside the turn: `ctx.background(work,
  then)`, `ctx.sleep`, `ctx.until(id, predicate, ms)`, and a poll is `ctx.loop(name, { every, work,
  run })`, never a hand-made loop with an in-flight flag.
- **Hold a reason until a time; never schedule an "off".** When several rules drive one thing, a
  rule that says "on now, off in 5 min" fights the others: the last timer wins. Each rule holds a
  reason with an end (`hold(store, "doorbellUntil", t)`); one decision looks at what holds
  (`first`/`active`/`until`) and acts only when it changes; one durable timer wakes the service at
  the next end (`wakeAt`). Helpers: `integrations/lib/holds.ts`; example: the `porch` service in
  `integrations/lib/holds.test.ts`. Switch off only what the service switched on: orders that are
  confirmed, manual orders and leases are in `integrations/lib/drive.ts`.
- **Configuration is settings.** Hosts, addresses, chat ids, URLs, feature switches, and tuning
  (durations, thresholds): declare them in `settings` (typed, documented, with a default; `format:
  "time" | "url" | "datetime"`, `pattern`, `validateSettings` for rules across fields) and read
  `ctx.settings`. The runtime adds a `settings` command and restarts the service on a change (or
  calls `onSettings`); `live: true` changes it in place, no restart. Never a `config` command over
  the store. The house's facts (people, owner, quiet hours, shared addresses) are in `home`:
  `fromHome: "quiet.from"` instead of a copy. Not environment variables (those are the process's:
  broker, port, dry run). Secrets are neither: `ctx.secret("NAME")`, because settings are readable
  by anyone on the broker.
- **The outside world only through ctx:** `ctx.http.request(url, { json, form, bearer, as,
  insecure })`, `ctx.udp()`, `ctx.ws(url)`, `ctx.secret()`, `ctx.mqtt.publish()`, `ctx.notify()`.
  Tests replace them (`t.http`, `t.net`); a dry run blocks them (a GET, or a request marked `read:
  true`, still goes). A connection is `ctx.link(name, { connect, watch, check, close })`: it
  reconnects with backoff and keeps `connected` and `error` in state. Other transports (HomeKit) go
  in `<dir>/lib/<name>.ts` behind a small interface the test swaps with `t.swap(io, fake)`.
  A file for another program (a snapshot) is `ctx.blob(buffer)`, which answers its URL.
- **A link that can hang gets a watchdog**, not a hand-made `every`: a `check` (true, or the reason
  as text) and/or `staleMs` with `ctx.beat(name)`. Fast mending (reconnect, heartbeats) stays in the
  link. A check returns true when there is nothing to watch (no settings, a dry run). See
  `test/unit/watchdog.test.ts`.
- **What a service opens, it closes in `ctx.onStop`**: politely, then for good after a short grace
  period. The runtime awaits it (5 s at most) before the next instance starts. Streams from `ctx` and
  `ctx.http` requests end by themselves; a stopped `ctx` writes nothing.
- **Start without settings, secrets or network**: `requires: { settings, secrets }` keeps the
  service idle with the reason. Tests, type generation, dry runs and new installs start everything.
- **People.** `ctx.notify(text, { to: "owner", buttons, durable, per })` (`per`: what only one
  notifier takes, so one call reaches them all); `ctx.notices.edit`/`delete`/`answer`; alerts that
  remind and clear, one notice for a family of them (`group`): `integrations/lib/alerts.ts`; what
  people type and press are the chat service's `command`, `message` and `callback` events
  (`ctx.on("telegram/event/callback", …)`).
- **The only disk is a journal.** State, store and timers stay on the broker. What does not fit a
  retained message and must outlive a restart (a trace, a history) is lines in files by the hour:
  `integrations/lib/journal.ts`, under `ctx.env("DATA_DIR")`, in memory without one and in a dry
  run. A test swaps its files: `t.swap(journal, "files", memoryFiles())`.
- **Foreign MQTT contracts** (another system's `x/cmd` → `x/state`) are kept by the service that
  owns the feature, through `ctx.on("mqtt:x/cmd")` and `ctx.mqtt.publish("x/state", …, { retain:
  true })`, behind a `compatTopics` setting (off by default), so the runtime can shadow the old
  system without answering twice.
- Helpers shared by several services go in `<dir>/lib/`. Files named `_x.ts` or `x.test.ts` are not
  services.
- English for code, docs and framework strings.
- **Style is Biome's** (`biome.jsonc`: 2 spaces, double quotes, semicolons, 100 columns, sorted
  imports), for the framework and a services directory alike. Run `npm run fix` before a commit;
  don't hand-format, and don't turn a rule off in a file without a comment saying why.

## Tests

The harness is `runtime/testing.ts`; everything it offers, in one test:

```ts
import { test, harness, assert } from "nodematron/runtime/testing.ts";
import porch from "./porch.ts";

test("the doorbell lights the porch at night, off 5 min later", async () => {
  const t = await harness({ at: "2026-12-02T21:00:00+01:00", settings: { porch: { compatTopics: true } }, secrets: { TOKEN: "t" } });
  const bulb = await t.device("porch-light", { state: "OFF" });    // fake device/porch-light: `set` recorded and echoed
  const chat = await t.notifier();                                  // a stand-in notifier (id "telegram"): calls recorded
  await t.fake({ id: "sun", state: { dark: true } });              // any stand-in service (commands: { x: (args) => value })
  t.http.on("POST", "api.example.com", { ok: true });             // fake HTTP (unanswered requests throw)
  await t.start(porch);
  await t.emit("doorbell", "press");                                // an event as if doorbell emitted it
  await t.publish("zigbee2mqtt/porch-motion", { occupancy: true }); // a foreign MQTT message
  assert.equal(bulb.lastSet().state, "ON");
  await t.advance("5m");                                            // virtual time: timers, debounces, schedules
  assert.equal(bulb.lastSet().state, "OFF");
  await t.restart({ downFor: "2m" });                               // kill -9 and back: retained state + durable timers
  assert.equal(await t.call("porch", "on", { minutes: 1 }), …);    // a command, validated like the real one
  await t.settings("porch", { compatTopics: false });               // returns once the new instance runs
  t.state("porch"); t.store("porch"); t.events("porch", "switched"); t.messages("x/state"); chat.calls;
});
```

Also: `harness({ dryRun: true, store, home })`, `t.swap(io, fake)` (undone at the end), `t.net`
(fake UDP and WebSocket), `t.until(predicate)`, `t.stop`/`t.reload`/`t.meta`/`t.health`,
`t.mqtt.on(filter, reply)`, `t.http.sequence`/`remove`, `device.silent()`, and a chat stand-in
that fails (every call, or the ones a function picks: `chat.failing((a) => a.chat === "owner")`),
waits and takes presses (`chat.delay(ms)`, `chat.press(data)`, `chat.command("/x")`). Every fake records its calls: `chat.of("send")`, `chat.order()`, `chat.since(chat.mark())`.

Test every rule: the behaviour, its edge cases, and the restart case. Test names say what happens,
in plain words. Debugging a failure: [DEVELOPER.md](DEVELOPER.md#read-a-failing-test).

## Contracts between services

The commands, events and state a services directory's services offer one another (a notifier, a
light, a TV) are documented in that directory's own `AGENTS.md`. Fake them in tests (`t.fake`,
`t.notifier`, `t.device`).

## The runtime

Change it only with tests in `test/unit/runtime.test.ts`. `runtime/bus.ts` MQTT; `instance.ts` one
running service; `host.ts` the API types and the Host; `schema.ts` specs and validation; `cron.ts`;
`http.ts`; `secrets.ts`; `server.ts` HTTP; `memory-broker.ts`, `fake-clock.ts`, `testing.ts` the
harness; `main.ts` the process (env vars at its top). A broker with a login: `BROKER_USERNAME` and
the secret `BROKER_PASSWORD`, for the runtime, `ctl` and the tools alike. Guarantees:
[docs/runtime.md](docs/runtime.md).
