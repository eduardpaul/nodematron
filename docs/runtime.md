# The runtime

What the runtime guarantees, what MQTT as the only store costs, and what is not done yet. Every
guarantee below is a test with a fake clock and an in-memory broker (`test/unit/runtime.test.ts`,
`test/unit/watchdog.test.ts`); the same harness tests every service.

## Guarantees

**Start and connection**
- Starts with the broker down and waits for it; reconnects, and says again that it is online.
- A second runtime with the same `RUNTIME_ID` refuses to start; a service another runtime runs is
  not started twice.
- A service whose setup throws stops with `$status: error`; the others run. A hot reload that fails
  keeps the previous version running.
- Services that are gone stop being advertised (`$meta`, `$status` cleared); their state stays.

**Turns and commands**
- One turn at a time per service. A hung handler fails its turn after 30 s (or the command's
  `timeoutMs`), and the service goes on.
- A → B → A along one call chain does not deadlock; `concurrent` commands skip the queue; a service
  calling its own command is refused with a clear error.
- A retained command is refused and cleared; a repeated correlation id runs once.
- Arguments are validated recursively against `$meta`, with no prototype keys.
- `ctx.call` waits until its target is running (10 s), so start order does not lose calls.

**Time**
- Durable timers survive `kill -9` and fire once when overdue; a failing one is retried with
  backoff (5 s doubling to 5 min).
- Timers longer than `setTimeout`'s 24.8-day limit wait in steps.
- `schedules` are cron in local time, durable, a missed run caught up once.
- A wall-clock jump (NTP after boot) re-arms timers.

**Stopping** (restart, reload, settings change, watchdog)
- The old instance's late answers change nothing: its state, store, timers, events and publishes are
  ignored; its HTTP requests in flight are cancelled.
- Its cleanups (`ctx.onStop`, last first, then `stop()`) are awaited before the new instance starts,
  at most 5 s in all. A clean stop (SIGTERM) writes pending state and marks every service `offline`.

**Watchdogs, settings, outside world**
- Watchdogs restart a service (or call `recover`) at most once per `minRestartMs`, kept across a
  crash; each trip is an event and shows in `$health`.
- Settings are validated, kept across crashes, and a change restarts the service; a preset is
  applied once.
- `ctx.http`, `ctx.secret`, `ctx.env` and HTTP `routes` run in the service's turn, and tests replace
  them. `DRY_RUN=1` computes everything and sends nothing outside the root (MQTT, non-GET HTTP, UDP,
  WebSocket).

**Broker quirks absorbed** (services never see them): one copy per matching subscription
(MQTT 5 subscription identifiers), no retained message for a second subscriber (a last-value cache),
delayed ACKs (`TCP_NODELAY` on both ends: a command round trip under 10 ms).

## MQTT as the only store

**Why:** one source of truth every MQTT client can already read; no database to run; state and
timers come back after `kill -9` and survive a broker restart; services can move between processes
or machines without migrating data.

**Costs:**
- **Durability is the broker's autosave.** A runtime crash loses nothing (the broker has it in
  memory), but if the broker or its machine dies hard, changes since the last save are lost.
  Mosquitto's default saves every 1800 s; the compose file uses `autosave_interval 60` (up to a
  minute lost on a power cut, little disk wear). The dev broker saves on every change.
- **Everyone who can read the broker reads everything**, `$store` and settings included; anyone who
  can publish can call commands. Keep secrets out of state (`ctx.secret`), and don't expose the
  broker without users and ACLs. Per-service ACLs are on the roadmap.
- **Last value only, no history.** A history service would be separate and optional.
- **State and `$store` are two messages**, not one atomic write.
- **Keep payloads small** (KBs): no maps, pictures or recordings.

## Footprint

Bun by default; the tests also pass on Node 26, which uses more memory. Cold start ~1 s. Image
~179 MB, ~125 MB slim (no studio). The studio's analyzer loads only on first use.

## Not done yet

The plan, in order, with what each item answers: [roadmap.md](roadmap.md).

- **Broker ACLs.** Commands can declare `access: "owner"`, but the broker does not enforce who may
  publish what.
- **Honest liveness after `kill -9`.** A clean stop marks services `offline`; after a crash only
  `$runtime/<id>/status` (the last will) tells, and a service's `$status` stays `online`.
- **A durable trace.** `trace` keeps the last 5000 messages in memory and explains the latest state.
- **Structured reload results and per-service logs.** The studio reads its own runtime's log lines.
- **Contract schemas** (`light`, `climate`: common fields and commands), so code and UIs can work
  with "any light".
- **Hot reload memory.** Each reload keeps the old module in memory; fine for editing, a process
  restart after very many reloads.
