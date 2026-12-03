# The model

A service is one file that calls `defineService`. Everything it offers is on MQTT 5 under a root
(`home/` by default), so any client can discover and use it.

## Topics

| Topic | Retained | |
|---|---|---|
| `home/<id>/$meta` | yes | What the service is: kind, contracts it provides, commands with typed arguments, events, state types, settings, watchdogs |
| `home/<id>/state` | yes | Public state. Only the service writes it |
| `home/<id>/$store` | yes | Private memory: store fields, `$settings`, `$timers` |
| `home/<id>/cmd/<name>` | no | A command (request/response) |
| `home/<id>/event/<name>` | no | An event |
| `home/<id>/$status` | yes | `online` / `offline` / `error` |
| `home/<id>/$health` | yes | Turns, failures, last error, watchdogs |
| `home/<id>/$wiring` | yes | What it actually listened to, called, emitted and published while running |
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
answer. A command knows who called it (`from`) and who asked first (`by`, `via`); one marked
`access: "owner"` is for the administrator (chat services hide it from other users). One declaration becomes:

- `home/porch/cmd/config` for anything on MQTT
- `ctl call porch config seconds=60`
- a form in the studio
- an LLM tool (`ctl tools` prints the definitions)
- a chat command, if your chat service passes commands on

## Settings

Configuration (addresses, chat ids, durations, feature switches) is declared in `settings`, typed,
with a default and a doc, and read as `ctx.settings`. The runtime adds a `settings` command (studio,
`ctl call x settings k=v`, a chat), keeps values in `$store.$settings`, validates them, and restarts
the service when one changes (or calls `onSettings`). `null` puts back the default;
`SETTINGS_FILE` seeds settings nobody has set yet.

## Secrets

Tokens and keys: `ctx.secret("NAME")`, never settings, state, store, `$meta` or logs, because
anyone on the broker reads those. Looked up in order: the environment variable `NAME`, the file named
by `NAME_FILE`, then `$SECRETS_DIR/NAME` (`SECRETS_DIR` defaults to systemd's
`CREDENTIALS_DIRECTORY`; in the container it is `/run/secrets`). Missing: `undefined`; the service
decides whether it can run without it.

## Timers and schedules

- `timers: { off(ctx, data) {…} }` with `ctx.timer("off").in(ms)` / `.at(time)` / `.cancel()`:
  durable (kept in `$store`), they survive a restart and fire once if overdue. Setting the same name
  again moves it. A handler that throws is retried after 5 s, doubling to 5 min.
- `schedules: { nightly: { cron: "10 3 * * *", run(ctx) {…} } }`: cron in local time (`TZ`),
  durable, a missed run caught up once.
- RxJS timers and `ctx.every` are in memory: use them to *recognise* things (debounce, "lasts 1 s"),
  never for something that must *happen* later.

## Holds

When several rules drive one thing, none of them schedules an "off". Each holds a reason until a
time; one decision looks at every reason that still holds and acts only when the outcome changes;
one durable timer wakes the service at the next end. Helpers: `integrations/lib/holds.ts` (`hold`,
`release`, `active`, `first`, `until`, `wakeAt`); an example: the `porch` service in
`integrations/lib/holds.test.ts`.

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

Import operators from `runtime/rx.ts` (RxJS's single-file build, much lighter). Streams are cold:
`share()` one used twice. A stream that throws is logged and subscribed again.

## Types

Every `$meta` carries schemas (`runtime/schema.ts`): state fields (inferred from defaults, corrected
by `types`), device state from Zigbee2MQTT exposes, event payloads, command `args` and `returns`.
`gen-types` (or a runtime with `TYPES_OUT`, or `ctl types`) turns them into `<dir>/services.d.ts`, so
`ctx.call("device/porch-light", "toggle")`, a wrong enum, an unknown argument or a state typo are
compile errors (`test/types-check.ts` keeps them so). Inside a service, `defineService` types its
own state, store, events and command arguments without generation. Not typed yet: a command's
return value against `returns`, helpers that take an untyped `Ctx`, and contracts ("any light").
