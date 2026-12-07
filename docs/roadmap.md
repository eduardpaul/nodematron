# Roadmap

What comes next, and why. Each item names what was seen in real use and how to tell it is done.
The items of the December review are done; what is left of it is under Next.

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

### From the December review

Each item below has tests; the reasoning that led to it is in the review's tables, kept in this
file's history (`git log -p docs/roadmap.md`).

**Faults found in use.** A setup that throws publishes nothing and runs no handler. `ctx.every`
skips a tick while the last one waits. `setState` and `setStore` compare text: an equal patch sends
nothing, a store changed in place is saved at the end of the turn (`alwaysPublish` for a device
mirror, where a report is news). A dry run answers `dryRun: true`, and sends a request marked
`read: true`. The fake HTTP client honours `timeoutMs` and `as`. `ctx.get` shows in `$wiring`.

**Change a running house safely.** A changed helper reloads only the services that import it
(content-named copies). `WATCH=check` type-checks a file before loading it. Settings marked
`live: true` change `ctx.settings` in place; types `time`, `url`, `datetime`, `pattern`, and
`validateSettings` for rules across fields. `$log` per service and `$runtime/<id>/reload`.
`volatile` state fields reset when a service stops and after a crash.

**The service kit.** `local` (memory per instance, typed), `ctx.background`, `ctx.sleep`,
`ctx.signal`, `ctx.alive`; `ctx.loop` (never overlaps, backoff, beats a watchdog, `now()`);
`CtxOf<typeof service>`; `CallError` codes; `watch(…, { changesOnly })`, `ctx.latest`, `ctx.until`;
calls with `{ by, via, timeoutMs }`; argument defaults, `ArgsOf`, `ReturnsOf`; keyed timers,
`storeVersion` with `migrate`; `ctx.blob` and `ctx.url`; routes with schemas, `maxBytes`, and
commands as routes. Helpers `lib/keep.ts` (bounded and expiring collections) and `lib/time.ts`
(`inWindow`, `nextAt`, `since`, `wakeAt`).

**Links.** `requires: { settings, secrets }` keeps a service idle with the reason; `ctx.udp`,
`ctx.ws`, streaming HTTP and `insecure` (closed on stop, silent in a dry run, faked in tests, in
`$wiring`); `ctx.link` (connect, reconnect with backoff, `connected` and `error` in state, close
politely); a `device` contract with `changed` events from `changes` and `refresh`.

**Driving things.** `lib/drive.ts`: an order that is sent, confirmed from the device's state,
retried and reported; "switch off only what it switched on" and manual orders that hold until the
situation changes; leases by `meta.from`, renewed by the borrower. `z2m`'s `set` takes a level in
percent, `color.hex`, a fade, and can wait for the report that confirms it.

**People.** `ctx.notify` to an audience through several notifiers, with a durable `$outbox`, and
`ctx.notices.edit`/`delete`; `lib/alerts.ts` (raise, remind, acknowledge, quiet hours, clear);
chat commands and buttons declared in the spec (`chat`) and routed by `lib/chat.ts`; contracts
`notifier`, `chat`, `device`, `light` checked at start and typed (`Providing<"light">`); `$summary`;
one `toolsFromMeta` for the assistant and `ctl tools`; `home` holds people, the owner, quiet hours,
who is at home and shared addresses.

**The harness.** `t.swap`, `harness({ dryRun, store, home })`, a chat stand-in that fails, waits,
presses buttons and takes commands, `t.settings`/`t.until`, recorders (`of`, `order`, `since`),
typed results through `HarnessConfig`, `t.stop`/`t.reload`/`t.meta`/`t.health`/`t.mqtt.on`, HTTP
rules in sequence or removed, fake UDP and WebSocket (`t.net`), and `runtime/live.ts` for live
checks.

**A services directory as a project.** `npm run check [dir]` (format and lint, a review of the
code, types with devices, tests); `<dir>/tools/` is not watched; an end-to-end test of the starter
on a throwaway broker in CI (`tools/e2e-starter.ts`).

## Next

What the review asked for that is not done yet, and the house's own move onto the new kit.

| What | Done when |
|---|---|
| **The house adopts the kit.** Its 18 `WeakMap`s, hand-made poll loops, `config` commands, quiet hours and two-target notices predate the kit. | No service of the house declares a `WeakMap` keyed by `ctx`, a `config` command for tuning, or its own quiet hours. |
| **Several devices from one service.** `ctx.provide` children made from a list in settings. | A second vacuum or camera is one more entry in a setting. |
| **The four device links on `ctx.link`.** | They share one lifecycle, and none opens a session in a dry run. |
| **Liveness of `$status` after `kill -9`.** `volatile` fixes link state; `$status` stays `online` until the runtime is back. Clients read `$runtime/<id>/status` (as `ctl health` does). | A crashed runtime's services read `offline` to any client. |
| **A tagged release with the image on GHCR.** The workflow exists. | `v0.2.0` is published. |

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
| go2rtc recorder with pre-roll | General; streaming `ctx.http` now exists. |
| Zigbee battery monitor | General once its thresholds are settings. |

What still blocks them: a way to translate what people read (states, errors and notices are in the
house's language inside otherwise English code), and the house's own move onto the kit (under
Next), so that a package is not published with the boilerplate in it.

**Platform**

- Per-service broker ACLs, and `access: "owner"` enforced by the runtime. Today it is advisory: only
  the chat surface honours it.
- A durable trace: kept across restarts, queried by time, with the cause kept across a durable
  timer and across a device's answer.
- A history service (state over time).
- A client app or panel that builds its UI from `$meta` (`$meta`, `$summary` and the contracts are there).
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

## Decided

1. **Contracts are schemas** (`device`, `light`, `notifier`, `chat`), checked at start. Each is an
   API to keep stable; optional commands (`edit`, `delete`, `answer`) are checked only when present.
2. **Tuning is settings** (`live: true` where a restart costs something), not `store` + `config`.

## Open decisions

1. **The language of what people read.** Recommended: English in integrations and packages, with one
   table of texts per service that a services directory can override.
2. **Which package first.** Recommended: Telegram, because the harness and the dry run already depend
   on its contract.
