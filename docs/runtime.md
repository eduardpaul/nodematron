# The runtime

What the runtime guarantees, what MQTT as the only store costs, and what is not done yet. Every
guarantee below is a test with a fake clock and an in-memory broker (`test/unit/runtime.test.ts`,
`test/unit/watchdog.test.ts`); the same harness tests every service.

## Guarantees

**Start and connection**
- Starts with the broker down and waits for it; reconnects, and says again that it is online.
- A second runtime with the same `RUNTIME_ID` refuses to start; a service another runtime runs is
  not started twice.
- A service whose setup throws stops with `$status: error`, and nothing it started runs: no handler,
  no publish. The others run. A hot reload that fails keeps the previous version running.
- A changed helper (`lib/x.ts`) reloads only the services that import it, directly or through
  another helper. With `WATCH=check` a file with type errors is not loaded; each reload's result is
  retained on `$runtime/<id>/reload`.
- Without what `requires` names (settings, secrets), a service stays idle with the reason in
  `state.error`, and its commands are refused with it.
- A contract it `provides` is checked at start; a service that lacks what it promises does not start.
- Services that are gone stop being advertised (`$meta`, `$status` cleared); their state stays.
- A services directory runs with the framework that loads it: its `nodematron` imports are pinned
  to that framework's files, never to a copy in the directory's `node_modules` (`test/unit/services-dir.test.ts`).

**Turns and commands**
- One turn at a time per service. A hung handler fails its turn after 30 s (or the command's
  `timeoutMs`), and the service goes on.
- A → B → A along one call chain does not deadlock; `concurrent` commands skip the queue; a service
  calling its own command is refused with a clear error.
- A retained command is refused and cleared; a repeated correlation id runs once.
- Arguments are validated recursively against `$meta`, with no prototype keys.
- `ctx.call` waits until its target is running (10 s), so start order does not lose calls. A failure
  has a `code` (`timeout`, `not_running`, `refused`, `failed`, `stopped`).
- An equal `setState` sends nothing (unless `alwaysPublish`); a store changed in place is saved at the
  end of the turn. `ctx.every` and `ctx.loop` never run two rounds at once.

**Time**
- Durable timers survive `kill -9` and fire once when overdue; a failing one is retried with
  backoff (5 s doubling to 5 min).
- Timers longer than `setTimeout`'s 24.8-day limit wait in steps.
- `schedules` are cron in local time, durable, a missed run caught up once.
- A wall-clock jump (NTP after boot) re-arms timers.
- A timer with `due` is armed after every turn from what `due()` answers; it is not armed again
  for a time it fired for (at least once across a restart), and a failing run keeps its backoff.

**Stopping** (restart, reload, settings change, watchdog)
- The old instance's late answers change nothing: its state, store, timers, events and publishes are
  ignored; its HTTP requests in flight are cancelled.
- Its cleanups (`ctx.onStop`, last first, then `stop()`) are awaited before the new instance starts,
  at most 5 s in all; `ctx.signal` aborts, and links, loops, UDP and WebSocket transports close. A
  clean stop (SIGTERM) writes pending state and marks every service `offline`.
- `volatile` state fields are reset when a service stops and when it starts after a crash.
- After a `kill -9` (or a power cut) every service's `$status` reads `offline`: each has a small MQTT
  connection whose last will says so (`STATUS_WILLS=0`: one connection, and only
  `$runtime/<id>/status` tells). A clean stop says `offline` itself and fires no will.
- A device unpaired, or a child no longer in its parent's list (`provideAll`), stops being advertised
  at once; its state stays.

**Watchdogs, settings, outside world**
- Watchdogs restart a service (or call `recover`) at most once per `minRestartMs`, kept across a
  crash; each trip is an event and shows in `$health`.
- Settings are validated (types, formats, `validateSettings`), kept across crashes, and a change
  restarts the service, or changes `ctx.settings` in place for `live` ones; a preset is applied once.
- A durable notice (`notify` with `durable`) waits in `$outbox` and is tried again across restarts.
- `ctx.http`, `ctx.secret`, `ctx.env` and HTTP `routes` run in the service's turn, and tests replace
  them. `DRY_RUN=1` computes everything and sends nothing outside the root (MQTT, non-GET HTTP
  unless marked `read: true`, UDP, WebSocket, links); a blocked request answers `dryRun: true`.
- A route's body is refused with 413 before it is read when it is over its `maxBytes`.

