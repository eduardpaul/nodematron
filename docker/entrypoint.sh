#!/bin/sh
# The image's entrypoint. Your automations are /app/services (mounted); the framework is /app.
#   run                 the runtime on /app/services (the default command)
#   init                a new services directory: copies starter/ into /app/services if it has no .ts yet
#   test [filters]      the tests (test/run.ts): `test services/` only yours, `test garden` one file
#   types               /app/services/services.d.ts from your services' code (no broker needed)
#   check               type-checks your services (tsc -p services; the full image only)
#   install             installs the packages in /app/services/package.json (also done by `run`)
#   ctl <args>          tools/ctl.ts (BROKER, ROOT as the runtime's); in a running container: `ctl <args>`
#   studio-url          the studio's address with its token; in a running container: `studio-url`
#   anything else       run as is (sh, bun add …)
# Env: INSTALL=0 skips installing /app/services' packages at start; INIT=0 refuses to start on an
# empty /app/services instead of copying the starter into it; STUDIO_URL is where the studio is seen
# from outside (studio-url prints it; default http://127.0.0.1:$HTTP_PORT). The runtime's own: runtime/main.ts.
set -e
cd /app
S=/app/services
# made when no STUDIO_TOKEN is given: in the container only, never in a log
TOKEN_FILE=/app/.run/studio-token

studio_url() {
  # the token as the studio will read it (runtime/secrets.ts), URL-encoded: base64 has + and /
  exec bun -e '
    const { secret } = await import("/app/runtime/secrets.ts");
    const t = secret("STUDIO_TOKEN") ?? secret("STUDIO_TOKEN", { STUDIO_TOKEN_FILE: process.argv[1] });
    const base = (process.env.STUDIO_URL || `http://127.0.0.1:${process.env.HTTP_PORT || 8780}`).replace(/\/$/, "");
    console.log(t ? `${base}/studio/?token=${encodeURIComponent(t)}` : `${base}/studio/`);
  ' "$TOKEN_FILE"
}

# the same script as `ctl` and `studio-url` (docker compose exec nodematron ctl ls)
case "$(basename "$0")" in
  ctl) exec bun tools/ctl.ts "$@" ;;
  studio-url) studio_url ;;
esac

# Packages of /app/services (its package.json): installed when node_modules is missing or older than
# package.json or the lockfile. Network is needed only then.
install() {
  [ -f "$S/package.json" ] || return 0
  # no dependencies listed: nothing to install
  bun -e 'const p = require(process.argv[1]); process.exit(Object.keys({ ...p.dependencies, ...p.optionalDependencies }).length ? 0 : 1)' "$S/package.json" || return 0
  stamp="$S/node_modules/.installed"
  if [ "$1" != force ] && [ -f "$stamp" ] && [ ! "$S/package.json" -nt "$stamp" ] \
     && { [ ! -f "$S/bun.lock" ] || [ ! "$S/bun.lock" -nt "$stamp" ]; }; then return 0; fi
  echo "installing the packages of services/package.json"
  # --production: a devDependency is for the editor on your machine (nodematron, for its types;
  # @types/node): the runtime uses its own framework, and the folder's node_modules is yours too
  if [ -f "$S/bun.lock" ]; then (cd "$S" && bun install --production --frozen-lockfile); else (cd "$S" && bun install --production); fi
  mkdir -p "$S/node_modules" && touch "$stamp"
}

has_services() { ls "$S"/*.ts >/dev/null 2>&1 || ls "$S"/*.js >/dev/null 2>&1; }

need_services() {
  if ! has_services; then
    echo "no services in $S: mount your automations there (docker-compose.example.yml), or leave it empty: an empty directory gets the starter copied in (unless INIT=0)" >&2
    exit 2
  fi
}

# /app/services must be writable: the studio saves there, the runtime writes services.d.ts and a
# short-lived copy of each file it loads. A directory Docker made for the mount belongs to root.
need_writable() {
  [ -w "$S" ] && return 0
  echo "$S is not writable by uid $(id -u): the mounted directory belongs to uid $(stat -c %u "$S"). Make it yours (sudo chown -R $(id -u):$(id -g) services) or run the container as its owner (user: in docker-compose.yml)" >&2
  exit 2
}

init() {
  need_writable
  cp -R starter/. "$S"/
  echo "copied starter/ into services/: $(cd "$S" && ls | tr '\n' ' ')"
}

# The studio listens on the container's network (HTTP_HOST=0.0.0.0), so it needs a token. If none
# is given (secrets/STUDIO_TOKEN, STUDIO_TOKEN or STUDIO_TOKEN_FILE), make one for this container.
studio_token() {
  [ "${STUDIO:-1}" = 0 ] || [ "${HTTP_PORT:-8780}" = 0 ] && return 0
  [ -n "$STUDIO_TOKEN" ] || [ -n "$STUDIO_TOKEN_FILE" ] && return 0
  [ -s "$SECRETS_DIR/STUDIO_TOKEN" ] || [ -s "$SECRETS_DIR/studio_token" ] && return 0
  if [ ! -s "$TOKEN_FILE" ]; then
    (umask 077 && head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$TOKEN_FILE")
  fi
  export STUDIO_TOKEN_FILE="$TOKEN_FILE"
  echo "studio: no STUDIO_TOKEN given, made one for this container. Its address: docker compose exec nodematron studio-url"
}

cmd="${1:-run}"
[ $# -gt 0 ] && shift
case "$cmd" in
  run)
    # a new install: an empty directory gets the starter (nothing else is ever overwritten)
    if [ "$INIT" != 0 ] && [ -z "$(ls -A "$S" 2>/dev/null)" ]; then init; fi
    need_services
    need_writable
    [ "$INSTALL" = 0 ] || install
    studio_token
    exec bun runtime/main.ts "$S" ;;
  init)
    if has_services; then echo "$S already has services: nothing copied"; exit 0; fi
    init ;;
  studio-url) studio_url ;;
  test)
    [ "$INSTALL" = 0 ] || install
    exec bun test/run.ts "$@" ;;
  types)
    need_services
    [ "$INSTALL" = 0 ] || install
    exec bun tools/gen-types.ts "$S" "$S/services.d.ts" "$@" ;;
  check)
    [ -f node_modules/typescript/bin/tsc ] || { echo "check needs the full image (TypeScript is not in the slim one)" >&2; exit 2; }
    [ -f "$S/tsconfig.json" ] || { echo "no services/tsconfig.json (copy starter/tsconfig.json)" >&2; exit 2; }
    exec bun node_modules/typescript/bin/tsc -p "$S" ;;
  install) install force ;;
  ctl) exec bun tools/ctl.ts "$@" ;;
  *) exec "$cmd" "$@" ;;
esac
