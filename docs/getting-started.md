# Getting started

Run Nodematron with Docker, write an automation, test it, configure it. Your automations live in
`services/`, outside the repo's git: `git pull` never touches it, and it can be a repository of its
own. The broker's data holds every service's state, settings and timers: back it up.

## Run it with the bundled broker

```sh
git clone https://github.com/eduardpaul/nodematron.git && cd nodematron
cp docker-compose.example.yml compose.yml
mkdir -p services secrets                  # made by you, so they belong to you (not root)
echo TZ=Europe/Berlin > .env               # your zone: schedules run in local time
docker compose up -d --build
docker compose logs nodematron
```

This runs the runtime with hot reload, the studio on `127.0.0.1:8780`, and mosquitto. An empty
`services/` gets a copy of `starter/` (`INIT=0` refuses instead). The container runs as uid 1000; if
`./services` belongs to another user, set `user:` in `compose.yml`.

Other values for `.env`: `STUDIO_PORT` (8780), `ROOT` (the MQTT root, `home`), `BROKER`,
`NODEMATRON_IMAGE`, and `DRY_RUN=1`, which computes everything and sends nothing outside the root
(device commands and HTTP POSTs are logged): the way to run next to Node-RED and compare before
switching over.

## Run it with your existing broker

Set `BROKER=mqtt://192.168.1.10:1883` in `.env`, then delete the `mosquitto` service and
`depends_on` from `compose.yml` (or `docker compose up -d --no-deps nodematron`). The broker must
speak MQTT 5 and persist retained messages.

Give it `max_queued_messages 100000` too: by default mosquitto drops what is over 1000 messages
waiting for one client, and the runtime is one client for the whole house.

If it asks for a login, set `BROKER_USERNAME` in `compose.yml` (commented there) and put the
password in a secret rather than in the URL, where `ps` would show it:

```sh
printf '%s' 'the password' > secrets/BROKER_PASSWORD && chmod 600 secrets/BROKER_PASSWORD
docker compose up -d
```

## Use a published image

Tagged releases publish `ghcr.io/eduardpaul/nodematron:<version>` and `:<version>-slim` (no studio),
for amd64 and arm64. Set `NODEMATRON_IMAGE=ghcr.io/eduardpaul/nodematron:<version>` in `.env`, then
`docker compose pull && docker compose up -d`.

## Open the studio

```sh
docker compose exec nodematron studio-url
```

It prints the address with its token. Without `secrets/STUDIO_TOKEN` the container makes one. To
fix it, use hex (base64 breaks URLs): `openssl rand -hex 24 > secrets/STUDIO_TOKEN`, then
`docker compose restart nodematron`. What the studio does: [code-as-model.md](code-as-model.md).

## Look at it from a terminal

```sh
docker compose exec nodematron ctl ls                  # every service
docker compose exec nodematron ctl describe garden     # commands, settings, events, state
docker compose exec nodematron ctl call home set latitude=52.52 longitude=13.40 timezone=Europe/Berlin
docker compose exec nodematron ctl state sun           # sunrise, sunset, dark for that place
```

