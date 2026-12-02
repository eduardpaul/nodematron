# Developer loop: write, test, debug, run, inspect

How to work on the automations day to day, for people and coding agents. The conventions (what a
service may do, the harness API, the contracts between services) are in [AGENTS.md](AGENTS.md).
The model (state, commands, events, `$meta`) is in [README.md](README.md). This file is about the
loop: which command to run, what it prints, and what to do when something is wrong. Setting it up
(clone, Docker, your first automation): [docs/getting-started.md](docs/getting-started.md).

Every command below was run on the Pi 5 on 2 Dec 2026. Paths are relative to the repo root.

## The loop at a glance

| Step | Command | Time |
|---|---|---|
| Test one file | `.tools/bun test/run.ts luz` | < 1 s |
| Test some tests of one file | `.tools/bun test/run.ts luz restart` | < 1 s |
| Re-test on every save | `.tools/bun test/run.ts --watch luz` | |
| Test everything | `.tools/bun test/run.ts` (Node: `~/.nvm/versions/node/v26.14.0/bin/node test/run.ts`) | ~12 s |
| Types | `npm run types:test && npx tsc -p .` (yours: `npm run types && npx tsc -p services`) | ~10 s |
| Run it live | `ROOT=devloop RUNTIME_ID=devloop HTTP_PORT=8791 WATCH=1 DRY_RUN=1 .tools/bun runtime/main.ts <dir>` | starts in < 0.2 s |
| Look at it | `ROOT=devloop .tools/bun tools/ctl.ts describe <id>` / `watch <id>` / `timers` / `why <id>` | |
| Ship | a dry run next to Node-RED first (section 5) | |

Tests are the main loop. They run in memory with a fake clock, so "5 minutes after the doorbell, at
night" takes milliseconds, and the same every time. Go live only to see the real wiring.

## 1. Write a service and its test

A service is one file in a services directory (yours: `services/`; the built-ins: `integrations/`,
see AGENTS.md "Where things are"); its test is `<dir>/<name>.test.ts`. Start from the template in
AGENTS.md, or copy a small sibling (`starter/garden.ts`, `integrations/sun.ts`).
The examples below filter on `luz`, one of the owner's automations in their `services/` (not in
this repo): use one of yours.

Run tests with `test/run.ts`. Its arguments:

```sh
.tools/bun test/run.ts                      # everything (runtime/, integrations/, studio/, test/unit/, starter/, services/)
.tools/bun test/run.ts luz                  # files whose path contains "luz"
.tools/bun test/run.ts luz restart          # ...and, in them, the tests whose name contains "restart"
.tools/bun test/run.ts "by day"             # no file matches: tests whose name contains "by day"
.tools/bun test/run.ts .run/devloop/jardin.test.ts   # one file anywhere (a scratch test)
.tools/bun test/run.ts --watch luz          # again on every save in those directories
```

A pass looks like this:

```
services/luz.test.ts
  ✔ a restart in the middle of the doorbell's minutes still switches it off on time (58 ms)
  ✔ an order not confirmed when the runtime died is retried after the restart (16 ms)

2 passed, 0 failed, 36 skipped (0.1 s, bun)
```

- The exit code is 1 when a test fails, and also when nothing matches the filters (a typo does not
  look like a pass): `no test matches "lux": a word picks files by path (…), else tests by name`.
- `test.only(...)` and `test.skip(...)` work as usual (`only` wins across all the files that run).
- Run the whole suite on Node too before you finish: the code must stay runtime-neutral.
- `npm test`, `npm run test:node`, `npm run test:watch`, `npm run types` and `npm run check` are
  shortcuts for the same commands.

### Types

