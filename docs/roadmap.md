# Roadmap

What comes next, and why. Each item names what was seen in real use and how to tell it is done.

## Where this comes from

A review on 7 December 2026 of one house that runs on Nodematron, after its move from Node-RED:

| | |
|---|---|
| Services | 22 of its own and the 4 built-ins, in one runtime |
| Code | 9,400 lines of services, 4,450 of helpers, 710 of fake transports |
| Tests | 561 tests in 25 files, 10,100 lines |
| Live | Four days of the runtime's log |

The services were read in full. Counts below are from that reading and from pattern searches, so
treat them as close, not exact. One house is one sample: an item seen once there is listed under
"Not planned" until a second user needs it.

The main finding: the model holds. Nothing in the house fights services, retained state, durable
timers or the harness. What the house shows is the layer above: the same 5 to 170 lines written
again in service after service, because `ctx` stops one step short. About a third of the largest
automation (1,096 lines) is rules; the rest is plumbing the framework could carry.

## Done

- Runtime: services with retained state and store, durable timers, cron schedules, settings,
  secrets, watchdogs, hot reload, dry run, several runtimes on one broker.
- Test harness: in-memory broker, fake clock, fake HTTP and devices, restarts, timelines with causes.
- Studio (code as the model), `ctl`, generated types (`gen-types`).
- Docker image (full and slim, amd64 and arm64; the release workflow publishes it on a `v*` tag).
- Built-ins `sun`, `home`, `trace`, `z2m`; helpers `holds` and `turns`.

## Now: faults found in use

Small, each with a test in `test/unit/runtime.test.ts`. None changes the API.

| Fault | Seen | Done when |
|---|---|---|
| **A version whose setup fails still acts.** Streams subscribed before the throw queue their reactions, and they run before the previous version is put back. | Live: a half-saved automation failed its setup and two of its reactions ran. They threw; they could as well have switched a light. | A setup that subscribes and then throws runs no handler and publishes nothing. |
| **`ctx.every` piles up.** Each tick is queued even while the last one waits or runs. | A 200 ms loop behind turns that last seconds. | A tick is skipped while the previous one is queued or running. |
| **`setState` and `setStore` always publish.** An equal patch is sent again; a store changed in place is saved only if something else marks it. | 15 hand-made compares before `setState`; 8 `ctx.setStore({})` calls that only mark the store; one automation whose store writes reach the broker late. | An equal patch publishes nothing. A store changed in place during a turn is saved at its end. |
| **A dry run answers a blocked request with `status: 0`.** Services read it as a failure, or test for it by shape. | A misleading `state.error` in one service; `status === 0 && body.dryRun` in another. | The response says `dryRun: true`. A request marked as read-only (`read: true`) is sent, so an API that reads with POST works in a dry run. |
| **The fake HTTP client is not the real one.** It ignores `as: "buffer"` and `timeoutMs`. | The same buffer coercion written 3 times; a test comment that says a timeout cannot be tested. | Both behave as in `runtime/http.ts`. |
| **`ctx.get` leaves no trace in `$wiring`.** | A service that depends on another through `ctx.get` shows no link in the studio. | The read appears in `$wiring`. |

## Next

Ordered by how much the house would gain. Themes 1 and 2 come first: every later theme builds on them.

### 1. Change a running house safely

The house is edited while it runs (`WATCH=1`), by people and by coding agents. That is the product's
best loop and today its sharpest edge.

