# Getting started: your own automations

This repo is a framework (the runtime, the test harness, the studio, `ctl`), a few built-in services
(Zigbee2MQTT, sun, home, trace) and a small example to start from (`starter/`). Your automations go in `services/`, a directory that is not part of the repo: a
`git pull` never touches it, and it can be a git repository of its own (or a link to a folder
elsewhere, such as your compose data folder).

| | |
|---|---|
| `services/` | Your automations, one file each, with their tests (`x.ts`, `x.test.ts`). Not in git (`.gitignore`). |
| `services/package.json` | Your npm packages, installed in `services/node_modules/`. |
| `services/services.d.ts` | Generated types of your services (and devices): what your editor and `check` use. |
| `services/tsconfig.json` | Your TypeScript program (editor, `check`). |
| `secrets/` | One file per secret (`STUDIO_TOKEN`, your services' tokens…). Not in git. |
| the broker's data | Every service's state, store, settings and durable timers (retained MQTT messages). The container keeps nothing. |

You need Docker with Compose. Every command below was run on a Raspberry Pi 5 (arm64) on
2 Dec 2026, except the ones that need a real device or account, which say so.

## 1. Clone and start

```sh
git clone <this repo's URL> nodematron && cd nodematron
cp -r starter services                       # your automations start as a copy of the example
mkdir -p secrets
head -c 24 /dev/urandom | base64 > secrets/STUDIO_TOKEN && chmod 600 secrets/STUDIO_TOKEN
cp docker-compose.example.yml docker-compose.yml   # then set TZ (and ports) in it, or in .env
docker compose up -d --build
docker compose ps                            # nodematron: Up (healthy)
docker compose logs nodematron
```

The log shows what started:

```
INFO  [host] started garden (5 ms)
INFO  [host] started home (6 ms)
INFO  [host] started z2m (5 ms)
INFO  [host] started sun (5 ms)
INFO  [http] listening on http://0.0.0.0:8780
INFO  [runtime] bun 1.4.5: 5 services in 118 ms
```

What runs:
- **`nodematron`**: the runtime (Bun 1.4.5) on `./services`, mounted at `/app/services`. It reloads a
  service when you save its file (`WATCH=1`), installs the packages of `services/package.json` when
  they changed, and writes `services/services.d.ts` from what runs. As uid 1000: if `./services`
  belongs to another user, set `user:` in `docker-compose.yml`.
- **`mosquitto`**: an MQTT 5 broker. Its volume holds all the state: back it up. Not published outside
  Docker unless you add `ports:` (and users) to it. For a broker that asks for a login, see
  "A broker with a login" in section 5.
- **The studio** on `http://127.0.0.1:8080/studio/?token=<the contents of secrets/STUDIO_TOKEN>`: the
  services and their graph, live state, settings, commands, logs, and an editor that type-checks before
  it saves. `GET /healthz` on the same port is the container's healthcheck (none with `HTTP_PORT=0`).

With an empty `services/`, the container stops and says so. Instead of `cp -r starter services`,
`mkdir services && docker compose run --rm nodematron init` copies the example in (create the
directory yourself: one Docker creates for a mount belongs to root).

To try things without acting on anything, set `DRY_RUN=1` (in `.env` or `docker-compose.yml`): every
service runs, and nothing is sent outside the MQTT root (device commands and HTTP POSTs are logged).

## 2. Look at it

```sh
docker compose exec nodematron ctl ls                    # every service
docker compose exec nodematron ctl describe garden       # commands, settings, events, state
docker compose exec nodematron ctl call home set latitude=52.52 longitude=13.40 timezone=Europe/Berlin
docker compose exec nodematron ctl state sun             # sunrise, sunset, dark: for where the house is
docker compose exec nodematron ctl watch garden --for 30s
```

The third line tells `home` where your house is (the example is Berlin); `sun` follows at once.
A command to a device that does not exist yet (`ctl call garden on`) waits 10 s for it and then
says `service device/garden-light is not running`. `ctl` is described in
[DEVELOPER.md](../DEVELOPER.md) ("Inspect it").

## 3. Your first automation, and its test

`services/garden.ts` is the example: read it. A new one, `services/porch.ts`:

```ts
// The porch light goes on for 2 minutes when someone rings at night.
import { defineService } from "../runtime/host.ts";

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

It imports the framework as `../runtime/host.ts`: your directory sits next to `runtime/`, in the
checkout and in the container. Saving it is enough: the log says `reloaded porch`.

Its test, `services/porch.test.ts`, runs in memory with a fake clock, a fake sun and a fake bulb:

```ts
import { test, harness, assert } from "../runtime/testing.ts";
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
  assert.equal(t.state("porch").on, false);
});