**Looking back** (`integrations/trace.test.ts`, `test/unit/ctl.test.ts`)
- With a data directory the trace outlives `kill -9`, but for its last 5 s: what a durable timer
  does days later still leads back to the message that armed it. A message the broker sends again
  at a start is written once. A disk that fails is said in `state.error`; what waited is written
  when it works again.
- `ctl backup` writes every service's state and `$store` (settings, durable timers, notices
  waiting) to one file, for its owner only; `ctl restore` puts them back, and never under a service
  that runs. Timers that came due meanwhile fire once.

**Broker quirks absorbed** (services never see them): one copy per matching subscription
(MQTT 5 subscription identifiers), no retained message for a second subscriber (a last-value cache),
delayed ACKs (`TCP_NODELAY` on both ends: a command round trip under 10 ms).

**One the broker's configuration must absorb:** mosquitto lets at most 1000 messages wait for a
client (`max_queued_messages`) and drops the rest without a word. The runtime is one client for the
whole house, so a burst can exceed that. The compose file and the dev broker set it to 100000; on a
broker of your own, set it too.

## MQTT as the only store

**Why:** one source of truth every MQTT client can already read; no database to run; state and
timers come back after `kill -9` and survive a broker restart; services can move between processes
or machines without migrating data.

**Costs:**
- **Durability is the broker's autosave.** A runtime crash loses nothing (the broker has it in
  memory), but if the broker or its machine dies hard, changes since the last save are lost.
  Mosquitto's default saves every 1800 s; the compose file uses `autosave_interval 60` (up to a
  minute lost on a power cut, little disk wear). The dev broker saves on every change. A broker
  whose data is lost or broken takes the house's settings and timers with it: `ctl backup` writes
  them to a file from any machine that reaches the broker, and `ctl restore` puts them back
  ([getting-started.md](getting-started.md#back-up-and-restore)).
- **Everyone who can read the broker reads everything**, `$store` and settings included; anyone who
  can publish can call commands. Keep secrets out of state (`ctx.secret`), and don't expose the
  broker without users and ACLs. Per-service ACLs are on the roadmap.
- **Last value only, no history.** The trace keeps the messages of the last days in files beside
  the broker (`DATA_DIR`): a log that can be thrown away, not a second store. A history of values
  would be a service of its own on the same helper (`integrations/lib/journal.ts`).
- **State and `$store` are two messages**, not one atomic write.
- **Keep payloads small** (KBs): no maps, pictures or recordings.

## Footprint

Bun by default; the tests also pass on Node 26, which uses more memory. Cold start ~1 s. Image
~179 MB, ~125 MB slim (no studio). The studio's analyzer loads only on first use.

## Speed

`bench/house.ts` runs one house (40 devices, 30 automations that each watch every device; one
device report is 31 turns and as many retained states) on any checkout, in memory or through a
mosquitto, so a change is compared with what was there before. On one laptop, 1.1.0 against 1.0.0:

| | 1.0.0 | 1.1.0 |
|---|---|---|
| Through mosquitto: turns a second | 14,000 | 15,200 |
| … with the trace service running | 6,700 | 11,900 |
| … a command, there and back | 1.1 ms | 1.0 ms |
| In memory (what the tests run on): turns a second | 23,500 | 182,000 |
| … with the trace service running | 14,100 | 113,000 |
| … a command, there and back | 150 µs | 21 µs |

Through a broker most of the time is the broker and the network; in memory it is the runtime
alone. What it rests on:

- A message goes straight to the handlers of the subscription it came for (by its MQTT 5
  subscription identifier), not past every handler of the house.
- Matching a topic against a filter makes no arrays.
- One timer watches a service's turns, instead of one per turn.
- The trace keeps a message as it arrives, outside its turns: with a turn per message it cost about
  as much as all the other services together. Writing to disk is done every 5 s, beside the turns.
- Each turn still writes state and store as text to see what changed (also in place): keep them
  small (KBs).

## Not done yet

The plan, in order, with what each item answers: [roadmap.md](roadmap.md).

- **Broker ACLs.** Commands can declare `access: "owner"`, but the broker does not enforce who may
  publish what.
- **More contracts.** `notifier`, `chat`, `device` and `light` exist; `climate` and others do not.
- **Hot reload memory.** Each reload keeps the old module in memory; fine for editing, a process
  restart after very many reloads.
