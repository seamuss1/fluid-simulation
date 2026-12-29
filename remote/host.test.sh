#!/bin/bash
# Exercises host.sh and guard.sh with a stand-in for docker. Needs Linux (flock).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/lab/app" "$work/dri/by-path"; cp -r "$here" "$work/lab/app/remote"
touch "$work/dri/card1" "$work/dri/renderD129"
ln -s ../card1 "$work/dri/by-path/pci-0-card"; ln -s ../renderD129 "$work/dri/by-path/pci-0-render"

# One container at most, kept in files: its state and its session.
cat >"$work/docker" <<'FAKE'
#!/bin/bash
c=$(dirname "$0")/container
[ -e "$(dirname "$0")/broken" ] && exit 1
case $1 in
  ps) cat "$c.state" 2>/dev/null || true ;;
  inspect) cat "$c.session" ;;
  run) sleep "${SLOW:-0}"; [ -e "$c.state" ] && exit 125
       for a in "$@"; do case $a in fluid.session=*) echo "${a#*=}" >"$c.session" ;; esac; done; echo running >"$c.state" ;;
  stop) [ -e "$c.state" ] && echo exited >"$c.state" ;;
  rm) rm -f "$c.state" "$c.session" ;;
  logs) echo "log line"; while [ "$(cat "$c.state" 2>/dev/null)" = running ]; do sleep 0.05; done ;;
  wait) [ -e "$c.state" ] && echo 0 || exit 1 ;;
esac
FAKE
chmod +x "$work/docker"
export FLUID_DOCKER="$work/docker" FLUID_DRI="$work/dri"
host() { bash "$work/lab/app/remote/host.sh" "$@"; }
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', wanted '$3'"; fails=1; fi; }

host running; check "nothing is running at first" $? 1
echo tok | host run session-one card1 bg serve; check "a session starts" $? 0
host running; check "and is running" $? 0
echo tok | host run session-two card1 bg serve 2>/dev/null; check "a second one is refused" $? 1
host stop session-two >/dev/null; host running; check "stopping the refused one leaves the first alone" $? 0
host stop session-one >/dev/null; host running; check "stopping by id works" $? 1
echo tok | host run session-one card1 bg serve 2>/dev/null; check "a cancelled session can never start" $? 1
[ -z "$(ls "$work/lab/state/.env."* 2>/dev/null)" ]; check "no token file is left behind" $? 0

# Ctrl+C races: "stop" arrives while "run" is on its way or creating the container.
left=0
for n in $(seq 1 12); do
  (echo tok | SLOW=0.0$((n % 4)) host run "race-$n-xxxx" card1 bg serve >/dev/null 2>&1) & a=$!
  (sleep 0.0$((n % 5)); host stop "race-$n-xxxx" >/dev/null 2>&1) & b=$!
  wait $a $b
  host running && left=$((left + 1))
done
check "no container survives a stop, whichever comes first" $left 0

(host run session-three card1 fg bench >"$work/out"; echo $? >"$work/code") & sleep 0.6; echo exited >"$work/container.state"; wait
check "a finished batch run reports its exit code" "$(cat "$work/code") $(cat "$work/out")" "0 log line"
host stop >/dev/null
echo exited >"$work/container.state"; host running; check "an exited container is not running" $? 1
echo tok | host run session-four card1 bg serve; check "and does not block the next session" $? 0
touch "$work/broken"; host running; check "a docker failure is unknown, not stopped" $? 2
host stop >/dev/null 2>&1; check "and stop does not claim success" $? 1

# guard.sh ends the program at the deadline even if the program ignores it.
sed "s#/state/deadline#$work/deadline#; s#/lab/remote/runner.mjs#$work/runner#; s#^node #bash #; s#end + 10#end#" "$here/guard.sh" >"$work/guard.sh"
echo 'trap "" TERM; while :; do sleep 0.2; done' >"$work/runner"
echo $(($(date +%s) + 2)) >"$work/deadline"; start=$(date +%s)
bash "$work/guard.sh" 2>/dev/null; check "the guard stops a stuck run" "$? $(( $(date +%s) - start <= 12 ))" "1 1"
echo 'exit 3' >"$work/runner"; echo $(($(date +%s) + 60)) >"$work/deadline"
bash "$work/guard.sh"; check "the guard passes exit codes on" $? 3
rm "$work/deadline"; bash "$work/guard.sh" 2>/dev/null; check "no deadline means no run" $? 1
exit $fails