test("a ring by day does nothing", async () => {
  const t = await harness({ at: "2026-12-02T12:00:00+01:00" });
  await t.fake({ id: "sun", state: { dark: false } });
  const bulb = await t.device("porch-light", { state: "OFF" });
  await t.start(porch);
  await t.emit("doorbell", "press");
  assert.equal(bulb.calls.length, 0);
});
```

```sh
docker compose run --rm nodematron test porch        # one file
docker compose run --rm nodematron test services/    # all of yours
docker compose run --rm nodematron test              # everything, the framework's too
```

```
services/porch.test.ts
  ✔ a ring at night lights the porch for 2 minutes, also across a restart (21 ms)
  ✔ a ring by day does nothing (3 ms)

2 passed, 0 failed (0.0 s, bun)
```

The harness (fakes, virtual time, restarts, what a failure prints) is in [AGENTS.md](../AGENTS.md)
("Tests") and [DEVELOPER.md](../DEVELOPER.md). The rules a service follows (literal ids, durable
timers for what must happen later, settings for configuration, secrets through `ctx.secret`) are in
AGENTS.md ("A service").

**Types.** `services/services.d.ts` types `ctx.call`, `ctx.watch`… with every service and device
the runtime sees, so a wrong id, command or argument is an error in your editor and in `check`:

```sh
docker compose run --rm nodematron types      # services/services.d.ts from your services' code (no broker)
docker compose run --rm nodematron check      # tsc -p services
```

Here `check` says `"device/porch-light"` is not a known service: there is no such device yet. With
Zigbee2MQTT on the same broker and `services/z2m.ts` (in the starter), each device becomes
`device/<its name>`, and the running runtime writes them into `services/services.d.ts` (`TYPES_OUT`).
`types` can include them without a broker from a copy of Zigbee2MQTT's device list in
`services/bridge-devices.json` (the retained `zigbee2mqtt/bridge/devices`; needs a real
Zigbee2MQTT):

```sh
docker compose exec -T mosquitto mosquitto_sub -t zigbee2mqtt/bridge/devices -C 1 -W 5 > services/bridge-devices.json
```

An id known only at run time (a setting, text from a chat) opts out with `as any`, as `garden.ts` does.

**Your editor.** The files import `../runtime/…`, so open the checkout (not only `services/`) and run
`tools/setup.sh` once: it puts Bun 1.4.5 in `.tools/bun` (downloaded from Bun's GitHub releases,
checked against their checksums) and the framework's packages in `node_modules/`. Then the editor
follows `services/tsconfig.json`, and the same commands run without Docker:

```sh
tools/setup.sh
.tools/bun test/run.ts services/      # or: node test/run.ts services/   (Node 26)
npx tsc -p services
```

## 4. Integrations

The repo ships the runtime and a few built-ins in `integrations/`. A built-in runs when your
directory has a file that re-exports it, one line:

```sh
echo 'export { default } from "../integrations/trace.ts";' > services/trace.ts
```

The starter has `sun`, `home` (where the house is, for the sun) and `z2m` (Zigbee2MQTT's devices);
`trace` (`ctl why`) is the fourth. The tests of `sun` and `z2m` (`integrations/<name>.test.ts`) show them at work.

Anything else (a chat, a doorbell, a TV, a weather service) is a service of your own in `services/`,
written like an automation, with its transport in `services/lib/` and its packages in
`services/package.json` (section 6), or one an npm package exports, run through a one-line
re-export like the one above.

## 5. Settings and secrets

**Settings** are a service's configuration (addresses, chat ids, minutes): declared in the service
with a type, a default and a doc, set in the app, kept on the broker, and a change restarts the
service. Any of:

```sh
docker compose exec nodematron ctl call garden settings minutes=30
docker compose exec nodematron ctl describe garden     # settings (now) and their defaults
```

or the studio's settings panel, or `/garden settings minutes=30` in the owner's chat (if you run a
chat service that passes commands on). `SETTINGS_FILE` (commented in `docker-compose.example.yml`) only gives
first values to settings nobody has set yet: `{ "garden": { "minutes": 30 } }`.

**Secrets** (tokens, keys) are never settings, state or code: everyone on the broker can read those.
One file per secret in `./secrets`, mounted read-only at `/run/secrets`; a service reads
`ctx.secret("API_TOKEN")` (`runtime/secrets.ts`: the environment, `NAME_FILE`, then
`$SECRETS_DIR/NAME`):

```sh
printf '%s' 'the token' > secrets/API_TOKEN && chmod 600 secrets/API_TOKEN
docker compose restart nodematron
```

The files must be readable by uid 1000 (the container's user). `STUDIO_TOKEN` is one too: the
studio refuses to work without it when it listens on anything but loopback, as it does in a container.

**A broker with a login.** The example's mosquitto lets anyone on the compose network in. If your
broker asks for a user and password (your own broker, or mosquitto with a `password_file`), set
`BROKER_USERNAME` in the `environment:` of `docker-compose.yml` (commented there) and put the
password in a secret:

```sh
printf '%s' 'the password' > secrets/BROKER_PASSWORD && chmod 600 secrets/BROKER_PASSWORD
docker compose up -d
```

The runtime and `ctl` both log in with them. A user and password in `BROKER`'s URL
(`mqtt://user:pass@host:1883`) work too, but they show in `ps` and in `docker compose config`; the
logs mask the password either way.

