#!/usr/bin/env bash
# A runtime in the background for development: hot reload, the studio, logs in .run/.
#   tools/dev.sh start [bun|node] [dir]    (npm run dev:start) the runtime on services/ (or dir)
#   tools/dev.sh stop                       (npm run dev:stop)  stops what start started
#   tools/dev.sh logs [n]                   (npm run dev:logs)  the last n lines of its log (40)
# Safe by default: its own throwaway broker, never a real one by accident (BROKER defaults to the
# dev broker `npm run broker` starts on 127.0.0.1:18830, not the runtime's 1883), ROOT=dev (its own
# state, apart from a house on `home`) and DRY_RUN=1 (nothing sent outside dev/: device commands
# and HTTP POSTs are logged).
# Env (the runtime's: runtime/main.ts):
#   BROKER     default mqtt://127.0.0.1:18830, given to the runtime and the fake Zigbee2MQTT alike
#   ROOT=dev  DRY_RUN=1  HTTP_PORT=8780 (studio: http://127.0.0.1:$HTTP_PORT/studio/)
#   SIM=1      also a fake Zigbee2MQTT (sim/fake-z2m.ts): it publishes zigbee2mqtt/... on the broker,
#              so only on a broker of your own, never one with a real Zigbee2MQTT
#   NODE       the node binary for `start node` (default: node on PATH)
cd "$(dirname "$0")/.."; mkdir -p .run
bin() { case "$1" in node) echo "${NODE:-node} --expose-gc";; *) echo ".tools/bun";; esac; }
# only its own processes: other .run/*.pid files belong to other runs
stop() { for p in .run/sim.pid .run/runtime.pid; do [ -f "$p" ] && kill "$(cat "$p")" 2>/dev/null; rm -f "$p"; done; }
case "$1" in
  start)
    stop; B=$(bin "${2:-bun}"); D="${3:-services}"
    export BROKER="${BROKER:-mqtt://127.0.0.1:18830}" ROOT="${ROOT:-dev}" DRY_RUN="${DRY_RUN:-1}" HTTP_PORT="${HTTP_PORT:-8780}"
    if [ "$SIM" = 1 ]; then
      $B sim/fake-z2m.ts > .run/sim.log 2>&1 & echo $! > .run/sim.pid
      sleep 0.5
    fi
    PID_FILE=.run/runtime.pid WATCH=1 TYPES_OUT="$D/services.d.ts" $B runtime/main.ts "$D" > .run/runtime.log 2>&1 & echo $! > .run/runtime.pid
    echo "runtime on $D: ROOT=$ROOT DRY_RUN=$DRY_RUN broker $BROKER${SIM:+ (with the fake Zigbee2MQTT)}"
    echo "studio: http://127.0.0.1:$HTTP_PORT/studio/   logs: tools/dev.sh logs   ctl: BROKER=$BROKER ROOT=$ROOT npm run ctl -- ls" ;;
  stop) stop ;;
  logs) tail -n "${2:-40}" .run/runtime.log ;;
  *) sed -n '2,15p' "$0"; exit 2 ;;
esac
