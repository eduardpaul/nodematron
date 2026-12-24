# Changelog

What each release changed, newest first. "Check before you upgrade" lists what behaves differently
for services that already run; everything else adds to the API. The reasoning behind the items:
[docs/roadmap.md](docs/roadmap.md).

## Unreleased: 1.1.0

`version` in `package.json` is 1.1.0; the tag `v1.1.0` (and its image on GHCR) follows once this
has run in a house for a while.

### Check before you upgrade

- **`ctx.provide` refuses an id that already runs.** A second copy used to start and fight the
  first over its device. Children that come from a list: `ctx.provideAll(specs)`.
- **An equal `setState` publishes nothing.** A service whose every report is news (a device mirror)
  declares `alwaysPublish: true`.
- **A setup that throws leaves nothing behind**: no handler of it runs and nothing it wrote is
  published. Before, a half-started service could act.
- **Each service holds one more broker connection**, whose last will sets its `$status` to `offline`
  after a `kill -9`. `STATUS_WILLS=0` goes back to one connection for the runtime.
- **`trace`**: its state is `{ durable, since, bytes, error }` (it was `{ kept }`, which never
  changed). It no longer keeps `$log` and `$wiring` messages, and keeps 300 characters of a payload
  (it was 120). The image sets `DATA_DIR=/app/data`, so a house that runs `trace` in Docker now
  writes up to 100 MB there: add the `nodematron-data` volume of `docker-compose.example.yml`, or
  the trace is lost with the container.
- **`ctx.notices.edit` and `delete` skip a notifier that has no such command** (they are optional
  in the contract), instead of calling it and logging a warning.
- **`lib/alerts.ts`: a reminder the notifier refused is tried again `retryMs` later.** It used to
  be dropped until something else woke the service.

- **The broker's queue limit.** Mosquitto drops what is over 1000 messages waiting for one client,
  without a word, and the runtime is one client for the whole house. The compose example and the
  dev broker now set `max_queued_messages 100000`: add that line to a broker of your own.

### TypeScript 7.1

- **The studio and `WATCH=check` check a file through TypeScript's API** (`typescript/async`), new
  in 7.1. The text is a layer over the disk: no hidden file appears next to the service, and the
  errors come as data instead of as `tsc`'s text. The second TypeScript (5.9), kept as a fallback, is
  gone.
- **One parser.** The studio also reads the services' code with TypeScript (`studio/syntax.ts`);
  `oxc-parser` is gone. The compiler that parses is a child process of ~25 MB that starts when the
  studio is used and ends after 30 s without work. `reflect`, `edit` and `loadAll` answer promises.
- **A file with a syntax error keeps its drawing**: the studio shows what could be read next to the
  errors, instead of nothing. (A structured edit still refuses a file that does not parse.)
- **Comments in the studio**: one of several `//` lines shows whole (it was the last line), and one
  at the end of a line stays with that line instead of going to the next field.
- **The framework type-checks under every strict option** (`exactOptionalPropertyTypes`,
  `noUncheckedIndexedAccess`, `noImplicitAny`…), so a services directory can turn them on in its own
  `tsconfig.json`: it checks the framework's source under its own options. A `tsconfig.json` from an
  earlier starter keeps working. The starter's now has `"target": "es2025"` and
  `verbatimModuleSyntax`, and no `moduleResolution` (`"module": "preserve"` implies it).
- `Msg.props["x-id"]` is typed as always there, which it is.

### Bun 1.5.0

- The pinned Bun, in the images, `npm run setup` and CI (it was 1.4.5). An idle runtime takes ~10 %
  less memory; the images are ~60 MB bigger, most of it Bun's own binary.

### Dependencies

- `mqtt-packet`, which the runtime imports, is in `package.json`. It was there only because `mqtt`
  brings it: an install that keeps packages apart (`bun install --linker isolated`) did not start.
- The workflows' actions run on Node 24. Dependabot proposes updates once a month.

### Faster

The same house (`bench/house.ts`: 40 devices, 30 automations) on 1.0.0 and on this version; the
table is in [docs/runtime.md](docs/runtime.md#speed).

- **A message goes to the handlers of its subscription**, found by the subscription identifier,
  instead of past every handler of the house; matching a topic makes no arrays. In memory the
  runtime does nearly 8 times the turns a second (the tests run on that); through mosquitto, where the
  broker is most of the time, 8 % more.
- **The trace keeps a message outside its turns.** A house with `trace` does 77 % more turns a
  second through mosquitto than on 1.0.0, also while it writes to disk.
- **One timer watches a service's turns** instead of one per turn.
- `bench/house.ts` measures a checkout against another, in memory or through a broker.

### Looking back

- **A durable trace.** With a data directory (`DATA_DIR`) `trace` writes the house's messages to
  files by the hour and outlives a restart and a crash, as far back as its settings `keepDays` (7)
  and `maxMb` (100) allow. `why` takes `at` (how it was then); the new `query` command answers a
  span of time, filtered by topic, service or text. A cause survives a durable timer (it keeps the
  id of what armed it) and a device's answer (a report right after an order to the same device is
  taken as its answer, and marked as a guess). The foreign topics it follows are its setting
  `foreign`.