| What | Seen | Done when |
|---|---|---|
| **A changed helper reloads only the services that import it.** Today it restarts the whole runtime. | 26 full restarts in four days. Each stops 25 services and every device session: the chat poller, the HomeKit link, the TV, a camera that tolerates few logins. A script kept in `lib/` to run by hand counts as a helper too. | Saving `lib/x.ts` reloads the services that import it, directly or through another helper, and no other. |
| **Check before reload.** A saved file is type-checked first, as the studio already does for its own saves (0.2 to 0.3 s). | The failed reload above: `ReferenceError` at run time for names the compiler would have refused. | `WATCH=check`: a file with type errors is not loaded, the running version stays, and the errors are in the reload result. |
| **Settings that apply without a restart.** A setting marked `live: true` changes `ctx.settings` in place. | 4 services keep their tuning in `store` behind a hand-written `config` command, 7 values in one of them, because a restart would re-prime devices or drop work in flight. The example in `AGENTS.md` does the same, against its own rule. | Tuning is a setting everywhere, and the example in `AGENTS.md` shows it. |
| **Settings that validate.** Types `time` ("HH:MM"), `url` (normalised), `pattern`; a `validate(settings)` hook for rules across fields. | 4 parsers of "HH:MM", one of them accepting 99:99; a trailing slash stripped by hand in 10 places. | A wrong value is refused by the `settings` command with the reason. |
| **Structured reload results and a log topic per service.** | The studio reads its own runtime's log lines. A failed reload is visible only there. | `home/<id>/$log`, and a reload result on the runtime's topics, for any client. |
| **Honest liveness after a crash.** | A service's `$status` stays `online` after `kill -9`. Link state has the same fault: `connected: true` stays retained while the service is down, and two services reset it by hand at start. | State fields declared as live reset when the service stops or its runtime dies. |

### 2. The service kit: what every service wrote by hand

Additions to `ctx` and `defineService`. Each replaces code that exists today in several services.

| What | Seen | Done when |
|---|---|---|
| **Memory per instance.** `local: () => ({ … })` in the spec, read as `ctx.local`, typed. | The same `WeakMap` and getter in 18 files. | No service declares a `WeakMap` keyed by `ctx`. |
| **Work outside the turn, in `ctx`.** `ctx.background(work, then)`, `ctx.sleep(ms)`, `ctx.signal`. | 10 services import `turns.ts`; 28 `background` calls. The helper detects the service's end by watching its own state stream complete. | `turns.ts` is a thin layer over `ctx`, and one way to end work (`ctx.onStop`, `ctx.signal`) is documented. Today 1 service uses `onStop` and 4 use `onEnd`. |
| **A supervised loop.** `ctx.loop(name, fn, { everyMs, backoff })`: never overlaps, runs I/O outside the turn and its result inside, backs off on failure, beats a watchdog, ends with the service, and can be asked to run now. | 5 hand-made poll loops, each with its own in-flight flag and due time. Exponential backoff written 3 times. `ctx.beat` used by nobody. Only 1 of 4 device links backs off. | The poll loops of the house's device links are one call each. |
| **The service's own `Ctx` type for helpers.** `CtxOf<typeof service>`. | About 30 casts such as `ctx.store as any` in helpers; two services hand-write a weaker type. `docs/model.md` lists the gap. | A helper outside `defineService` sees typed state, store and settings. |
| **Call errors with a code.** `timeout`, `not_running`, `refused`, `failed`, and the reason without the `service.command:` prefix. | The prefix stripped by the same regular expression in 5 places; timeouts recognised by their text. | Callers branch on `e.code`. |
| **Reading other services.** `ctx.watch(id, fn, { changesOnly: true })`, a current value without a turn (`ctx.latest(id)`), and `ctx.until(id, predicate, ms)`. | "Ignore the replayed value" built 4 ways; empty subscriptions kept only to warm a cache; two services subscribe outside their turn to wait for a device's answer. | None of those workarounds remain. |
| **Calls on someone's behalf.** `ctx.call(id, cmd, args, { by, via })`. | `by`, `chat` and `voice` passed as command arguments in 8 commands; a "name of the sender" helper copied 5 times; the assistant's orders arrive anonymous. | A command reads who asked from `meta`, whatever the surface. |
| **Arguments.** `default` in a command's argument; `ArgsOf` exported; a union type. | Defaults repeated in code; 10 casts where a hand-written type meets the schema. | — |
| **Collections in the store.** `keep(map, key, value, { max, ttlMs })`, timers by key (`ctx.timer(name, key)`), and `storeVersion` with `migrate`. | 6 hand-made bounded or expiring lists; one re-implements `wakeAt`; 3 services carry a migration in `setup` for good. | — |
| **Time.** `inWindow(from, to)`, `nextAt("HH:MM")`, and `since(store, key, condition)` for "has lasted N minutes" across restarts. | Quiet hours written twice, line for line; 4 time-window checks; "away for N minutes" twice. | — |
| **Files for other programs.** `ctx.blob(buffer, { type, ttlMs })` returns a URL on the runtime's server; the runtime knows its own address, local and public. | A route with a random key and an expiry written 3 times. The only two uses of `ctx.env` in the house build this URL, and 3 settings repeat it. | No service declares `runtimeUrl`. |
| **Routes.** A schema, a size limit before the body is read, and a command offered as a route. | One route duplicates a command with a second error mapping; one webhook has no check at all. | — |

