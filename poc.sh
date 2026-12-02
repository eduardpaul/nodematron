#!/usr/bin/env bash
# poc.sh start [bun|node] [dir] | stop | logs   (fake Zigbee2MQTT + one runtime on services/, or dir, in dev mode: hot reload,
# studio on http://127.0.0.1:8780/studio; logs in .run/)
cd "$(dirname "$0")"; mkdir -p .run
bin() { case "$1" in node) echo "$HOME/.nvm/versions/node/v26.14.0/bin/node --expose-gc";; *) echo ".tools/bun";; esac; }
# only its own two processes: other .run/*.pid files belong to other people's runs
stop() { for p in .run/sim.pid .run/runtime.pid; do [ -f "$p" ] && kill "$(cat "$p")" 2>/dev/null; rm -f "$p"; done; }
case "$1" in
  start)
    stop; B=$(bin "${2:-bun}")
    $B sim/fake-z2m.ts > .run/sim.log 2>&1 & echo $! > .run/sim.pid
    sleep 0.5
    D="${3:-services}"; PID_FILE=.run/runtime.pid WATCH=1 TYPES_OUT="$D/services.d.ts" $B runtime/main.ts "$D" > .run/runtime.log 2>&1 & echo $! > .run/runtime.pid ;;
  stop) stop ;;
  logs) tail -n "${2:-40}" .run/runtime.log ;;
esac