All of `ctl`: [DEVELOPER.md](../DEVELOPER.md#inspect-it-with-ctl).

## Write your first automation

`services/garden.ts` is the starter's example. A new one, `services/porch.ts`:

```ts
// The porch light goes on for 2 minutes when someone rings at night.
import { defineService } from "nodematron";

const LIGHT = "device/porch-light";

export default defineService({
  id: "porch", kind: "automation", title: "Porch light",
  doc: "Someone rings at night: the porch light, for 2 minutes.",
  state: { on: false },
  timers: {
    async off(ctx) {
      await ctx.call(LIGHT, "set", { state: "OFF" });
      ctx.setState({ on: false });
    },
  },
  setup(ctx) {
    ctx.on("doorbell/event/press", async () => {
      const sun = await ctx.get("sun");
      if (!sun?.dark) return;
      await ctx.call(LIGHT, "set", { state: "ON" });
      ctx.setState({ on: true });
      ctx.timer("off").in(2 * 60_000); // durable: survives a restart
    });
  },
});
```

Save it and the log says `reloaded porch`. The rules a service follows (literal ids, durable timers,
settings, secrets): [AGENTS.md](../AGENTS.md#a-service).

## Test it

`services/porch.test.ts`, in memory with a fake clock, sun and bulb:

```ts
import { test, harness, assert } from "nodematron/runtime/testing.ts";
import porch from "./porch.ts";

test("a ring at night lights the porch for 2 minutes, also across a restart", async () => {
  const t = await harness({ at: "2026-12-02T21:00:00+01:00" });
  await t.fake({ id: "sun", state: { dark: true } });
  const bulb = await t.device("porch-light", { state: "OFF" });
  await t.start(porch);
  await t.emit("doorbell", "press");
  assert.equal(bulb.lastSet().state, "ON");
  await t.restart({ downFor: "30s" });
  await t.advance("90s");
  assert.equal(bulb.lastSet().state, "OFF");
});
```

```sh
docker compose run --rm nodematron test porch       # one file
docker compose run --rm nodematron test services/   # all of yours
docker compose run --rm nodematron test             # the framework's too
```

The harness: [AGENTS.md](../AGENTS.md#tests); reading a failure:
[DEVELOPER.md](../DEVELOPER.md#read-a-failing-test).

## Check the types

```sh
docker compose run --rm nodematron types    # services/services.d.ts from your services' code
docker compose run --rm nodematron check    # type-check services/ (full image only)
```

A wrong service id, command or argument becomes a type error. Zigbee2MQTT devices are typed when
the running runtime sees them, or, for `types`, from a copy of the retained
`zigbee2mqtt/bridge/devices` saved as `services/bridge-devices.json`. An id known only at run time
opts out with `as any` (see `garden.ts`).

Your services import the framework as the package `nodematron`. The container and a checkout have
it; the runtime and the tests always use their own. For your editor on `services/` alone, install
the framework's types next to your packages, at the version your image runs (devDependencies: the
container leaves them out):

```sh
cd services && bun add -d @types/node github:eduardpaul/nodematron#v<version>
```

With a checkout of the framework, open it whole and run `npm run setup` once instead.

## Add settings

Configuration (addresses, chat ids, minutes) is declared in the service as `settings` and set in
the studio's settings panel or with `ctl`; a change restarts the service:

```sh
docker compose exec nodematron ctl call garden settings minutes=30
```

`SETTINGS_FILE` (commented in `compose.yml`) only seeds settings nobody has set yet.

## Add secrets

Tokens and keys are never settings, state or code: anyone on the broker reads those. One file per
secret in `./secrets` (mounted read-only at `/run/secrets`, readable by uid 1000); a service reads
`ctx.secret("API_TOKEN")`:

```sh
printf '%s' 'the token' > secrets/API_TOKEN && chmod 600 secrets/API_TOKEN
docker compose restart nodematron
```

## Add integrations and npm packages

A built-in runs from a one-line re-export. The starter has `sun`, `home` and `z2m`; add `trace` for
`ctl why` and `ctl trace`:

```sh
echo 'export { default } from "nodematron/integrations/trace.ts";' > services/trace.ts
docker compose exec nodematron ctl why garden --at 03:10        # why it was as it was at 3:10
docker compose exec nodematron ctl trace garden --from 03:00    # what happened since
```

The trace keeps a week of the house's messages in the `nodematron-data` volume (its settings
`keepDays` and `maxMb`); nothing else is there, and it can be thrown away.

Anything else (a chat, a TV, a weather API) is a service of your own, or one an npm package
exports, run through the same one-line re-export. Packages:

```sh
docker compose exec -w /app/services nodematron bun add modbus-serial
```

That installs into `services/node_modules` for the container's platform. At each start the
container installs what `services/package.json` and `bun.lock` list when they changed (`INSTALL=0`
turns that off). Commit `package.json` and `bun.lock`, not `node_modules/`. Upgrading a package a
running service uses needs `docker compose restart nodematron`. Put the transport behind a small
object the test can replace (`export const io = { read() {…} }`).

## Bake your automations into an image

Instead of mounting them, a `services/Dockerfile`:

```dockerfile
FROM nodematron:dev
COPY --chown=bun:bun . /app/services
RUN cd /app/services && bun install --production --frozen-lockfile
ENV INSTALL=0 WATCH=0
```

`docker build -t my-automations services`, then use that `image:` in `compose.yml`, without
`build:`, the `./services` mount and `WATCH`.

## Back up and restore

State, settings and durable timers live in the broker's retained messages (the `mosquitto-data`
volume). `ctl backup` writes every service's to one JSON file, while the house runs:

```sh
docker compose exec -T nodematron ctl backup - > house.backup.json   # e.g. nightly, from cron
chmod 600 house.backup.json                                         # settings, chat ids, addresses
```

To put it back (a broker that lost its data, a move to another machine), stop the runtime first: a
service that runs keeps its store in memory and would overwrite what is restored, so `restore`
refuses it.

```sh
docker compose stop nodematron
docker compose run --rm -T nodematron ctl restore - --dry-run < house.backup.json   # what would change
docker compose run --rm -T nodematron ctl restore - < house.backup.json
docker compose start nodematron
```

Services come back with what the file has; timers that came due meanwhile fire once. `--only a,b`
restores some services. Secrets are not in it (they are files in `./secrets`), nor your code
(`./services`): back those up as files.

## Update

```sh
git pull
docker compose up -d --build                         # or: docker compose pull && docker compose up -d
docker compose run --rm nodematron test services/    # your tests on the new version
docker compose run --rm nodematron check             # and your types
```

What each version changed, and what to check before an upgrade: [CHANGELOG.md](../CHANGELOG.md).
`services/`, `secrets/`, `compose.yml` and `.env` are not in the repo, so `git pull` never conflicts
with them. Services come back with their state, settings and timers from the broker.

## Run it without Docker

```sh
npm run setup
BROKER=mqtt://127.0.0.1:1883 TZ=Europe/Berlin WATCH=1 TYPES_OUT=services/services.d.ts .tools/bun runtime/main.ts services
```

Every environment variable is documented at the top of `runtime/main.ts`; `deploy/nodematron.service`
is a systemd unit. Secrets come from environment variables, `NAME_FILE`, or files in `SECRETS_DIR`
(systemd's `LoadCredential=` works).