## 6. npm packages

Your services can use any npm package: it goes in `services/package.json` and
`services/node_modules/`, apart from the framework's. For a Modbus meter:

```sh
docker compose exec -w /app/services nodematron bun add modbus-serial
```

```ts
// services/meter.ts
import ModbusRTU from "modbus-serial";
import { defineService } from "../runtime/host.ts";

// the transport, behind a small interface the test replaces
export const io = {
  async read(host: string, port: number, unit: number, register: number): Promise<number> {
    const client = new ModbusRTU();
    try {
      await client.connectTCP(host, { port });
      client.setID(unit);
      client.setTimeout(3000);
      return (await client.readHoldingRegisters(register, 1)).data[0];
    } finally { client.close(() => {}); }
  },
};

export default defineService({
  id: "meter", kind: "integration", title: "Power meter",
  doc: "Reads the power from a Modbus TCP meter every minute.",
  settings: {
    host: { type: "string", default: "", doc: "The meter's address; empty: idle" },
    port: { type: "number", default: 502, doc: "Modbus TCP port" },
    register: { type: "number", default: 0, min: 0, doc: "Holding register with the power, in W" },
  },
  state: { watts: null, error: null },
  types: { watts: { type: "number", nullable: true, unit: "W" }, error: { type: "string", nullable: true } },
  setup(ctx) {
    if (!ctx.settings.host) { ctx.setState({ error: "no host set (settings)" }); return; }
    const read = async () => {
      try { ctx.setState({ watts: await io.read(ctx.settings.host, ctx.settings.port, 1, ctx.settings.register), error: null }); }
      catch (e: any) { ctx.setState({ error: e.message }); }
    };
    void read();
    ctx.every(60_000, read);
  },
});
```

- **When it is installed.** `bun add` inside the running container installs it at once, into
  `./services/node_modules` (its own platform's binaries). At every start the container installs what
  `services/package.json` and `services/bun.lock` list if `node_modules` is older than them (a fresh
  clone of your services repo, a lockfile you changed by hand); `INSTALL=0` turns that off. Network is
  needed only then. Commit `package.json` and `bun.lock`, not `node_modules/` (the starter's
  `.gitignore` says so).
- **Hot reload.** Adding a package restarts nothing: the next save of a service that imports it loads
  it. Upgrading or removing a package a service already uses: `docker compose restart nodematron`.
- **Bun and Node.** Packages resolve the normal way, from the service's directory up: the same
  `node_modules` works for `bun runtime/main.ts services` and `node runtime/main.ts services`.
  Packages with native code need a build for the container's platform (Alpine, musl): install them
  inside the container, as above, not on another machine.
- **Types.** `services/tsconfig.json` resolves packages the way Bun and Node run them, so a CommonJS
  package like this one types as it runs.
- **An image with your automations in it**, instead of a mounted directory (packages installed when
  it is built, nothing at start): `services/Dockerfile`, with `node_modules` and `.git` in
  `services/.dockerignore`,

  ```dockerfile
  FROM nodematron:dev
  COPY --chown=bun:bun . /app/services
  RUN cd /app/services && bun install --frozen-lockfile
  ENV INSTALL=0 WATCH=0
  ```

  built with `docker build -t my-house services`, and in `docker-compose.yml` `image: my-house`
  without `build:`, the `./services` mount and `WATCH`. (`/app/services` stays writable by the
  container's user: the runtime writes a short-lived copy of each file next to it as it loads it.)

## 7. Your automations in their own repository

`services/` is ignored by the framework's git, so it can be a repository of its own:

```sh
cd services && git init && git add -A && git commit -m "my automations" && cd ..
```

Clone it as `services` next to a framework checkout on another machine, and `docker compose up -d`
installs its packages and runs it.

## 8. Upgrading the framework

```sh
git pull
docker compose up -d --build
docker compose run --rm nodematron test services/     # your tests on the new version
docker compose run --rm nodematron check              # and your types
```

`git pull` never conflicts with your automations: `services/`, `secrets/` and `docker-compose.yml`
are not in the repo. The container is rebuilt and recreated, and every service comes back with its
state, settings and timers, which live on the broker. If the framework changed an API your services
use, your tests and `check` say where. Without Docker: `git pull && tools/setup.sh`.

## Without Docker

`tools/setup.sh`, then, with an MQTT 5 broker of your own:

```sh
BROKER=mqtt://127.0.0.1:1883 TZ=Europe/Berlin WATCH=1 TYPES_OUT=services/services.d.ts .tools/bun runtime/main.ts services
```

Every environment variable is at the top of `runtime/main.ts`; `deploy/nodematron.service` is a
systemd unit for it. The broker and port above are examples. A broker with a login: add
`BROKER_USERNAME=…` and give the password as a secret (`BROKER_PASSWORD_FILE=/path/to/it`, or a
file `BROKER_PASSWORD` in `SECRETS_DIR`), as in section 5.