### 3. Links to devices and outside systems

Seven services hold a link (HomeKit, webOS, a camera's API, miIO over UDP, a voice daemon, two HTTP
polls). Side by side, the four device links each lack something another has: 1 closes its session
and waits for it, 1 has a watchdog, 1 backs off, and 1 does not check the dry run and opens a real
session in it.

| What | Seen | Done when |
|---|---|---|
| **`requires: { settings, secrets }`.** Without them the runtime keeps the service idle, sets `state.error`, logs once, and refuses its commands with the reason. `$meta` lists the secret names. | The same "no host, no secret, dry run" chain in 5 services. Secret names live only in comments. | A new integration writes none of it, and `ctl describe` lists the secrets a service needs. |
| **Transports from `ctx`.** UDP, WebSocket and streaming HTTP (`as: "stream"`), and `insecure: true` for self-signed devices. The harness fakes them, a dry run blocks them, a stop closes them, `$wiring` shows them. | 4 swappable transports in 4 shapes, 710 lines of fakes, a "socket whose messages arrive later" built twice. Two libraries call `fetch` directly because `ctx.http` cannot stream or accept a self-signed certificate. | A link cannot send in a dry run or stay open after a stop, by construction. |
| **A managed link.** Connect, reconnect with backoff, say an error once, `connected` and `error` in state, close politely then for good, a watchdog by default. Built on `ctx.loop`. | The comparison above. One link retries every 5 s all day; one warns every minute while its device is away. | The four device links share one lifecycle. |
| **A `device` contract.** State `connected`, `error`, `info`; event `changed { field, value, before }` from the runtime's own state diff; command `refresh`. | Five names for "can I talk to it" (`available`, `connected`, `reachable`, `online`, `stale`); `changed` built twice with different field names; three ways to switch something on. Only Zigbee devices are under `device/`, so `ctx.states$("device/+")` misses the doorbell, the TV and the camera. | A service that provides `device` is checked against the contract at start. |
| **Several devices from one service.** Children made with `ctx.provide` from a list in settings. | Two vacuums as hard-coded names; a second camera would mean copying a 552-line file. `ctx.provide` is used by no service of the house. | A second device of a kind is one more entry in a setting. |

### 4. Driving things

`holds` answered "several rules, one light". The house shows the three questions that come after it.