`<dir>/services.d.ts` (`services/services.d.ts`; for the framework's own checks, `test/services.d.ts`) types `ctx.call`, `ctx.watch`, `ctx.event$`… with every service's commands,
state and events. It is generated from the services' `$meta`. Regenerate it after you change a
command, an event, a state field or a setting, then type-check:

```sh
npm run types && npx tsc -p services   # yours: services/services.d.ts, then their types (no broker)
npm run types:test                 # the framework's: test/services.d.ts from test/types/ (the built-ins, stand-in luz and doorbell)
npx tsc -p .                       # no output when all is well (~9 s)
```

`gen-types` starts every service in memory, like the tests. If one does not start, it says which and
prints the error, with exit code 1. `tsc` does not check files under `.run/`.

### Settings

A service declares `settings` (typed, with defaults) and reads `ctx.settings`. The runtime adds an
owner-only `settings` command; set values live in `$store.$settings`; a change restarts the service
(or calls its `onSettings`). Example: `starter/garden.ts`. In tests:

```ts
const t = await harness({ settings: { jardin: { minutes: 2 } } });   // as if set in the app before it started
await t.call("jardin", "settings", { minutes: 5 });                    // answers all settings
await t.advance("100ms");                                              // the restart happens just after the answer
```

`SETTINGS_FILE=path.json` (`{ "<service>": { "<setting>": value } }`) seeds a live runtime once per
setting; after that the app's value wins.

## 2. When a test fails

A failing test prints the assertion, then what happened before it: the last 30 messages with their
causes, the pending durable timers, and the service's log. This one expected the garden light off
after 1 minute; the timeline shows the timer is set for 2:

```
.run/devloop/jardin.test.ts
  ✘ the doorbell lights the garden at night, off after the minutes
      AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
      'ON' !== 'OFF'
          at <anonymous> (/home/me/nodematron/.run/devloop/jardin.test.ts:11:10)
      --- now 21:01:00.000; 12 messages
      …
      #9    21:00:00.000  sun                sun/state  {"dark":true}
      #16   21:00:00.000  jardin             jardin/state  {"on":false,"dark":true}  ← #9
      #17   21:00:00.000  doorbell           doorbell/event/press  {}
      #18   21:00:00.000  jardin             jardin/$store  {"$timers":{"off":{"at":1796241720000,…}},"$settings":{"minutes":2}}  ← #17
      #19   21:00:00.000  jardin             device/luz-jardin/cmd/set  {"state":"ON"}  ← #17
      #20   21:00:00.000  device/luz-jardin  device/luz-jardin/state  {"available":true,"state":"ON"}  ← #19
      #21   21:00:00.000  device/luz-jardin  $reply  {"ok":true,"value":{"sent":{"state":"ON"}}}  ← #19
      #22   21:00:00.000  jardin             jardin/state  {"on":true,"dark":true}  ← #17
      #23   21:00:00.000  jardin             jardin/event/switched  {"on":true}  ← #17
      --- timers pending
      jardin.off at 21:02:00.000 (in 1m 0s)
      --- log (last 40 entries)
      21:00:10.050 ERROR [jardin] …
```

How to read a line: `#n` is the message number (the same in every view of this test). Then the
virtual time, in the offset the test gave in `at` (log times too). Then who sent it: a service, `test`
(`t.call`), `outside` (`t.publish`, a foreign client) or `runtime`. Then the topic without the root
(`$reply` is a command's answer), the payload, and `← #n`, the message that caused this one. A
durable timer's messages point back to whatever armed it, even across a restart.

`TEST_TIMELINE=all` shows every message, `TEST_TIMELINE=0` none, a number that many.
`TEST_TRACE=1` prints each test's name before it runs, so you can see which one hangs.

### Looking inside a test

| To see | In a test |
|---|---|
| Everything that happened, with causes | `console.log(t.timeline())`; `t.timeline({ filter: "home/jardin/#", last: 20, all: true })` |
| Why a state is what it is | `console.log(t.why("jardin").join("\n"))` (or a topic: `t.why("zigbee2mqtt/x")`) |
| Pending durable timers and schedules | `t.timers("jardin")` → `[{ service, name, at, in, data }]` |
| What a failure prints | `console.log(t.dump())` |
| A service's state / store | `t.state("jardin")`, `t.store("jardin")` (`$timers`, `$settings`) |
| Any retained topic | `t.retained("home/sun/state")` |
| Messages, for assertions | `t.messages("home/jardin/#")` → `{ topic, payload, text, retain, props }` |
| A service's events | `t.events("jardin", "switched")` |
| What a fake received | `bulb.calls`, `bulb.lastSet()`, `chat.calls`, `fake.last("send")` |
| HTTP the service sent | `t.http.requests`, `t.http.to("api.example")` |
| Log lines | `t.logs`, or `harness({ verbose: true })` to print them as they happen |

## 3. Run it live on the POC broker

The POC broker is `127.0.0.1:18830` (container `poc-mosquitto`). Never point anything at the house
broker (1883) while developing.

Two ways to run:

- **The whole house in dev mode:** `./poc.sh start` (or `./poc.sh start node`). It runs the fake
  Zigbee2MQTT (`sim/fake-z2m.ts`) and every service under `ROOT=home`, with hot reload, the studio
  on `http://127.0.0.1:8780/studio/`, logs in `.run/runtime.log` (`./poc.sh logs 80`). It runs `services/` (`./poc.sh start bun <dir>` runs another directory) and writes
  `<dir>/services.d.ts` from the broker. Stop it with `./poc.sh stop`.
- **Your own runtime, for one change** (what agents should use: it does not collide with anyone):

  ```sh
  ROOT=devloop RUNTIME_ID=devloop HTTP_PORT=8791 WATCH=1 DRY_RUN=1 \
    .tools/bun runtime/main.ts .run/devloop/svc > .run/devloop/runtime.log 2>&1 &
  ```

  `ROOT` keeps your state apart from other runs. `DRY_RUN=1` keeps it from sending anything outside
  `devloop/` (MQTT to `zigbee2mqtt/…` and HTTP other than GET are logged, not sent). The log says:

  ```
  WARN  [runtime] DRY RUN: nothing is sent outside devloop/
  INFO  [host] started jardin (10 ms)
  INFO  [runtime] bun 1.4.5: 8 services in 148 ms
  INFO  [bus] [dry run] zigbee2mqtt/luz-jardin/set {"state":"ON"}
  ```

  To run only some services, give a directory of your own and re-export what you need from
  `integrations/` or your services directory, one file each (`.run/devloop/svc/sun.ts`: `export { default } from "../../../integrations/sun.ts";`).
  Or use `SERVICES=sun,trace,z2m` with your `services` directory. Add `trace` if you want `why`,
  `z2m` for devices (it reads the retained `zigbee2mqtt/bridge/devices`), `sun` and `home` for `dark`.
  Every env var is documented at the top of `runtime/main.ts`.

**Hot reload** (`WATCH=1`): saving a service file restarts only that service, and its state and
durable timers carry over (`INFO [host] reloaded jardin (4 ms)`). Saving a helper (a file in a
subdirectory, or named `_x.ts`) restarts the whole process. Test files are ignored. A file that does
not load leaves the previous version running, and the log says where the error is:

```
ERROR [host] reload jardin.ts failed, the previous version keeps running: .run/devloop/svc/jardin.ts:24:12: Unexpected end of file
```

**When you are done:** stop the process (Ctrl-C, or `kill` its pid). Then clear what it left on the
broker: `ctl forget <id>` for each service (it refuses while the service is online), or clear the
retained topics of your root with `mosquitto_pub -r -n` (see "Raw MQTT").

## 4. Inspect it: how do I see X

`tools/ctl.ts` talks to whatever runs on the broker. Set `ROOT` (default `home`) and, if needed,
`BROKER` (default `mqtt://127.0.0.1:18830`). `npm run ctl -- <args>` is the same thing.

| To see | Command |
|---|---|
| Every service | `ctl ls` |
| What a service is: doc, commands and arguments, settings (now and default), events, state fields, watchdogs, schedules, routes, wiring | `ctl describe jardin` |
| Its state, or one field | `ctl state jardin`, `ctl state luz zones.entrada` |
| Its store (settings, timers, memory) | `ctl store jardin`, `ctl store jardin '$settings'` |
| Settings | `ctl describe jardin` (now and default), `ctl call jardin settings` (all of them), `ctl call jardin settings minutes=5` (change one) |
| Pending durable timers and schedules | `ctl timers`, `ctl timers jardin` |
| Events, state changes, commands as they happen, with causes | `ctl watch jardin`, `ctl watch` (everything), `ctl watch mqtt:zigbee2mqtt/#` |
| Why something is as it is | `ctl why jardin`, `ctl why mqtt:devloop/doorbell/event/press` |
| Health: online, its runtime, errors, failing watchdogs | `ctl health` |
| Memory and turns of a runtime | `ctl stats devloop` |
| Wiring (what it listens to, calls, emits) | `ctl describe jardin` (last lines), the studio's graph |
| Logs | the runtime's stdout (`.run/devloop/runtime.log`, `./poc.sh logs`); `LOG_LEVEL=debug` for more |
| Commands as LLM tools | `ctl tools` |
| Types from what runs | `ctl types .run/devloop/types.d.ts` (without a file it writes `services/services.d.ts`) |
| Raw MQTT | `docker exec poc-mosquitto mosquitto_sub -h 127.0.0.1 -p 1883 -V mqttv5 -F '%t %p  %P' -t 'devloop/#'` |
| The studio | `http://127.0.0.1:8791/studio/` (the runtime's `HTTP_PORT`) |

Exit codes, for scripts: 0 ok; 1 a command was refused or something is unhealthy; 2 a usage error,
an unknown service or command, or no broker (`ctl: no broker at mqtt://… after 5 s`). An unknown
service fails at once (`ctl: no service "gardn" under devloop/ (ctl ls; ROOT=… for another root)`),
and so does a call to a service that is offline, instead of waiting 10 s for an answer.

What it looks like:

```
$ ctl describe jardin
jardin  «Luz del jardín»  automation, online, runtime devloop
  Doorbell at night lights the garden for a while.
commands
  off {}  Off now
  settings { minutes?: number 1..60 | null }  [owner]  Settings: give the ones to change (null: back to the default); …
settings (now)
  minutes = 1  (default 4)  number 1..60  How long it stays on
events
  switched { on: boolean }  on or off
state
  { on: boolean, dark: boolean }
wiring (seen while it runs)
  in    doorbell/event/press  sun/state
  calls device/luz-jardin.set
  emits switched

$ ctl timers
jardin                   off              17:45:44  in 1m 0s

$ ctl watch jardin --for 30s
watching jardin for 30s
17:44:45.445  ctl                jardin/cmd/off  {}
17:44:45.451  jardin             device/luz-jardin/cmd/set  {"state":"OFF"}  ← jardin/cmd/off
17:44:45.457  jardin             jardin/state  {"on":false,"dark":true}  ← jardin/cmd/off
17:44:45.458  jardin             $reply  {"ok":true,"value":null}  ← jardin/cmd/off
17:45:14.597  outside            doorbell/event/press  {}
17:45:14.611  jardin             device/luz-jardin/cmd/set  {"state":"ON"}  ← doorbell/event/press (outside)

$ ctl why jardin
devloop/jardin/state  {"on":true,"dark":true}  (0.9 s ago, by jardin)
  ← devloop/doorbell/event/press  {}  (0.9 s ago)
```

`watch <id>` shows the service's own topics, everything it sends (calls, events, foreign MQTT) and
its inputs (from its `$wiring`). It leaves out `$meta`, `$wiring` and `$sync` unless you add
`--all`. Without `--for` it runs until Ctrl-C. Agents: start it with `--for` in the background,
then act.

The studio (`/studio/` on the runtime's HTTP port) shows the same things in a browser: the services
and their graph, live state, store, health and logs; it also edits code and settings. It is described
in [docs/code-as-model.md](docs/code-as-model.md).

### Drive it

```sh
ctl call jardin off                          # a command, as the owner; k=v pairs or one JSON object
ctl call sun override dark=true              # make it night (sun's override; dark=null: the real sun again)
ctl emit doorbell press                      # an event, as if doorbell had emitted it
ctl pub zigbee2mqtt/luz-jardin '{"state":"ON"}'   # a foreign message (a device, HomeKit, PaperGo)
ctl pub some/topic "" --retain               # clears a retained topic
```

`mosquitto_pub` and `mosquitto_sub` are only inside the container:
`docker exec poc-mosquitto mosquitto_pub -h 127.0.0.1 -p 1883 -t devloop/doorbell/event/press -m '{}'`.
With `-W <seconds>`, `mosquitto_sub` prints "Timed out" and exits with code 27 when time is up; that is normal.
To clear every retained topic of your root, list them and send an empty retained message to each:

```sh
docker exec poc-mosquitto sh -c "mosquitto_sub -h 127.0.0.1 -p 1883 -t 'devloop/#' --retained-only -W 2 -F '%t' \
  | while read t; do mosquitto_pub -h 127.0.0.1 -p 1883 -r -n -t \"\$t\"; done"
```

## 5. Ship it to the house in a dry run

This is not part of the development loop, and you do not do it from a dev session. It is how a
change reaches the house: the runtime runs with `DRY_RUN=1` next to Node-RED (Docker Compose, see
[docs/getting-started.md](docs/getting-started.md); without Docker, `deploy/nodematron.service`),
reads the real topics, and only logs what it would send (`[dry run] zigbee2mqtt/… {…}`,
`[dry run] POST https://…`). Compare its decisions with Node-RED's in the logs
(`docker compose logs -f nodematron`, or `journalctl -u nodematron -f`) and with `ctl watch` /
`ctl why` on its root. Then switch one tab at a time. A broker that asks for a login gets
`BROKER_USERNAME` and the secret `BROKER_PASSWORD`, for the runtime and `ctl` alike.

## Debugging recipes

**A test hangs, or fails with "test took more than 20 s of real time".** Something waits on what
never comes. Run it alone with `TEST_TRACE=1` to see which test it is. The timeline printed with the
failure shows the last thing that happened. Common causes: `await` on a real network call or real
I/O (the fake clock does not move it); a promise nobody resolves; a stand-in service the code waits
for that was never started. `t.call` already moves virtual time (up to 60 s) while it waits for the
answer. "harness: a step did not finish" means a `t.start` (the service's `setup`) never finished.

**"service device/x is not running" in the log, after 10 virtual seconds.** The service calls a
service the test did not start. Add `t.device("x")`, `t.notifier()` or `t.fake({ id, commands })`.

**"no fake HTTP answer for POST https://…".** Answer it: `t.http.on("POST", "api.example", { ok: true })`.

**A timer did not fire.** Check `t.timers()` (or `ctl timers` live): is it there, and when is it due?
Then check that the test advanced past that time (`await t.advance("5m")`, `t.advanceTo(...)`).
Setting a timer with the same name again moves it, and `cancel()` drops it. A timer whose handler
throws is tried again after 5 s, then 10 s, and so on up to 5 min (the log says
`timer off (again in 5 s)`, and `ctl health` shows the errors). A timer name with no handler in
`timers` is dropped with a warning.

**A command is refused.** The answer is `{ ok: false, error }`, and `ctl call` exits with code 1.
Validation errors name the field: `minutes out of range 1..60`, `unknown argument colour`,
`missing dark`. `ctl describe <id>` shows the arguments each command takes. `[owner]` commands
(`settings`, among others) are hidden from every chat but the owner's, and refused there; `ctl`,
the studio and other services can call them. In a test, `t.call` throws with the error;
`t.callRaw` returns the answer.

**A service did not start.** At start the log says `x.ts did not start:` followed by the error, with
the file and line for a syntax error. `ctl health` shows it as `✗`, and `gen-types` lists it. A
service must start without its secrets or network (AGENTS.md). If it starts but does nothing, check
its `state.error` and its settings (`ctl describe`).

**A hot reload did not apply.** Look for `reloaded <id>` or `reload x.ts failed, the previous version
keeps running: <file:line: error>` in the log. The runtime must run with `WATCH=1`. Test files and
files starting with `.` are not watched. A change to a helper restarts the whole runtime
(`a helper changed: restarting the runtime`); after that, the process is a new one: find its new pid
with `pgrep -f runtime/main.ts`.

**"Why did this happen?"** In a test: `t.why("<id>")`, or the `← #n` links in `t.timeline()`. Live:
`ctl why <id>` (the chain of causes of its last state), or `ctl watch <id>` while you make it happen
again. Both follow a durable timer back to what armed it.

**A state is strange right after a start.** State and store come back from the broker. A value may
be a leftover of an earlier run under the same root. Use your own `ROOT`, look with `ctl state` and
`ctl store`, and `ctl forget <id>` (with the service stopped) to start clean.

**A watchdog restarted a service, or is failing.** A service declares what "working" means for
its links in `watchdogs: { name: { doc, check?, everyMs?, timeoutMs?, failures?, staleMs?,
minRestartMs?, recover? } }`. A `check` runs every `everyMs` (60 s by default); `failures` failed
checks in a row (2 by default) trip it. With `staleMs`, the service calls `ctx.beat(name)` (each
round of a loop), and a beat that is overdue trips it at once (timed from its first beat). A trip restarts the service, or calls
`recover`, and never more often than `minRestartMs` (10 min by default). Examples and tests:
`test/unit/watchdog.test.ts`. Where to look:

- `ctl health`: a service with a failing watchdog is `!`, counts as unhealthy (exit 1), and has a
  line under it: `    watchdog session: 3 mensajes esperando (failures 1/2), restarts 0`. While a
  restart is held back by `minRestartMs`, the problem starts with "(esperando)".
- `ctl describe <id>`: each watchdog, how often it is checked, after how many failures it restarts.
- `ctl watch <id>`: each trip as the event `<id>/event/watchdog` `{ name, reason, action, restarts }`
  (`action`: `"restart"` or `"recover"`), and the retained `$health`, whose `watchdogs.<name>` has
  `{ ok, problem, failures, lastCheck, lastOk, lastBeat, restarts, lastRestart, lastReason }`.
- The log: a warning at the first failure and when the reason changes; repeats only at
  `LOG_LEVEL=debug`.

In a test, `t.retained("home/<id>/$health").watchdogs` and `t.events("<id>", "watchdog")`; advance
the clock past `everyMs` × `failures`.

**A restart seems slow, or the log says `stopping: onStop #1 still running after 5 s`.** Before a
restarted instance starts, the old one's cleanups (`ctx.onStop`, then `stop()`) run, at most 5 s in
all. A cleanup that hangs is left behind, with that line. Make it close for good: close politely,
and destroy what has not closed after a short grace period (a socket after 2 s, say). A log line
`setState after it stopped: ignored` means a late answer reached the old instance and was dropped,
as it should be. In a test: `t.host.restart("<id>", "test")`, then advance the clock.

**`ctl health` shows `✗ … online   runtime devloop=offline`.** The runtime died without a clean stop
(kill -9). Its last will marked the runtime offline; the services' retained `online` is stale.

## Limits and gotchas

- `ctl why` asks the `trace` service. It must run in a runtime on that root. It keeps the last 5000
  messages of `<root>/#`, `zigbee2mqtt/#` and `hap/#` in memory, so it forgets on restart.
- A foreign message (from Zigbee2MQTT, HomeKit, `mosquitto_pub`) has no id; each client gives it its
  own. `ctl watch` matches the runtime's id to the message it saw arriving at the same moment, and
  marks it `(outside)`. That match is by time (within 1 s); `ctl why` and the test timeline are exact.
- `$store` is retained only once something was written to it, so `ctl store` may print `(nothing)`.
- `$wiring` is what a service actually did while it ran, published a second after a change. A
  fresh service shows little, and `ctl watch <id>` follows only the inputs known when it started.
- The POC broker keeps retained messages from earlier runs (for example `home/*/$status online`
  with no runtime running). Trust `ctl health`, which also checks the runtime.
- `./poc.sh start` uses `ROOT=home` and port 8780, and writes `services/services.d.ts` (or `<dir>/`) from what is on
  the broker. Two people running it at once collide (the second runtime refuses to start with the
  same `RUNTIME_ID`). `./poc.sh stop` stops only the processes `./poc.sh start` started.
- Tests run one at a time in one process (the fake clock is global), with one harness at a time.
  Inside a test, `Date.now()`, `setTimeout` and RxJS timers are virtual; real I/O is not.
- In tests the root is `home`, so timelines show `jardin/state` for `home/jardin/state`.
- `--watch` re-runs on any save under `runtime/`, `integrations/`, `studio/`, `test/`, `starter/`
  and `services/`, including other people's edits.
- `npx tsc -p .` checks `runtime`, `integrations`, `sim`, `studio`, `tools` and `test` (with
  `test/services.d.ts`); `starter/` and your `services/` are programs of their own (`npx tsc -p services`). Not
  scratch files under `.run/`.
- Do not run `test/e2e.ts` casually: it restarts the POC broker and wipes its retained messages.
