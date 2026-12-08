# Nodematron

Home automations as plain TypeScript services on MQTT 5: a Node-RED replacement for people who
would rather write their automations as code than wire them as flows.

- **Services, not flows.** Each automation or integration is one TypeScript file. It has public
  state, commands with typed arguments, events and a self-description (`$meta`), all on MQTT, so
  anything on the broker can discover and use it.
- **MQTT is the only store.** State, private memory, settings and durable timers are retained
  messages. No database: `ctl backup` writes them all to one file, and the only thing on disk is
  the optional trace of the last days, which can be thrown away.
- **Tested like code.** An in-memory harness with a fake clock runs "5 minutes after the doorbell,
  at night" in milliseconds, restarts included.
- **A studio that draws the code.** The web studio reads your services and shows what triggers what,
  live state, timers and logs, with an editor that type-checks before it saves. The code stays the
  only source of truth.
- **Small.** Bun by default (Node 26 works too), cold start ~1 s, image ~179 MB (~125 MB without the
  studio), amd64 and arm64.

## A service

```ts
import { defineService } from "nodematron";

export default defineService({
  id: "porch", kind: "automation", title: "Porch light",
  state: { on: false },
  timers: { async off(ctx) { await ctx.call("device/porch-light", "set", { state: "OFF" }); ctx.setState({ on: false }); } },
  setup(ctx) {
    ctx.on("doorbell/event/press", async () => {
      if (!(await ctx.get("sun"))?.dark) return;
      await ctx.call("device/porch-light", "set", { state: "ON" });
      ctx.setState({ on: true });
      ctx.timer("off").in(2 * 60_000);   // durable: survives a restart
    });
  },
});
```

Its state is retained at `home/porch/state`; a declared command is callable from MQTT
(`home/porch/cmd/<name>`), `ctl`, the studio, or as an LLM tool, with no extra code. The model:
[docs/model.md](docs/model.md).

## Quick start with Docker

Needs Docker with Compose.

```sh
git clone https://github.com/eduardpaul/nodematron.git && cd nodematron
cp docker-compose.example.yml compose.yml
mkdir -p services secrets
docker compose up -d --build                     # runtime + studio + an MQTT 5 broker (mosquitto)
docker compose exec nodematron studio-url        # open the address it prints
docker compose exec nodematron ctl ls            # the running services
```

An empty `./services` gets the starter copied in (an example automation and the built-ins). Your
automations live there, outside git. To use a published image instead of building, set
`NODEMATRON_IMAGE=ghcr.io/eduardpaul/nodematron:<version>` in `.env`. Your own broker, secrets,
settings, packages, upgrades: [docs/getting-started.md](docs/getting-started.md).

## Quick start without Docker

Linux or macOS; Docker only for the dev broker.

```sh
npm run setup          # Bun 1.4.5 into .tools/, packages, services/ from starter/ if missing
npm test               # every test, in memory, fake clock
npm run broker         # a throwaway MQTT broker on 127.0.0.1:18830
npm run dev            # the runtime on services/, hot reload, studio at http://127.0.0.1:8780/studio/
npm run ctl -- ls      # in another terminal
```

The day-to-day loop (one test, a failure, live runs, `ctl`, debugging): [DEVELOPER.md](DEVELOPER.md).

## Documentation

| | |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | Run it with Docker, write and test your first automation, secrets, settings, npm packages, upgrades |
| [DEVELOPER.md](DEVELOPER.md) | The development loop as recipes |
| [docs/model.md](docs/model.md) | Topics, commands, settings, secrets, timers, watchdogs, holds, streams, types |
| [docs/runtime.md](docs/runtime.md) | What the runtime guarantees, MQTT as the only store, limits |
| [docs/code-as-model.md](docs/code-as-model.md) | The studio |
| [docs/roadmap.md](docs/roadmap.md) | What comes next, and what in real use it answers |
| [AGENTS.md](AGENTS.md) | Rules for writing services and working on the repo (people and coding agents) |
| [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) | |

## What is in the repo

| Directory | |
|---|---|
| `runtime/` | The runtime, the service API (`host.ts`) and the test harness (`testing.ts`) |
| `integrations/` | Built-in services: `z2m` (Zigbee2MQTT devices as `device/<name>`), `sun`, `home`, `trace`; helpers in `lib/` (holds, driving devices, alerts, chat routing, times, bounded collections, a journal on disk) |
| `studio/` | The web studio |
| `tools/` | `ctl` (also backup and restore), `check`, `gen-types`, `setup.sh`, `dev.sh` |
| `starter/` | A small services directory to start yours from |
| `services/` | Yours: not in git, mounted at `/app/services` in the container |
| `docker/`, `Dockerfile`, `docker-compose.example.yml`, `deploy/` | The image, a compose file with mosquitto, a systemd unit |
| `sim/`, `testdata/`, `test/` | A fake Zigbee2MQTT, its device list, the test runner and live checks |

Integrations for chats (Telegram), HomeKit, TVs and the like are not built in: write them in your
services directory, or install them as npm packages and re-export them in one line.

## Roadmap

In full, with what each item was seen to cost in real use: [docs/roadmap.md](docs/roadmap.md).
What each release changed: [CHANGELOG.md](CHANGELOG.md).

**Done**
- Runtime: services with retained state and store, durable timers, cron schedules, settings (live
  ones too), secrets, watchdogs, dry run, several runtimes on one broker; hot reload that
  type-checks first and reloads only what a changed helper touches.
- The service kit in `ctx`: memory per instance, work outside the turn, supervised loops and links,
  transports, typed helpers; orders that are confirmed and retried, ownership and leases beside
  `holds`.
- People: notices to an audience through several notifiers, alerts (also one notice for a group),
  chat commands and buttons declared in the spec, contracts checked at start, `$meta` that tells
  surfaces and LLM tools what a command is for.
- Test harness: in-memory broker, fake clock, fake HTTP, devices, chats and transports, restarts,
  a real dry run, timelines with causes.
- Looking back: a trace that outlives a restart and answers by time (`ctl why --at`, `ctl trace`);
  `ctl backup` and `ctl restore` for every service's state, settings and timers.
- Studio (code as the model), `ctl`, generated types, one `check` command for a services directory.
- Docker image (full and slim, amd64 and arm64), published on GHCR by a `v*` tag.
- Built-ins `sun`, `home`, `trace`, `z2m`.

**Next**
- The last hand-made transports of the first house on `ctx` (miIO, a clip feed).
- The language of what people read: one table of texts per service that a directory can override.

**Later**
- Integrations as npm packages, installable into a services directory like Node-RED nodes
  (Telegram, HomeKit, webOS…).
- Per-service broker ACLs and `access` enforced by the runtime, a store that is private, a history
  service.
- A client app or panel that builds its UI from `$meta`; a docs site.