| What | Seen | Done when |
|---|---|---|
| **An order that is confirmed.** A helper beside `holds`: what is wanted, send, confirm from the device's state, retry, tell someone, and say when it answers again. | Written 4 times in 4 shapes: 170 lines in the lights automation, a single check in heating, a retry in a third, an in-flight flag in a fourth. The cause is in `z2m`: `set` publishes and answers `{ sent }`. | `z2m`'s `set` can wait for the report that confirms it, and the four services use one helper. |
| **Ownership and manual orders.** "Switch off only what it switched on", and "a manual order holds until the situation changes". | The first is a rule in `AGENTS.md` with no helper, written twice with its own detection of a change by hand. The second exists in 3 shapes. | Part of the same helper. |
| **A lease.** One service lends what it drives to another, until a time, renewed. | 4 cases: light zones lent to scenes (76 lines on the lender's side), a sound meter and a spotlight kept on by renewing. The borrower is identified by its display label, so anyone can take a lease back. | `lease` on the lender's side uses `meta.from`; `renew` on the borrower's side is one call. |
| **A light is more than `set`.** Level in percent, colour as hex, a fade, in `z2m`'s `set` and in a `light` contract. | Percent to 254 converted in 3 places. Colour orders bypass the device service and publish to Zigbee2MQTT directly, because `set` does not declare `color.hex`. | No service publishes to `zigbee2mqtt/<device>/set`. |
| **`wakeAt` for everyone.** | The most used part of `holds`: one automation feeds it 12 deadlines, most of them not holds; another re-implements it. | It is documented on its own, apart from holds. |

### 5. People: notices, chat, the assistant

`ctx.notify` is used twice in 22 services. The other 14 sends call the chat service by name, because
they need what `notify` lacks: who is told, a button, an edit, a second target.

| What | Seen | Done when |
|---|---|---|
| **Notices with an audience and several targets.** `ctx.notify(text, { to: "owner" \| "house", buttons, photo, silent })` reaches every notifier that takes that audience, and answers a reference that `edit` and `answer` accept. | A helper that sends to two targets by `if`; the second target does not provide `notifier` so that `ctx.notify` will not pick it; the same `chat` setting declared in 4 services; five different answers to "the send failed". | The house's helper for two targets is deleted. |
| **A durable outbox.** A notice that must arrive is retried with backoff until a deadline, across restarts. | Retries kept in memory for up to a day; an outage notice dropped, then "back" sent alone. | — |
| **Alerts.** `raise(key, text)` and `clear(key)`: tell once, remind, acknowledge, respect quiet hours, say when it is over. | Built 3 times (batteries, service health, image updates), 55 lines in one. | — |
| **Chat commands and buttons declared in the spec.** They go in `$meta`; the chat service routes them, namespaces button data and answers the press. | A prefix filter for its own buttons in 8 services; a `register` call in 5; 60 lines in the chat service to forget commands of services that are gone. A registered `/lights` hides the generated `/lights settings`. | A service declares `chat: { commands, buttons }` and filters nothing. |
| **Contracts written once.** `notifier`, `chat`, `device`, `light`: commands, events and state, checked at start, and typed (`Providing<"light">`). | The notifier's arguments are declared 4 times: two services, a helper and the harness's stand-in. Test fakes of one service already answer in three different shapes. | The harness builds its stand-ins from the contract. |
| **`$meta` for surfaces.** A command's `kind` (action, query, config, internal), `confirm`, a line for people (`summary`), a hint for models apart from `doc`. | The assistant keeps a list of commands to skip, and misses two that only services should call. One service hand-writes the summaries of five others. Two generators of LLM tools: the assistant's, and a shallower one in `ctl`. | One `toolsFromMeta` in the runtime, used by both; no skip list. |
| **The house's facts in `home`.** People and who the owner is, quiet hours, who is at home, shared addresses. | Quiet hours as the same two settings in 2 services and as constants in a third; "owner" defined twice; the same media server address set in 4 services; presence computed inside heating and read by lights. | A service refers to a house setting and does not declare its own copy. |

### 6. The test harness

The tests are already dense: about 35 % scenario, 30 % assertions, 15 to 20 % setup. These items cut
3 to 5 % of their lines. The reason to do them is strength: today a failing test can leak a fake
transport into the next, and a "dry run" test does not block HTTP.

| What | Seen | Done when |
|---|---|---|
| **`t.swap(io, fake)`**, undone when the harness closes. | 7 files swap a transport in 4 ways; one never restores it, one restores only if the test passes; 54 `try … finally` blocks. | — |
| **`harness({ dryRun: true })`**, the same dry run as the real host. | 4 files set an internal flag, two different ones; neither wraps HTTP. | — |
| **A richer chat stand-in.** `chat.failing()`, `chat.delay(ms)`, `chat.press(data)`, `chat.command("/x")`, the `file` command and the `voice` event. | 9 of 22 test files build their own chat fake because `t.notifier()` cannot fail or wait. | — |
| **Waiting.** `t.settings(id, patch)` returns when the new instance runs; `t.call` settles what the command started; `t.until(predicate)`. | Every one of 25 settings changes is followed by a guessed `advance("100ms")`; about 40 `settle()` calls after a call or an event; polling loops. | — |
| **Recorders.** `rec.of(command)`, the result of each call, `rec.order()`, `rec.since(mark)`. | 45 inline filters and 10 private helpers for "the arguments of `send`"; 51 message ids written as literals because results are not kept. | — |
| **Typed.** `t.state`, `t.call`, `t.events` typed by `Services`; `t.fake<"id">` checked against the generated contract; `Fake`, `Device`, `Notifier` exported. | 221 `: any` in tests. No test gains anything from `services.d.ts`. | — |
| **Small.** `t.stop(id)`, `t.reload(spec)`, a graceful stop, `t.meta(id)`, `t.health(id)`, `harness({ store })`, `t.mqtt.on(filter, reply)`, an HTTP rule that can be removed or answer in sequence, `device.silent()`. | Each done by hand in 2 to 12 places. | — |
| **Live checks.** `spawnRuntime`, `cleanRoot`, `waitFor`, `check` in one module. | Five copies: two in the house, three in `test/`. | — |

### 7. A services directory as a project

| What | Seen | Done when |
|---|---|---|
| **One command: `check <dir>`.** Format, lint, types (devices included) and tests of a services directory. | The house's loop is two long commands. Plain `npm run types` leaves the Zigbee devices out, and its lights automation then fails to compile. `npm run lint` reports 114 errors, in the house's files. | `npm run check` passes or fails for the directory as a whole, in a checkout and in the container. |
| **Lint what the reviews found.** A cast on a literal service id; a store changed in place; a subscription outside `ctx.react`. | About 30 `as any` on literal service ids, most of which the generated types already cover. | — |
| **Where hand-run tools go.** A `tools/` directory inside a services directory, not watched. | A pairing script in `lib/` restarts the runtime when edited. | — |
| **An end-to-end test of the starter on a throwaway broker, in CI.** | — | — |
| **A tagged release with the image on GHCR.** | — | — |

## Later

**Integrations as packages.** Installable into a services directory, like Node-RED nodes. The house
has written the first candidates, most of them already general:

| Candidate | State |
|---|---|
| Telegram (bot API, commands generated from `$meta`) | General. The framework already assumes its contract in the harness and in the dry run. |
| Service health to the owner (watchdog events) | General, 98 lines. |
| Weather (Open-Meteo, from `home`) | General, 119 lines: a sibling of `sun`. |
| LG webOS TV | General, with its pairing tool and fake. |
| HomeKit controller link, Tapo camera client, miIO client, FCM client | General libraries; the services on top are for one model each. |
| go2rtc recorder with pre-roll | General; needs streaming `ctx.http`. |
| Zigbee battery monitor | General once its thresholds are settings. |

Two things block all of them: a way to translate what people read (states, errors and notices are in
the house's language inside otherwise English code), and themes 2 and 3, so that a package is not
published with the boilerplate in it.

**Platform**

- Per-service broker ACLs, and `access: "owner"` enforced by the runtime. Today it is advisory: only
  the chat surface honours it.
- A durable trace: kept across restarts, queried by time, with the cause kept across a durable
  timer and across a device's answer.
- A history service (state over time).
- A client app or panel that builds its UI from `$meta` (needs theme 5's `$meta` and contracts).
- Store that is private: `$store` is readable by anyone on the broker, and one service keeps device
  registrations there for want of another durable place.
- Hot reload without keeping old modules in memory.
- A docs site.

## Not planned

Looked at, and left where it is.

- **A helper for foreign `cmd` → `state` topics** (`compatTopics`). Written in 4 services, but it
  serves a migration and goes away with it.
- **A reducer framework.** One automation is a pure engine with an interpreter of its effects, and
  it is the cleanest to test. It needs nothing from the framework.
- **A durable queue with retry**, a date picker for chat, a per-service "enabled" switch: each seen
  once.
- **A visual flow editor.** The studio draws the code; the code stays the source of truth.

## Open decisions

1. **Contracts: schemas or names?** Themes 3, 4 and 5 assume schemas (`device`, `light`, `notifier`,
   `chat`), checked at start. Each one becomes an API to keep stable. Recommended: yes, starting with
   `notifier` and `device`, which already have several implementations.
2. **Tuning: `settings` or `store` + `config`?** Recommended: settings, once `live: true` exists; then
   remove `config` from the examples.
3. **The language of what people read.** Recommended: English in integrations and packages, with one
   table of texts per service that a services directory can override.
4. **Which package first.** Recommended: Telegram, because the harness and the dry run already depend
   on its contract.
