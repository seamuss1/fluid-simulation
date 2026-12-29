#!/bin/bash
# Container entry point: runs the lab until it finishes or the GPU reservation ends.
# It is separate from the Node process so that a hung runner still lets go of the GPU.
set -u
DEADLINE=/state/deadline

expired() {
  local end
  end=$(cat "$DEADLINE" 2>/dev/null) || return 0
  [[ "$end" =~ ^[0-9]{10}$ ]] || return 0
  # Ten seconds after the runner's own check, which says goodbye to the viewer first.
  (( $(date +%s) > end + 10 ))
}

expired && { echo "guard: no time left on the GPU reservation" >&2; exit 1; }
node /lab/remote/runner.mjs "$@" &
child=$!
trap 'kill -TERM "$child" 2>/dev/null' TERM INT
while kill -0 "$child" 2>/dev/null; do
  if expired; then
    echo "guard: the GPU reservation ended; stopping" >&2
    kill -TERM "$child" 2>/dev/null
    for _ in 1 2 3 4 5; do kill -0 "$child" 2>/dev/null || break; sleep 1; done
    kill -KILL "$child" 2>/dev/null
    exit 1
  fi
  sleep 2 &
  wait -n "$child" $! 2>/dev/null
done
wait "$child"
