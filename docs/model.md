# The model

A service is one file that calls `defineService`. Everything it offers is on MQTT 5 under a root
(`home/` by default), so any client can discover and use it.

## Topics

| Topic | Retained | |
|---|---|---|
| `home/<id>/$meta` | yes | What the service is: kind, contracts it provides, commands with typed arguments, events, state types, settings, watchdogs |
| `home/<id>/state` | yes | Public state. Only the service writes it |
| `home/<id>/$store` | yes | Private memory: store fields, `$settings`, `$timers`, and `$outbox` (notices waiting to be sent again: `notify` with `durable`) |
| `home/<id>/cmd/<name>` | no | A command (request/response) |
| `home/<id>/event/<name>` | no | An event |
| `home/<id>/$status` | yes | `online` / `offline` / `error` |
| `home/<id>/$health` | yes | Turns, failures, last error, watchdogs |
| `home/<id>/$wiring` | yes | What it actually listened to, called, emitted and published while running |
| `home/<id>/$summary` | yes | One line for people about the state, from the spec's `summary` |
| `home/<id>/$log` | no | The service's own log lines (warnings and errors) |
| `home/$runtime/<rid>/reload` | yes | What the last hot reload did: which services, which errors |
| `home/$runtime/<rid>/status` | yes | The runtime's own status (its last will says `offline`) |

Devices, integrations, chats and the runtime itself are services too. A specialization is a
contract: a Zigbee2MQTT bulb is `device/<name>` and provides `light`; a chat provides `notifier`,
which `ctx.notify()` finds.

Message metadata (`x-id`, `x-cause`, `x-src`, `x-chain`) travels in MQTT 5 user properties, so
payloads stay plain JSON for any other client. Foreign topics: `ctx.on("mqtt:<topic>")`,
`ctx.mqtt$()` and `ctx.mqtt.publish()`.

## Commands

A command is an MQTT 5 request with a response topic and correlation data; the answer is
`{ ok: true, value }` or `{ ok: false, error }`. Arguments are validated against `$meta`
(recursively, unknown fields refused). A repeated correlation id runs once and gets the same
answer. A command knows who called it (`meta.from`) and who asked first (`meta.by`, `meta.via`,
passed as `ctx.call(id, cmd, args, { by, via })`); one marked `access: "owner"` is for the
administrator (chat services hide it from other users). A failed call throws a `CallError` with a
`code` (`timeout`, `not_running`, `refused`, `failed`, `stopped`) and the reason. An argument may
have a `default`. One declaration becomes:

- `home/porch/cmd/on` for anything on MQTT
- `ctl call porch on minutes=5`
- a form in the studio
- an LLM tool (`toolsFromMeta` in `runtime/tools.ts`; `ctl tools` prints them). A command's `kind`
  (`action`, `query`, `config`, `internal`) says which surfaces offer it
- a chat command, if your chat service passes commands on
- an HTTP route, with `route: "POST /hooks/x"` on the command

## Settings

Configuration (addresses, chat ids, durations, feature switches) is declared in `settings`, typed,
with a default and a doc, and read as `ctx.settings`. The runtime adds a `settings` command (studio,
`ctl call x settings k=v`, a chat), keeps values in `$store.$settings`, validates them, and restarts
the service when one changes (or calls `onSettings`). A setting marked `live: true` changes
`ctx.settings` in place, with no restart: tuning (durations, thresholds) belongs there, not in a
`config` command over the store. A service with `onSettings` handles every change itself; for a
setting that needs a fresh start beside live ones, it calls `ctx.restart()`. Formats `time` ("HH:MM"), `datetime` and `url` (normalised), and a
`pattern`, are checked; `validateSettings(settings)` refuses a combination with a reason; a setting
with `fromHome` falls back to the house's value in `home`. `null` puts back the default;
`SETTINGS_FILE` seeds settings nobody has set yet.