- **`ctl why <id> --at <when>`** and **`ctl trace [id | mqtt:<filter>] [--from] [--to] [--limit]`**.
  A time is `03:10`, `2h` (ago) or a date and time.
- **`ctl backup [file | -]`** writes every service's state and `$store` (settings, durable timers,
  notices waiting) to one JSON file, while the house runs. **`ctl restore <file | -> [--only a,b]
  [--dry-run]`** puts them back, and refuses a service that runs.
- **`integrations/lib/journal.ts`**: lines in files by the hour, read by time, pruned by age and
  size, made for their owner only; `memoryFiles()` for tests.
- A retained message made while the trace was not listening (it started later, it was stopped) is
  written when the trace next sees it, with the time it was made, and once.

### People

- **`ctx.notify(text, { per })`**: what only one notifier takes (`per: { push: { kind: "alarm" } }`),
  so a notice to every target is one call. A durable retry keeps it.
- **`ctx.notices.answer(press, text)`** answers a pressed button through the chat it came from.
- **Alerts in groups** (`lib/alerts.ts`, `group: { title, freshMs }`): one notice for a family of
  alerts, edited as they come and go; a later alert, a reminder and the end are new notices,
  because an edit makes no sound. The notice lists every active alert, also one that waits for
  the quiet hours to end, and the group is over when none is left; a notice that can no longer be
  edited is replaced by a silent one.
- `ctx.notify` to an audience through several notifiers, with a durable `$outbox`;
  `ctx.notices.edit` and `delete`; `lib/alerts.ts` (raise, remind, acknowledge, quiet hours, clear);
  contracts `notifier`, `chat`, `device`, `light` checked at start; `$summary`; `toolsFromMeta` and `ctl tools`;
  `home` holds people, the owner, quiet hours and shared addresses (`fromHome`).

### The service kit

- Memory per instance (`local`), `ctx.background`, `ctx.sleep`, `ctx.signal`, `ctx.alive`,
  `ctx.loop` (never overlaps, backoff, beats a watchdog, `now()`, `in(ms)`), `ctx.latest`,
  `ctx.until`, `ctx.restart()`, `CtxOf<typeof service>`.
- Settings: `live: true` (changed in place), formats `time`, `url`, `datetime`, `pattern`,
  `validateSettings`, `fromHome`. `storeVersion` with `migrate` (which can move a value into a
  setting); timers by key; `volatile` state fields.
- Links: `requires: { settings, secrets }`, `ctx.udp`, `ctx.ws`, streaming HTTP, `ctx.link`
  (reconnect with backoff, `connected` and `error` in state, `quiet`, `now()`), `ctx.provideAll` and
  `ctx.unprovide`, a `device` contract with `changed` events.
- Calls with `{ by, via, timeoutMs }` and `CallError` codes; argument defaults; routes with schemas
  and `maxBytes`, commands as routes; `ctx.blob` and `ctx.url`.
- Driving things (`lib/drive.ts`): orders that are confirmed from the device's state and retried,
  "switch off only what it switched on", manual orders, leases. `z2m`'s `set` takes a level in
  percent, a hex colour, a fade, and can wait for the report.
- Helpers `lib/keep.ts` (bounded and expiring collections) and `lib/time.ts` (`inWindow`, `nextAt`,
  `since`, `hhmm`, `hhmmss`); `personName(from)` in `lib/chat.ts`.
- `ctx.watch(id, fn, { fields })`: only when those fields change, not for every report of a device
  (with `changesOnly`, not for the replay at a start either).
- Timers that say when they are due: `timers: { x: { due(ctx), run(ctx) } }`, armed, moved or
  cancelled by the runtime after every turn. The studio draws them as timers.

### Running and changing a house

- A changed helper reloads only the services that import it; `WATCH=check` type-checks a file
  before loading it; `$runtime/<id>/reload` says what each reload did; `$log` per service.
- A services directory anywhere: its files import the framework as `"nodematron"`, and get the one
  that runs them (`runtime/pin.ts`).
- `npm run check [dir]`: format and lint, a review of the code, types, tests. An end-to-end test of
  the starter on a throwaway broker in CI.

### The test harness

- `t.swap`, `harness({ dryRun, store, home })`, `t.settings`, `t.until`, `t.stop`, `t.reload`,
  `t.meta`, `t.health`, `t.mqtt.on`, `t.net` (fake UDP and WebSocket), HTTP rules in sequence,
  recorders (`of`, `order`, `since`), a chat stand-in that waits, presses buttons and takes commands.
- **`chat.failing(fn)`**: a notifier fails only the calls a function picks, by their arguments or
  command (the sends to one chat, only the edits).

### Fixed

- `ctx.every` skips a tick while the last one is queued or running.
- A store changed in place is saved at the end of the turn.
- A dry run answers a blocked request with `dryRun: true`, and sends one marked `read: true`.
- The fake HTTP client honours `timeoutMs` and `as`. `ctx.get` shows in `$wiring`.
- A device unpaired while the runtime was down is no longer advertised.

## 1.0.0 (3 December 2026)

The first public release: the runtime (services with retained state and store, durable timers,
schedules, settings, secrets, watchdogs, hot reload, dry run), the test harness, the studio, `ctl`,
generated types, the built-ins `sun`, `home`, `trace` and `z2m`, and the image on GHCR.
