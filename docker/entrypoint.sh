#!/bin/sh
# The image's entrypoint. Your automations are /app/services (mounted); the framework is /app.
#   run                 the runtime on /app/services (the default command)
#   init                a new services directory: copies starter/ into /app/services if it has no .ts yet
#   test [filters]      the tests (test/run.ts): `test services/` only yours, `test garden` one file
#   types               /app/services/services.d.ts from your services' code (no broker needed)
#   check               type-checks your services (tsc -p services; the full image only)
#   install             installs the packages in /app/services/package.json (also done by `run`)
#   ctl <args>          tools/ctl.ts (BROKER, ROOT as the runtime's); in a running container: `ctl <args>`
#   anything else       run as is (sh, bun add …)
# Env: INSTALL=0 skips installing /app/services' packages at start. The runtime's own: runtime/main.ts.
set -e
cd /app
S=/app/services
# the same script as `ctl` (docker compose exec nodematron ctl ls)
[ "$(basename "$0")" = ctl ] && exec bun tools/ctl.ts "$@"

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
  if [ -f "$S/bun.lock" ]; then (cd "$S" && bun install --frozen-lockfile); else (cd "$S" && bun install); fi
  mkdir -p "$S/node_modules" && touch "$stamp"
}

need_services() {
  if ! ls "$S"/*.ts >/dev/null 2>&1 && ! ls "$S"/*.js >/dev/null 2>&1; then
    echo "no services in $S: mount your automations there (docker-compose.example.yml), or start from the example: docker compose run --rm nodematron init" >&2
    exit 2
  fi
}

cmd="${1:-run}"
[ $# -gt 0 ] && shift
case "$cmd" in
  run)
    need_services
    [ "$INSTALL" = 0 ] || install
    exec bun runtime/main.ts "$S" ;;
  init)
    if ls "$S"/*.ts >/dev/null 2>&1; then echo "$S already has services: nothing copied"; exit 0; fi
    cp -R starter/. "$S"/
    echo "copied starter/ into services/: $(cd "$S" && ls | tr '\n' ' ')" ;;
  test)
    [ "$INSTALL" = 0 ] || install
    exec bun test/run.ts "$@" ;;
  types)
    need_services
    [ "$INSTALL" = 0 ] || install
    exec bun tools/gen-types.ts "$S" "$S/services.d.ts" "$@" ;;
  check)
    [ -x node_modules/.bin/tsc ] || { echo "check needs the full image (TypeScript is not in the slim one)" >&2; exit 2; }
    [ -f "$S/tsconfig.json" ] || { echo "no services/tsconfig.json (copy starter/tsconfig.json)" >&2; exit 2; }
    exec node_modules/.bin/tsc -p "$S" ;;
  install) install force ;;
  ctl) exec bun tools/ctl.ts "$@" ;;
  *) exec "$cmd" "$@" ;;
esac