`requires: { settings: ["host"], secrets: ["TOKEN"] }` keeps a service idle without them: its
`setup` does not run, `state.error` says what is missing, its commands are refused with the
reason, and `$meta` lists the secrets it needs.

## Secrets

Tokens and keys: `ctx.secret("NAME")`, never settings, state, store, `$meta` or logs, because
anyone on the broker reads those. Looked up in order: the environment variable `NAME`, the file named
by `NAME_FILE`, then `$SECRETS_DIR/NAME` (`SECRETS_DIR` defaults to systemd's
`CREDENTIALS_DIRECTORY`; in the container it is `/run/secrets`). Missing: `undefined`; the service
decides whether it can run without it.

## Timers and schedules

- `timers: { off(ctx, data) {…} }` with `ctx.timer("off").in(ms)` / `.at(time)` / `.cancel()`:
  durable (kept in `$store`), they survive a restart and fire once if overdue. Setting the same name
  again moves it. A handler that throws is retried after 5 s, doubling to 5 min. With a key,
  `ctx.timer("remind", noticeId)` is one timer per key; the handler gets the key.
- A timer that says when it is due: `timers: { remind: { due: (ctx) => time | null, run(ctx) {…} } }`.
  After every turn the runtime asks `due()` and arms, moves or cancels the timer to match, so no
  handler has to re-arm it when what it depends on changes (a door opened, somebody seen). `run`
  should change what `due()` answers: the time it fired for is not armed again (a restart may run
  it once more for it). It is never armed by hand (`ctx.timer(name).at()` throws); `due()` runs
  after every turn, so keep it cheap.
- `schedules: { nightly: { cron: "10 3 * * *", run(ctx) {…} } }`: cron in local time (`TZ`),
  durable, a missed run caught up once.
- RxJS timers and `ctx.every` are in memory: use them to *recognise* things (debounce, "lasts 1 s"),
  never for something that must *happen* later.
- `wakeAt(ctx, "tick", [t1, t2, null])` (`integrations/lib/holds.ts`) sets one durable timer at the
  earliest of several deadlines, or cancels it when none is left. It serves holds, and anything with
  several deadlines; `integrations/lib/time.ts` adds `nextAt("06:30")`, `inWindow(from, to)`,
  `windowEdge`, `since(store, key, condition)` ("has lasted N minutes", across restarts) and
  `hhmm(at)` / `hhmmss(at)` (the local clock of a moment: ms, a Date or an ISO string).

## Holds

When several rules drive one thing, none of them schedules an "off". Each holds a reason until a
time; one decision looks at every reason that still holds and acts only when the outcome changes;
one durable timer wakes the service at the next end. Helpers: `integrations/lib/holds.ts` (`hold`,
`release`, `active`, `first`, `until`, `wakeAt`); an example: the `porch` service in
`integrations/lib/holds.test.ts`.

## Work outside the turn

A turn should be short. What waits on the outside world runs beside it, and brings its result back
into a turn of its own:

| | |
|---|---|
| `ctx.background(work, then)` | `work` outside the turn; `then` gets `{ ok, value }` or `{ ok: false, error }` in a turn, not if the service stopped |
| `ctx.sleep(ms)` | a pause outside the turn; `false` if the service stopped |
| `ctx.loop(name, { every, work, run, backoff, beat, failed })` | a poll loop: rounds never overlap, `work` outside the turn, `run` in it, `failed(error, n)` in it after a failure, backoff (at least an error's `retryAfterMs`), a watchdog beat (`beatAlways`: failed rounds too), `.now()` to refresh |
| `ctx.link(name, { connect, watch, check, close, up, down, quiet })` | a connection kept up: reconnect with backoff (`.now()` tries at once, after a wake-up), `connected` and `error` in state, expected failures (`quiet`) logged without warnings, closed politely on stop, down in a dry run |
| `ctx.until(id, predicate, ms)` | waits for another service's state, without holding the turn |
| `ctx.signal`, `ctx.alive` | an `AbortSignal` and a flag for the service's end |
| `ctx.udp()`, `ctx.ws(url)`, `ctx.http.request(url, { as: "stream", insecure })` | transports the runtime closes on stop, blocks in a dry run, and the harness fakes (`t.net`) |

`integrations/lib/turns.ts` is a thin layer over these for older code.

## The service's own memory and types

- `local: () => ({ sockets: [] })` in the spec: `ctx.local`, fresh on each start, typed, never on
  the broker. It replaces a `WeakMap` keyed by `ctx`.
- `volatile: { connected: false }`: state fields that only hold while the service runs, reset when it
  stops and when it starts after a crash.
- `storeVersion: 2` with `migrate(store, from)`: an older retained store is migrated once, at start.
- `alwaysPublish: true`: every `setState` is sent, also an equal one (a device mirror, where a
  report is news). Otherwise an equal patch sends nothing, and a store changed in place is saved at
  the end of the turn.
- `changes: ["state"]`: each change of those fields is a `changed { field, value, before }` event.
- `summary: (s) => s.on ? "On" : "Off"`: `$summary`, one line for people.
- `CtxOf<typeof service>` types a helper's `ctx` like the service's own.

## Files and addresses

`ctx.blob(buffer, { type, ttlMs })` serves a file (a snapshot, a clip) on the runtime's HTTP server
for a while and answers its URL; `ctx.url(path, { public })` is an address on that server, local or
`PUBLIC_URL`'s. A route may be `{ body, query, maxBytes, run }`: the body and query are validated, and a body over
`maxBytes` (1 MB) is refused with 413 before it is read.

## People

`ctx.notify(text, { to: "owner" | "house" | chatId, buttons, photo, silent, durable })` reaches
every notifier that takes that audience and answers where it went; `ctx.notices.edit(sent, { text })`
and `ctx.notices.delete(sent)` change it later, and `ctx.notices.answer(press, text)` answers a
pressed button through the chat it came from. What only one notifier takes goes in `per`, by its
service id, so one call still reaches them all: `per: { push: { kind: "alarm", open: "/camera" } }`.
With `durable`, a notice that fails waits in `$outbox` and is tried again, across restarts (only
through the notifiers that failed).

`integrations/lib/alerts.ts` tells once, reminds, respects quiet hours, tries a refused telling
(or reminder) again a minute later (`retryMs`), and says when it is over. Things that can all go
at once (every battery, the devices of a bridge that fell over) are a `group`: one record of
alerts, one notice with a title and a line per alert that is active (also one that waits for the
quiet hours to end), edited as they come and go. An edit makes no sound, so an alert raised more
than `freshMs` (10 min) after the notice, and a reminder, replace it with a new one; a notice the
notifier no longer lets change is replaced by a silent one. The group is said to be over when no
alert is left. `home` keeps the house's facts: people, the owner, quiet hours, who is at home,
shared addresses.

## Looking back

The `trace` service (`integrations/trace.ts`) remembers the house's messages with their causes.
`ctl why porch` follows the last state back to what caused it; `ctl why porch --at 03:10` says how
it was then; `ctl trace porch --from 03:00 --to 03:10` lists a span of time (its commands `why` and
`query`).

- A cause is the `x-cause` a message carries. A durable timer keeps the id of what armed it, so
  what it does days later still leads back there.
- A device does not say what its report answers. A report that follows an order to the same device
  (`<topic>/set`, `<topic>/get`) within 10 s is taken as its answer, and marked as a guess.
- With `DATA_DIR` (the image sets `/app/data`) the messages are also written to files by the hour,
  every 5 s: the trace outlives a restart and a crash, as far back as its settings `keepDays` (7)
  and `maxMb` (100) allow. Without it, or in a dry run, it keeps the last 5,000 in memory. The
  files are for their owner only (states, settings and addresses are in them). A retained message
  made while the trace was not listening is written when the trace next sees it, with the time it
  was made.
- `integrations/lib/journal.ts` is the helper underneath (append, read by time, prune): for a
  service of your own that keeps a history. A test swaps its files:
  `t.swap(journal, "files", memoryFiles())`.

## Devices a service provides

`ctx.provide(spec)` starts a child service (a device of an integration), stopped with its parent.
`ctx.provideAll(specs)` takes the whole list (a bridge's devices, a setting with one entry per
camera): new children start, running ones stay, the ones no longer listed (also from before a
restart) stop being advertised, and one that fails is reported and tried again by the next call.
`ctx.unprovide(id)` stops one for good. An id that already runs is not provided twice, and a child
whose description changed (a title) starts again. A second device of a kind is one more entry in a
list.

## Contracts

`provides: ["light"]` is checked at start against the contract in `runtime/contracts.ts`
(`notifier`, `chat`, `device`, `light`): a service that lacks a required command or state field
does not start, with the reason. `Providing<"light">` types the ids of every service that provides
it. `integrations/lib/drive.ts` drives devices: an order confirmed from the device's state,
retried, and reported; "switch off only what it switched on"; leases lent to another service.

## Watchdogs

```ts
watchdogs: {
  session: { doc: "The link is up", check: (ctx) => ctx.state.connected || "down", failures: 3 },
  loop:    { doc: "The poll loop runs", staleMs: 120_000 },   // the loop calls ctx.beat("loop")
}
```

A `check` returns `true` or the reason as text; it runs every `everyMs` (60 s), outside the
service's turns, with a timeout. After `failures` failed checks in a row (2), or an overdue beat,
the runtime restarts the service, or calls `recover()`, at most once per `minRestartMs` (10 min,
kept across crashes). Each trip is a `watchdog` event (`name`, `reason`, `action`, `restarts`); the
current state is in `$health.watchdogs`. Tests: `test/unit/watchdog.test.ts`.

## Streams

Inputs are RxJS streams, acted on with `ctx.react` (runs in the service's turn, with the right
cause, only while the service runs):

| | |
|---|---|
| `ctx.state$("sun")` | another service's state: the current one first, then each change |
| `ctx.states$("device/+")` | several services' state: `{ id, state }` |
| `ctx.event$("doorbell", "press")` | an event's payload |
| `ctx.mqtt$("zigbee2mqtt/porch-motion")` | any topic: `{ topic, payload, text }` |
| `ctx.on(…)`, `ctx.watch(…)` | the simple forms, built on the same streams |
| `ctx.watch("device/door", fn, { fields: ["contact"], changesOnly: true })` | only when one of those fields changed (per id): a device's report with nothing new for them (link quality, the same detection again) does not call `fn`; with `changesOnly` the current state is what the first change is measured against, so the replay at a start is no change either |

Import operators from `runtime/rx.ts` (RxJS's single-file build, much lighter). Streams are cold:
`share()` one used twice. A stream that throws is logged and subscribed again.

## Types

Every `$meta` carries schemas (`runtime/schema.ts`): state fields (inferred from defaults, corrected
by `types`), device state from Zigbee2MQTT exposes, event payloads, command `args` and `returns`.
`gen-types` (or a runtime with `TYPES_OUT`, or `ctl types`) turns them into `<dir>/services.d.ts`, so
`ctx.call("device/porch-light", "toggle")`, a wrong enum, an unknown argument or a state typo are
compile errors (`test/types-check.ts` keeps them so). Inside a service, `defineService` types its
own state, store, events, settings, `local` and command arguments without generation; a call's
result is typed from the target's `returns`; `CtxOf<typeof service>` types helpers, and
`Providing<"light">` the services of a contract. In tests, typed results are opt-in:
`declare module "nodematron/runtime/testing.ts" { interface HarnessConfig { typed: true } }`.
