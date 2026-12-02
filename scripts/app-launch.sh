#!/bin/sh
# What Plate.app runs (scripts/build-app.sh): starts the server if it isn't up, then opens it in the browser named by PLATE_BROWSER (default Safari; build-app.sh --browser Zen).
# PLATE_AUTOQUIT=1 makes the server stop itself once the last page closes (lib/autoquit.mjs).
cd "$(dirname "$0")/.." || exit 1
PORT="${PORT:-4173}"; URL="http://127.0.0.1:$PORT"
# `do shell script` gets neither ~/.zshrc nor ~/.zprofile, so TODOIST_API_TOKEN is missing here: without it the Todoist collector is
# off and the ✓ button fails. Take only that variable from the login shell. The value never gets printed or logged: the marker
# keeps any shell greeting out of it, and it is only exported to the server.
if [ -z "${TODOIST_API_TOKEN:-}" ] && [ -x /bin/zsh ]; then
  tok=$(/bin/zsh -lic 'printf "__PLATE_TOKEN__%s" "$TODOIST_API_TOKEN"' 2>/dev/null </dev/null | sed -n 's/^.*__PLATE_TOKEN__//p' | tail -n 1)
  [ -n "$tok" ] && export TODOIST_API_TOKEN="$tok"
  unset tok
fi
up() { curl -fs -o /dev/null --max-time 1 "$URL/api/ping"; }
if ! up; then
  PORT="$PORT" PLATE_AUTOQUIT=1 nohup sh scripts/start.sh >> "$HOME/Library/Logs/plate-app.log" 2>&1 < /dev/null &
  n=0; until up || [ $n -ge 40 ]; do sleep 0.25; n=$((n + 1)); done
fi
open -a "${PLATE_BROWSER:-Safari}" "$URL"
