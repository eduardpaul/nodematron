# A UI for the runtime: UX and product analysis

2 Dec 2026. This is an analysis, not a build. Line references are to the code as of today: `runtime/host.ts`, `runtime/bus.ts`, `runtime/main.ts`, `services/*.ts` (since moved: the built-ins to `integrations/*.ts`, the rest to the owner's services directory), `tools/ctl.ts`. Observations about live data come from the retained messages on the POC broker (read only).

> **Status update (same day, after this analysis was written).** The type generation that ran in parallel closed part of §2.2:
> - **`$meta.state` is now a schema** (`TypeSpec` per field, inferred from the defaults, corrected with `types`), not a list of names.
> - **Devices describe their readable state** from the exposes: types, units and ranges, plus `openState` for fields they report without describing them.
> - **Events can describe their payload** (`{ doc, payload }`), and **commands can describe their result** (`returns`).
> - **A bulb's `color` state merges its xy and hue/saturation fields.**
>
> Still open from §2.2: z2m's `category`, `confirm`/`audience`, contract schemas, titles, liveness, and composite *args*.
>
> Line numbers below refer to the code before that change; `host.ts` has moved. See README, "Types from $meta".

## TL;DR

- **Most of a useful UI can be generated.** `$meta` + retained state + events + `trace` already give a service list, command forms with validation, live state, an event timeline and a "why" chain. Telegram's `/help` and `ctl tools` prove it already works for two other surfaces.
- **It falls short in two places, and the live data shows both.** First, state is not described: `$meta.state` is a list of key names, so there are no types, units or readable device fields. Second, nothing separates what a household member should see (switch the light) from what only the owner should see (`factory_reset` on the thermostat, `trace`, `z2m`, the Zigbee dongle).
- **Close the gap with about 9 optional keys, read by every surface (web, Telegram, LLM tools, later HomeKit). They carry no layout.** Most values can be *derived* (Zigbee2MQTT already sends units and `config`/`diagnostic` categories, and `z2m.ts` throws them away), so you write hints only for exceptions. A short `home.ts` handles curation (rooms, what goes on the home page) as code, not as a drag-and-drop editor.
- **"Why did the light turn on at 3 am" can't be answered today.** The trace lives in memory (5,000 entries, lost on restart), can only explain the *latest* state, loses the cause across a durable timer, and stops dead at Zigbee2MQTT. Fixing that is runtime work, not UI work, and it should come first.
- **Architecture: a small `ui` service inside the runtime** (HTTP + SSE + `POST /call`, static SPA from disk). The broker stays local. That is a few MB inside the existing process; a separate Bun process would cost about 30 MB. Browser-to-mosquitto over WebSockets is simpler, but it puts the broker on the network and pushes all access control into mosquitto, where `$store` is readable by everyone today.
- **Phases:** (0) runtime fixes for trace, liveness, logs and state specs → (1) owner's console (generic) → (2) household home page/PWA (generated + `home.ts`) → (3) behaviour views (runs, dependencies, stream taps, dry-run, replay) → (4) maybe HomeKit from contracts and LLM-assisted authoring. No visual flow editor.

---

## 1. Users and jobs

| Who | Jobs | What they use today | What they need from a UI |
|---|---|---|---|
| **Household member, on a phone** | "Is the heating on?", "switch the entrance light off", "who rang?", get told about low batteries | Telegram `/casa` panel (hand-written: `node-red/telegram/bot.js:526`: one line per area + buttons), the Home app through the HomeKit bridges, Alfred by voice | Rooms, big buttons, plain words in Spanish, no ids. Nothing that can break the house (`factory_reset`). Fast to open. Notifications stay in Telegram. |
| **The author (the owner)** | Write and tune automations, see state change after a save, try things without waiting for night, change settings (`entrada config seconds=…`) | VS Code + hot reload (0.47 s), `ctl ls/state/call/why`, the runtime log, MQTT Explorer | Live state of the service being edited, reload errors where the code is, a way to fake inputs (`sun override` exists, `luz/test` in luz.js is hand-written), see what a stream is doing while tuning `gapSeconds` |
| **Someone debugging** ("why did the light turn on at 3 am?", "why did it *not* turn on?") | Find the event at a given time, follow its causes, see what the automation decided and why it skipped | `ctl why entrada` (last state only) | Search by time and service, a causal tree with timings, the decisions an automation made (including "skipped: it was day"), who pressed what (`x-by`) |
| **New user installing the product** | Point it at a broker, see their Zigbee devices appear, connect Telegram, write the first automation | n/a | A health page (broker, runtimes, integrations), devices appearing automatically (z2m already does it), a template for the first automation, clear errors |

These people want very different things. The household page and the owner's console should be **two views of the same data**, not one UI with permissions on top.

## 2. What the model gives for free, and where it stops

### 2.1 Free today

| Source | Where | What a generic UI gets from it |
|---|---|---|
| `$meta`: id, kind, title, doc, provides, commands with `ArgSpec`, events with doc, runtime, version | `host.ts:91-98`, `ArgSpec` at `host.ts:13-14` | Service list grouped by kind or contract. A **form per command**: enum → select, number with min/max → slider/stepper, boolean → toggle, `nullable` → "none" option, `unit` shown. Client-side validation identical to the server's (`validate`, `host.ts:31-45`). |
| Commands without required args | `telegram.ts:38` already makes them buttons | One-tap quick actions (`entrada on/off/auto`, `baterias forget`) |
| Retained `state` | `home/<id>/state` | Live state card; current value on connect, without asking anyone |
| `$store` (incl. `$timers`) | `host.ts:234-243` | "Off in 3:12" countdowns for durable timers; current config values |
| Events | `home/<id>/event/<name>`, doc strings like `"Motion at the door started or ended: {value}"` (`doorbell.ts:9`) | Live timeline per service; the `{…}` placeholders already read as sentence templates |
| `x-id`, `x-cause`, `x-src`, `x-by`, `x-via` | `bus.ts:147-155`, `ctl.ts:14`, `host.ts:108` | Causal chains (`trace why`, `trace.ts:11-23`), "by whom / from where" |
| Runtime as a service, LWT, manifest | `main.ts:217-233`, `main.ts:246-253` | Health page: runtimes online/offline, RSS, uptime, service count |
| Same metadata → Telegram and LLM tools | `telegram.ts:23-58`, `ctl.ts:16-37` | Proof that generating surfaces from `$meta` works. The web UI is the third. |

A fully generic UI built from this is roughly "MQTT Explorer that understands services": typed forms, live state, a why button. That is already better than anything the owner has for debugging, and it costs nothing per new service.

### 2.2 Where it stops (seen in the live data)

| Gap | Evidence | Effect on a UI |
|---|---|---|
| **State is undescribed** | `meta()` publishes `state: Object.keys(spec.state)` (`host.ts:96`). Devices declare only `available` (`z2m.ts:35`), so `device/luz-entrada` advertises `["available"]` while its state carries `state`, `brightness: 200`, `linkquality`. | No types, units or ranges for display. `brightness 200` is shown raw (0..254), not 79 %. Fields are only discovered once a value arrives. |
| **Device metadata is thrown away** | Zigbee2MQTT exposes carry `unit`, `access` (readable vs settable) and `category` (`config`/`diagnostic`): e.g. `power_on_behavior: config`, `battery: diagnostic`, `linkquality: diagnostic` (`testdata/bridge-devices.json`). `settable()` keeps only settable fields and drops `category` (`z2m.ts:6-16`). | The UI can't hide noise (`linkquality`, `voltage`) or move settings (`power_on_behavior`) out of the main controls. Home Assistant uses the same `entity_category` for exactly this. |
| **Dangerous next to everyday** | `device/termostato` → `set` mixes `current_heating_setpoint` with `factory_reset` ("Full factory reset, use with caution!"). `humo-cocina` → `set` includes `siren_for_automation_only`. | A generated form, the Telegram surface and the LLM tools (`ctl tools`) all offer a factory reset with nothing in between. |
| **No audience** | `/help` lists every service with commands (`telegram.ts:26-31`): `trace`, `runtime/main`, `z2m`, every device's `set`. | Fine for the owner, but no use to a household member. |
| **Titles aren't names** | Device title is vendor + model (`z2m.ts:33`): `luz-entrada` and `luz-jardin` are both "Innr Smart Bulb Colour E27 1200lm". | Two identical cards. The friendly name (the useful part) is only in the id. |
| **Contracts are bare strings** | `classes()` (`z2m.ts:18-26`) gives `light`, `climate`, `battery`, `motion`. The smoke alarm `humo-cocina` is just `device, battery`. `entrada` (a light, really) provides nothing. No contract says which fields a `light` has. | A widget for `light` has to guess field names (`state: "ON"` for z2m, `on: true` for `entrada`). |
| **Composite args collapse** | `color` becomes `{type:"object"}` (`z2m.ts:13`). `x`, `y`, `hue`, `saturation` are unbounded numbers. | No colour picker; four meaningless number fields. |
| **Liveness is misleading** | Live now: `home/$runtime/main/status = offline` (the LWT fired), but every service still has `$status = online`, `runtime/main` included. A single MQTT connection per runtime means there's no per-service LWT (`bus.ts:70-78`, `main.ts:217`). `host.ready()` already derives the truth (`host.ts:296-306`). | A UI that trusts `$status` shows a dead house as healthy. It must compute *online = `$status` online AND `meta.runtime` online*. Better: the runtime marks its services offline on clean stop, and documents the rule. |
| **Events and results untyped** | Events are `name → doc string` (`host.ts:20`). Command results are anything. | The timeline can show payloads as JSON only. Typegen has nothing to type `event$` with. |
| **State as JSON for humans** | Telegram's service view is `JSON.stringify(st)` (`telegram.ts:40`) | The `/casa` panel works because each line is hand-written (`heatLine()`, `luzLine()`…). Generic surfaces need a **one-line summary** per service. |

### 2.3 The minimal metadata, and how to avoid the 80 % trap

The rule: **hints describe meaning, never layout.** No positions, sizes, colours, card types or per-widget config. A hint must be useful to at least two surfaces (web + Telegram, or web + LLM), otherwise it doesn't go in `$meta`. Every hint has a default derived from something that already exists, so you only write exceptions.

| Hint | Where | Default (derived) | Used by |
|---|---|---|---|
| `state: { field: FieldSpec }` (was: list of names) | service | Typed from `spec.state` defaults (`false` → boolean); devices from readable exposes; or emitted by the typegen from the TS type | Web cards, Telegram view, typegen, LLM context |
| `FieldSpec` = `ArgSpec` + `format?` (`percent`, `datetime`, `epoch-ms`, `duration-s`) + `category?` (`config` \| `diagnostic`) | state fields and args | z2m `unit`/`category`, z2m brightness 0..254 → `percent` | Same renderers for state and args: one vocabulary |
| `area` | service | z2m device `description` or the `home.ts` map | Grouping by room; Telegram `/casa`; LLM ("the kitchen light") |
| `icon` | service | From contract (`light` → bulb) | Web only, so it's optional and fine without it |
| `audience: "home" \| "admin"` | service | `home` if it provides a known household contract or has a `primary` command; `admin` for `runtime`, `integration`, `service` kinds | Home page, `/help` for non-owners, which LLM tools Alfred gets |
| `summary: "<state field>"` | service | Contract formatter (`light`: "Encendida · 79 %") | The `/casa`-style line, card subtitle, notifications. The *service* writes the text in code: no template language. |
| `primary: true` | command | Commands without required args, for `home` services | Quick-action buttons (web, Telegram) |
| `confirm: "<question>"` | command | `factory_reset`-like names from z2m (a list in the z2m integration) | Web dialog, Telegram "are you sure" button, LLM tool requires an explicit confirmation |
| `category: "config"` | command | z2m `config` args → separate `configure` command | Hidden behind "settings" in every surface |

**Contracts as schemas** (one small file per contract in the runtime, not per service): `light` = state `{on: boolean, level?: percent, ...}` + commands `{on, off, set{level, colour?}}`. That is what lets one light widget, one Telegram line, one HomeKit accessory and one LLM tool description work for z2m bulbs and for `entrada` alike. The z2m integration maps `state: "ON"` → `on: true`. Typegen benefits too: `ctx.call(x: Light, "set", …)` is typed by contract, not per device. This is the biggest decision in this document: without contract schemas, widgets guess field names; with them, the generic UI covers lights, climate, motion, battery and smoke for free.

**What stays out:** dashboards, card ordering, colours, conditional visibility, widget options. Home Assistant's YAML dashboards with custom cards are where users spend the 80 %. Here, the one place for curation is `home.ts` (§7.2): code, a dozen lines, optional.

## 3. Visualising behaviour

### 3.1 "Why did the light turn on at 3 am?" Today vs needed

`trace why` walks `x-cause` back from the **last** message on a topic (`trace.ts:15-21`). For the 3 am question, today:

1. **The log is in memory, 5,000 entries** (`trace.ts:4`), lost on restart. At 1 msg/s that is 83 minutes. Measure the real house's rate before choosing retention.
2. **It explains only the latest state.** If the light switched off at 3:05, the 3:00 "on" is no longer reachable through `why`.
3. **The cause is cut by durable timers.** A timer fires with a fresh root cause `timer-…` and `src: entrada:timer:off` (`host.ts:119`). Who *set* the timer isn't stored in `$timers` (`host.ts:237-238`), so "off at 3:05" can't be traced back to "doorbell at 3:00".
4. **It stops at Zigbee2MQTT.** `device/luz-entrada/state` is caused by the foreign `zigbee2mqtt/luz-entrada` report (`z2m.ts:41`), which carries no user properties. The `…/set` that caused it is never linked, so `why device/luz-entrada` ends at "Zigbee2MQTT said so". (It works for `why entrada` only because that state was written by the automation.)
5. **"Why not" is invisible.** `lightFor` returns silently when it is day or manual (`entrada.ts:24`). `ctx.log` goes to stdout only (`host.ts:60`).
6. **`x-by` is not recorded.** Commands carry `x-by`/`x-via` (`ctl.ts:14`, `host.ts:108`), but trace entries don't keep them (`trace.ts:5`), so "who switched it on from Telegram" is lost.

Fixes, all in the runtime, all cheap:

| Fix | Cost |
|---|---|
| Persist trace entries (`node:sqlite` / `bun:sqlite`: both built in, so no dependency and the code stays runtime-neutral), batched inserts every few seconds, retention by days; index on time, topic, id, cause | One file; ~10–50 µs/insert in batches; disk writes every N s, not per message (SD-card wear, as with mosquitto autosave). Payloads of foreign high-rate topics can be dropped or truncated (already truncated at 120 chars, `trace.ts:30`). |
| `why` with `at` / `from`-`to`, and a `run` query: the tree of everything caused by one root id (children by `x-cause`) | Query-time only |
| Store the setting cause in `$timers[name].cause`; fire the timer with `x-cause` = that id | A string per timer |
| z2m integration: link a device report to the `set` it sent within ~2 s with matching fields (cause = the set's id) | A small map per device |
| `ctx.log` / a `ctx.note("skipped: day")` published as non-retained `home/<id>/$log` with the current cause; reload errors (`host.ts:337,350`) as `home/$runtime/<rid>/log` | One publish per line (5–8 µs) |
| Record `x-by`/`x-via` in trace entries | Two fields |

With these, the debugging view is a **run waterfall** (Grafana/Tempo style): `hap/doorbell/event/press 0 ms → doorbell/event/press 1 ms → entrada: note "dark, auto" → device/luz-entrada/cmd/set 4 ms → zigbee2mqtt/luz-entrada/set 6 ms → zigbee2mqtt/luz-entrada (ON) 36 ms → … timer off set (due 3:05) → 3:05 timer fired → set OFF`. It answers the question in one screen, and it answers "why not" when the automation took notes.

### 3.2 Dependency graph

Derivable at runtime, no static analysis needed:

- **Watches:** every stream source goes through `stream()` (`host.ts:161-168`) with a concrete MQTT filter. Record the filters per instance.
- **Calls:** `ctx.call` (`host.ts:226-232`) records `(target, command)`. `ctx.notify` records the contract (`notifier`), drawn as an edge to "whoever provides notifier".
- **Emits/publishes:** `ctx.emit`, `ctx.mqtt.publish` record topics.

Publish as retained `home/<id>/$deps` (it changes rarely; `$meta` is published before `setup` runs, `host.ts:81-88`, so it can't live there). Calls are only known once they happen: show those edges as "seen" with a last-used time. Wildcards (`baterias` watches `device/+`) and contracts are drawn as edges to a *group*, not to 30 devices.

Cost: a few `Set`s per service, one retained message per change. Useful for "what breaks if I remove `sun`", for spotting automations that fight over the same device (two services calling `device/luz-entrada`), and for a new user to see what a template does. At this house's size (≈15–40 services) the graph is readable. With hundreds it needs filtering by focus ("neighbours of `entrada`").

### 3.3 "What is it waiting for"

| Kind of wait | Visible today? | How to show |
|---|---|---|
| Durable timers (`ctx.timer`) | Yes, `$store.$timers` (live: `entrada` has `{}` now) | Countdown per timer, with the cause that set it (fix above) |
| Recognised situations (`presence`) | Only if the service puts them in state; `entrada` does (`entrada.ts:68`) | Shown as state. Make it the documented convention: *anything worth seeing is state*. |
| RxJS in-memory timers (the gap and `motionSeconds` timers inside `switchMap`) | No | Only through stream taps (below). Not worth automatic introspection. |

### 3.4 Live marbles of a stream

Useful for one job: **tuning recognition** (gap, motion duration, guard). luz.js keeps the last presences "to tune the seconds" by hand. A marble lane per stage (`motion$`, `presence$`, `person$`, the react) over the last minutes is the visual version of that.

How, without the RxJS DevTools trap (automatic instrumentation of every operator, noisy, abandoned):

- **Automatic at the edges:** every `ctx` source and every `ctx.react` sink is already a single code path (`host.ts:161`, `196`). Tag them `<service>:<source filter>` and `<service>:react#n`.
- **Opt-in in the middle:** a `ctx.tap("presence")` operator, like `rxjs-spy`'s `tag()`.
- **Off by default.** The UI calls `runtime/<rid> debug {service, ttl: 300}`. While it's on, taps publish non-retained `home/<id>/$debug/<tag>` with value + timestamp. It turns itself off after the TTL (MQTT can't tell the runtime whether anyone is still subscribed).

Cost: off = one boolean check per value (the README measures 25–40 ns per operator against 5–8 µs per message). On = one publish per value, only for the service under inspection. Worth it, but in phase 3: the run waterfall answers more questions per hour of work.

## 4. Authoring

Code is the source of truth, and the owner already has a good editor. The UI should be **the other half of the editor loop**, not a second editor.

| Feature | Value | Verdict |
|---|---|---|
| **Live panel for the service being edited**: state, `$store`, timers, events, `$log`, reload result (ok / error with the stack, today only in the console) | High: closes the loop between save (0.47 s) and "did it work?" | Phase 1 |
| **Inject / simulate**: publish a fake event or foreign topic (`hap/doorbell/event/press`), marked `x-src: ui-sim`, `x-by` = you | High. Node-RED's inject node is the one editor feature that is genuinely used. The generic version replaces hand-written `luz/test` and much of `sun override`. | Phase 1, owner only |
| **Dry-run per service**: the runtime intercepts that service's `ctx.call` to devices and `ctx.mqtt.publish` and records them as "would have": `{ok:true, dry:true}` | High: test at night-time conditions without switching the real bulb. luz.js has it hand-written (`dryRun`). | Phase 3 (small runtime change: one flag checked in `call`/`publish`) |
| **Replay a run**: feed the inputs of a recorded run (from the persisted trace) into the edited service in dry-run, compare decisions | Medium-high, and the long-term payoff of persisting the trace. Real time only (RxJS virtual time doesn't mix with real timers); a separate `ROOT` (`main.ts:211`) gives a full sandbox. | Phase 3–4 |
| **Templates / "new automation"**: generates a `.ts` file ("when X, while dark, light Y for N min with a durable off") | Medium for the owner, high for a new user. After generation it's just code. | Phase 2–3 |
| **LLM authoring**: "describe it" → TS using the generated types and `ctl tools` → typecheck → dry-run → diff → save | High for this owner (Alfred, Claude already in daily use); the types and `$meta` are exactly the context an LLM needs | Phase 4, outside the core |
| **Browser code editor (Monaco)** | Low for the owner (VS Code Remote works). For a product, Home Assistant's "File editor" / "Studio Code Server" add-ons show people want it. Writing files from the browser is remote code execution by design. | Optional plugin, later |
| **Visual flow editor** | The owner never used Node-RED's. A diagram that is the source of truth always drifts from code or limits it. | **No.** Read-only graphs and timelines only. |
| **Config forms** for `config`-category commands (`entrada config`) | Free: they are command forms | Phase 1 |

## 5. Architecture options

### 5.1 Transport

| | A. Browser ↔ mosquitto (MQTT 5 over WebSockets) | B. `ui` service in the runtime (HTTP + SSE + `POST /call`) | C. Separate gateway process |
|---|---|---|---|
| Server code | None (a WS listener in `mosquitto.conf`) | ~200–400 lines: static files, an SSE stream of topic filters, `/call` → `bus.request`, auth | Same as B |
| Pi memory | mosquitto WS listener: small (estimate < 1 MB + per connection) | A few MB inside the runtime (estimate; measure as with the bench) | ≈ 30 MB: idle Bun is 29 MB (`README`, runtime benchmark) |
| Auth / ACL | Needs mosquitto auth for people: dynamic-security roles. Every broker credential sees `$store` unless ACLs exist; today it is `allow_anonymous true` (`broker/mosquitto.conf`). Credentials live in the browser. | Per person in the gateway; filter `$store`, `$debug`, admin services and `confirm` commands by role; the broker stays on localhost | Same as B |
| Remote access (phone outside home) | Exposes the broker through the proxy: any bug in ACLs = device control from the internet | HTTPS through the existing nginx-proxy-manager; one origin; cookies | Same as B |
| History / trace / runs | Commands to `trace` anyway | Same, plus `GET /history` streaming if needed | Same |
| Browser client | mqtt.js + a browser port of `bus.ts` (the subscription-identifier and retained-cache logic: the traps in the README apply in the browser too) | EventSource + fetch; no MQTT in the browser | Same |
| Resilience | UI works while a runtime is down | UI goes down with the runtime that hosts it. It can live in its own small runtime if wanted: services can move between runtimes | Independent |
| Multi-runtime | Natural | Natural: the registry sees every runtime's `$meta` (`host.ts:289-292`) | Natural |

**Recommendation: B.** It is the efficient choice (in-process), it keeps the broker private, and it puts the household/admin split and `confirm` enforcement in one place you control. A is acceptable for a LAN-only phase-1 console if you want zero server code, but you'd redo it for phones. Use **SSE, not WebSockets**: commands are already request/reply over HTTP, and SSE is plain HTTP through proxies. One SSE connection multiplexes all subscriptions.

### 5.2 Security notes (independent of the UI, but the UI makes them urgent)

- **Owner-only writes can't be enforced by the broker inside one runtime**: all its services share one connection (`bus.ts:70`). Enforce it in `bus.publish` (refuse `home/<other>/state` from a service handler) and use broker ACLs per *runtime* and per external client.
- `$store` is readable by every client. The gateway hides it from `home` users. Secrets never go there (already the README's rule).
- Identity for the household: **login through the Telegram bot** (a one-time link sent to a known chat; the bot already has an allowlist, `bot.js` `CFG.chats`). No passwords, and `x-by` gets a real person.

### 5.3 Frontend, offline, mobile

- **Static SPA built ahead of time, served from disk.** Preact or Lit + Vite, target < 100 KB gzipped. No SSR framework on the Pi (Next.js-class servers cost 100+ MB). Rendering cost is on the phone.
- **PWA:** installable, app shell cached. Offline mode only shows the last known state, marked stale. A home UI with no connection to the house can't do much more, so don't build offline queues for commands.
- **Notifications stay in Telegram** (the `notifier` contract). Web Push could be another `notifier` service later; it isn't a UI feature.
- **HomeKit:** for "switch the light from the phone", Apple Home (Siri, widgets, lock screen) beats any web page the owner will build. A `homekit` service mapping contracts to accessories is the real household mobile UI. It also depends on contract schemas. Its memory (HAP-NodeJS) must be measured before committing.

## 6. Prior art: what to copy, what to avoid

| Product | Copy | Avoid |
|---|---|---|
| **Home Assistant** | `entity_category` (config/diagnostic) and `device_class` + unit to choose icons and formatting: the same idea as the hints above. Areas as the main grouping; the auto-generated Areas (2025.4) and Home (2025.9) dashboards, which became the default: even HA moved back toward generated views. **Automation traces**: a stored trace per run, a step graph, and "changed variables" per step. **Context** (`id`, `parent_id`, `user_id`) is exactly `x-id`/`x-cause`/`x-by`. | Hand-curated Lovelace YAML with dozens of custom cards (the 80 %). Years of churn between curated and generated dashboards. Visual automation editor as the source of truth. |
| **Node-RED Dashboard 2.0 / FlowFuse** | PWA support; Vue widgets as plain components | UI defined by wiring a node per widget into flows: exactly the wiring cost this product exists to avoid |
| **Zigbee2MQTT frontend** | Device pages generated from exposes: proof that schema → UI works for devices | Duplicating it. Pairing, OTA and the network map stay there; link out. |
| **n8n** | Executions list per workflow with each step's input/output; re-run an execution with its data ("pin data") → replay | The canvas as source of truth |
| **Grafana / Tempo** | Waterfall of one trace by id, with durations | Running Grafana and a TSDB on the Pi for this |
| **Temporal / Inngest** | A run = a durable timeline, with "sleeping until 03:05" shown as a step; list of runs per function; Inngest's replay of past runs against new code | Their servers and databases (Temporal needs a DB cluster): the data already exists here in MQTT + trace |
| **RxMarbles / RxViz / rxjs-spy** | rxjs-spy's explicit `tag()` + inspect on demand; RxViz's lane-per-stream drawing | Automatic instrumentation of every operator (the RxJS DevTools extension) |
| **MQTT Explorer** | The topic tree as an "advanced" view | Being only that: the console must beat it with types, forms and causes, or nobody will open it |

## 7. Recommendation

### 7.1 Phases

| Phase | What | Done when |
|---|---|---|
| **0. Runtime prerequisites** (no UI) | `$meta.state` as field specs; z2m keeps `unit`/`category`/readable fields, friendly-name titles, splits `set` / `configure` / dangerous commands with `confirm`; liveness rule (runtime offline ⇒ its services offline); `$log` + reload errors on MQTT; trace persisted, queried by time and by run, keeps `x-by`; timer cause kept; z2m report ↔ set linking; `$deps` | `ctl why entrada --at 03:00` gives the full chain after a restart, including the timer and the bulb's report |
| **1. Owner's console** (generic, LAN, one admin token) | `ui` service (HTTP+SSE) + SPA: health (runtimes, RSS, services online), service list by kind/area, service page (state card from specs, command forms, live events, `$log`, timers with countdown, `$store` read-only), run waterfall / why, inject panel | You debug the next real incident from the browser instead of `ctl` + logs. Added RSS measured (target < 5 MB). |
| **2. Household home page** (PWA, remote, per-person login via Telegram) | Generated from `audience: home`, `area`, contracts, `summary`, `primary`; `home.ts` for order and picks; confirm dialogs | The `/casa` panel's content exists on the web without hand-written lines. Somebody else at home uses it unprompted for a week. |
| **3. Behaviour** | Dependency graph; stream taps (marbles) on demand; dry-run per service; templates for new automations | You tune `entrada`'s seconds from a marble view, and test a rule at noon in dry-run |
| **4. Maybe** | Replay of runs against edited code; HomeKit from contracts; LLM-assisted authoring with typecheck + dry-run; browser editor as a plugin | Each one decided on its own, after 1–3 are in use |

Phase 0 is worth doing even if no UI is ever built: it fixes the `why` for Telegram and the CLI too.

### 7.2 Proposed `$meta` (additions marked ★)

```json
{
  "id": "entrada", "kind": "automation", "title": "Luz de la entrada",
  "doc": "Lights the entrance at night when somebody rings or stands at the door; by hand until 'auto'.",
  "provides": ["light"],
  "area": "entrada",                                    ★ room
  "audience": "home",                                   ★ home | admin (default derived from kind/contracts)
  "summary": "line",                                    ★ a state field the service writes, e.g. "Encendida hasta 03:05 (timbre)"
  "state": {                                            ★ was ["on","mode",...]
    "on":        { "type": "boolean", "doc": "Lit now" },
    "mode":      { "type": "enum", "values": ["auto", "manual"] },
    "reason":    { "type": "enum", "values": ["doorbell", "person", "manual", "timer", "auto"] },
    "until":     { "type": "string", "format": "datetime", "nullable": true },
    "presence":  { "type": "boolean", "doc": "Somebody at the door now" },
    "line":      { "type": "string" },
    "dark":      { "type": "boolean", "category": "diagnostic" },
    "changedAt": { "type": "number", "format": "epoch-ms", "category": "diagnostic" }
  },
  "commands": {
    "on":   { "doc": "Switch it on (stays on until 'auto')", "args": {}, "primary": true },     ★ primary
    "off":  { "doc": "Switch it off (stays off until 'auto')", "args": {}, "primary": true },
    "auto": { "doc": "Back to automatic", "args": {}, "primary": true },
    "config": { "doc": "Seconds it stays on; what counts as a person at the door", "category": "config",  ★
      "args": { "seconds": { "type": "number", "min": 0.1, "max": 3600, "unit": "s", "doc": "on for this long" } } }
  },
  "events": {
    "switched": { "doc": "The light was switched: {on, reason}",                                 ★ was a string
                  "payload": { "on": { "type": "boolean" }, "reason": { "type": "string" } } }
  },
  "runtime": "main", "version": "…"
}
```

And the thermostat as the z2m integration would describe it (all derived from exposes plus one list in `z2m.ts`):

```json
{
  "id": "device/termostato", "kind": "device", "title": "termostato", "model": "Tuya ZWT198", "provides": ["device", "climate"],
  "state": { "local_temperature": { "type": "number", "unit": "°C" }, "running_state": { "type": "enum", "values": ["idle", "heat"] },
             "linkquality": { "type": "number", "unit": "lqi", "category": "diagnostic" } },
  "commands": {
    "set":           { "doc": "Setpoint and mode", "primary": true, "args": { "current_heating_setpoint": { "type": "number", "min": 5, "max": 35, "unit": "°C" }, "system_mode": { "type": "enum", "values": ["off", "heat"] } } },
    "configure":     { "doc": "Device settings", "category": "config", "args": { "child_lock": { "type": "enum", "values": ["LOCK", "UNLOCK"] }, "backlight_mode": { "...": "..." } } },
    "factory_reset": { "doc": "Full factory reset", "category": "config", "confirm": "¿Restablecer el termostato de fábrica?", "args": {} }
  }
}
```

The only curation file, `home.ts` (code, optional):

```ts
export default defineHome({
  areas: { entrada: ["entrada", "doorbell", "device/movimiento-entrada"], cocina: ["device/humo-cocina"], salon: ["device/termostato"] },
  home: ["entrada", "calefaccion", "luz", "aspiradoras"],   // order of the home page; the rest by area
});
```

### 7.3 Open questions for the owner

1. **Does anyone at home want a web page**, or is the household surface Telegram + Apple Home + Alfred? If the latter, phase 2 becomes "Telegram `/casa` generated + HomeKit", and the web UI is the owner's console only.
2. **Contract schemas: yes or no?** They are the key to generic widgets, HomeKit and typed calls by contract, but each contract becomes an API to keep stable.
3. **Remote access**: through nginx-proxy-manager with login, VPN only, or LAN only?
4. **Trace retention and disk**: how many days, and on SD card or NVMe? (Decides batching and what gets persisted.)
5. **HTTP inside the automation runtime**, or the `ui` service in its own small runtime (+~30 MB) for isolation?
6. **Language**: Spanish for the household strings in `doc`/`confirm`/`summary`, English in code. Is a per-field `i18n` ever needed for "the product, not this house"?
7. **Who may run what**: per-person roles (owner/household/guest), or just admin vs household?

### 7.4 Risks

| Risk | Mitigation |
|---|---|
| Hints grow into a layout language (the 80 % trap through the back door) | The two-surfaces rule; review every new key against it; curation only in `home.ts` |
| A generic console that is "MQTT Explorer with forms" and goes unused | Phase 1's done-criterion is a real incident debugged with it; the run waterfall is the reason to open it |
| The UI in the runtime process hurts automations (memory, a crash, a slow client) | Measure RSS like the existing benches; SSE back-pressure (drop slow clients); option to move `ui` to its own runtime |
| Exposing control of the house (factory reset, siren, all commands to an LLM) | `confirm` and `audience` enforced in the gateway and in tool generation, not only shown |
| Trace persistence wears the SD card or grows unbounded | Batched writes, retention by days, skip high-rate foreign topics |
| Two hand-maintained household surfaces (web + Telegram) drift apart | Both generated from the same `$meta` + `home.ts` |
| Building a Home Assistant clone | Stay with the jobs in §1; link out to Zigbee2MQTT's frontend for device admin; no dashboards editor |

---

Sources for prior art: [HA 2025.4 release (Areas dashboard)](https://www.home-assistant.io/blog/2025/04/02/release-20254/), [HA 2025.9 (Home dashboard)](https://www.notebookcheck.net/Home-Assistant-2025-9-brings-new-automations-sidebar-and-tile-features.1108689.0.html), [HA 2025.12 release](https://home-assistant.io/blog/2025/12/03/release-202512), [HA multiple dashboards](https://www.home-assistant.io/dashboards/dashboards), [Mosquitto dynamic security](https://mosquitto.org/documentation/dynamic-security/), [Mosquitto per-listener settings](https://mosquitto.org/documentation/listeners/per-listener-settings/), [Dashboard 2.0 third-party widgets](https://dashboard.flowfuse.com/contributing/widgets/third-party.html), [Dashboard 2.0 PWA milestone](https://flowfuse.com/blog/2024/04/dashboard-milestones-pwa-new-components/).
