#!/usr/bin/env bash
# Verify the bot's own source, then ask it to restart into the change.
#
#   jarvis-restart.sh [--check-only] [--foreground]
#
# It returns AT ONCE: typecheck + tests + the dashboard build take minutes, and a
# turn's Bash tool backgrounds anything past two minutes and SIGTERMs it when the
# turn ends - the checks died mid-way and no restart happened. So the helper
# re-runs itself in its own session (perl POSIX::setsid: macOS has no setsid
# binary; a new session is out of reach of a SIGTERM/SIGHUP sent to the turn's
# process group; without perl the setsid binary, else nohup, which only covers
# SIGHUP), stdin from /dev/null, everything written to a fixed log, and
# prints that log path. The outcome (every step, then "== exit N") is read from the
# log; a child that never started is a non-zero exit at once. A lock
# (restart.lock, pid inside, taken under an flock) refuses a second run while one
# is alive.
# --foreground (or JARVIS_RESTART_FOREGROUND=1) keeps the old synchronous run: it
# is what the detached child itself does, and what the tests use.
# JARVIS_RESTART_DIR holds the log and the lock (default ~/.jarvis/restart).
#
# The restart is NOT done here. A `launchctl kickstart` from inside a turn kills
# the turn that asked for it, so the reply never lands. Instead this asks the
# running bot, over loopback, to exit once it is idle - after its reply has
# posted and no turn is running in any thread - and launchd brings it back.
# While it waits it takes no new work (messages queue in the inbox), and past
# 15 minutes it exits anyway; the turns it cut are picked up again after.
#
# Typecheck and tests both have to pass. A test run killed by a signal (exit 128+N) is logged as killed, not
# failed, and retried once; anything else non-zero refuses. Restarting into code that does not
# compile means crash-looping every fifteen seconds with no way back from Slack.
# The dashboard bundle (web/dist) is rebuilt too: it is not committed and the
# bot serves it as built, so a stale one breaks every page whose API changed.
# --check-only builds it into a throwaway folder, leaving the live one alone.
#
# Under the release supervisor (bin/jarvis-release.sh, see docs/releases.md) the
# checks run on an immutable per-commit copy of HEAD, NOT on the live checkout,
# and `current` only moves to that copy once all three passed. A refusal leaves
# the running release exactly where it was; the supervisor health-checks the new
# one after the restart and goes back to the last known good one by itself.
# Without the supervisor (no launcher.pid) it checks the checkout in place, as before.
# @feature safe restart | checks the bot's source (types, tests, dashboard build), then asks the bot to restart once no turn is running | more: docs/agents/self-update-restart.md | off: full-access turns only | find: reload, reboot, update, apply change, deploy myself
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
STATE_DIR=${JARVIS_RESTART_DIR:-$HOME/.jarvis/restart}
LOG="$STATE_DIR/restart.log"
LOCK="$STATE_DIR/restart.lock"

foreground=${JARVIS_RESTART_FOREGROUND:-}
args=()
for a in "$@"; do
  if [ "$a" = "--foreground" ]; then foreground=1; else args+=("$a"); fi
done
set -- ${args[@]+"${args[@]}"}

if [ -z "$foreground" ]; then
  mkdir -p "$STATE_DIR" || { echo "cannot create $STATE_DIR" >&2; exit 2; }
  # Taking the lock is serialized by an flock on restart.mutex, held on fd 9: perl (or the flock
  # binary) locks the open file and exits, and the lock stays with fd 9 here until it is closed. Two
  # runs that both find a stale lock then take it over one after the other, never both. No perl and
  # no flock binary: unserialized, best effort.
  exec 9>>"$STATE_DIR/restart.mutex" || { echo "cannot open $STATE_DIR/restart.mutex" >&2; exit 2; }
  if command -v perl >/dev/null 2>&1; then
    perl -MFcntl=:flock -e 'open(my $f, ">&=", 9) or die "fd 9: $!"; flock($f, LOCK_EX) or die "flock: $!"' \
      || { echo "cannot lock $STATE_DIR/restart.mutex" >&2; exit 2; }
  elif command -v flock >/dev/null 2>&1; then
    flock 9 || { echo "cannot lock $STATE_DIR/restart.mutex" >&2; exit 2; }
  fi
  if ! mkdir "$LOCK" 2>/dev/null; then
    other=$(cat "$LOCK/pid" 2>/dev/null || true)
    if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
      echo "a restart is already running (pid $other); its log: $LOG" >&2
      exit 1
    fi
    # No pid: a run is between its mkdir and its first write right now. Only a lock left like that for
    # over a minute (that run died in the gap) counts as stale.
    if [ -z "$other" ] && [ -z "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
      echo "a restart is already starting; its log: $LOG" >&2
      exit 1
    fi
    # stale: the run that held it is gone
    rm -rf "$LOCK"
    mkdir "$LOCK" 2>/dev/null || { echo "a restart is already starting; its log: $LOG" >&2; exit 1; }
  fi
  # this run's own pid at once, so the lock is never pid-less; the child's pid replaces it below
  echo "$$" > "$LOCK/pid"
  exec 9>&-
  : > "$LOG"
  export JARVIS_RESTART_FOREGROUND=1 JARVIS_RESTART_LOCK="$LOCK"
  if command -v perl >/dev/null 2>&1; then
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV or die "exec: $!"' bash "$0" ${1+"$@"} </dev/null >>"$LOG" 2>&1 &
  elif command -v setsid >/dev/null 2>&1; then
    # Linux without perl: the setsid binary (not a group leader here, so it does not fork)
    setsid bash "$0" ${1+"$@"} </dev/null >>"$LOG" 2>&1 &
  else
    # Last resort: nohup only shields the child from SIGHUP. It stays in the caller's process group,
    # so the SIGTERM a turn sends its group when it ends still kills it.
    nohup bash "$0" ${1+"$@"} </dev/null >>"$LOG" 2>&1 &
  fi
  child=$!
  disown "$child" 2>/dev/null || true
  # replaced by rename, so a reader never sees an empty pid file
  echo "$child" > "$LOCK/pid.new" && mv -f "$LOCK/pid.new" "$LOCK/pid"
  # return only once the child runs in its own session (its first act is a "== started" line in the
  # log): a SIGTERM to the turn's group right after this returns must not catch it before setsid
  started=""
  for _ in $(seq 1 150); do
    if grep -q '^== started' "$LOG" 2>/dev/null; then started=1; break; fi
    kill -0 "$child" 2>/dev/null || break
    sleep 0.1
  done
  if [ -z "$started" ] && grep -q '^== started' "$LOG" 2>/dev/null; then started=1; fi
  if [ -z "$started" ] && ! kill -0 "$child" 2>/dev/null; then
    # it died before its first line ran (the exec failed): nothing is running, so free the lock
    [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$child" ] && rm -rf "$LOCK"
    echo "the restart helper did not start (pid $child exited at once); nothing was checked or restarted. Its log: $LOG" >&2
    cat "$LOG" >&2 2>/dev/null || true
    exit 1
  fi
  echo "restart helper running detached (pid $child); it returns now, read the outcome from the log (ends with '== exit N'): $LOG"
  exit 0
fi

if [ -n "${JARVIS_RESTART_LOCK:-}" ]; then
  # it is rm -rf'd on exit, so only ever a restart.lock, and the checks below never see it
  restart_lock=$JARVIS_RESTART_LOCK
  unset JARVIS_RESTART_LOCK
  case $restart_lock in
    */restart.lock) ;;
    *) echo "JARVIS_RESTART_LOCK must name a restart.lock, not $restart_lock" >&2; exit 2 ;;
  esac
  echo "== started (pid $$)"
  # only the lock this run holds is removed (its pid, or its parent's when it ends before the parent
  # wrote the child's pid in): one that a later run took over stays
  trap 'code=$?; held=$(cat "$restart_lock/pid" 2>/dev/null); { [ "$held" = "$$" ] || [ "$held" = "$PPID" ]; } && rm -rf "$restart_lock"; echo "== exit $code"' EXIT
fi

REPO=${JARVIS_SOURCE_REPO:-${JARVIS_REPO:-$(cd "$(dirname "$0")/.." && pwd)}}
PORT=${DASHBOARD_PORT:-2002}
RELEASES=${JARVIS_RELEASES_DIR:-$HOME/.jarvis/releases}
RELEASE_SH="$RELEASES/bin/jarvis-release.sh"
[ -x "$RELEASE_SH" ] || RELEASE_SH="$(cd "$(dirname "$0")" && pwd)/jarvis-release.sh"
cd "$REPO" || { echo "cannot enter $REPO" >&2; exit 2; }

supervised=""
pid=$(cat "$RELEASES/launcher.pid" 2>/dev/null || true)
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then supervised=1; fi

# The reason is shown to anyone who writes in while it waits, so name the
# change: the PR number off the last merge, plus the newest real commit subject.
pr=$(git log -1 --merges --format=%s 2>/dev/null | sed -n 's/^Merge pull request \(#[0-9]*\).*/\1 /p')
subject=$(git log -1 --no-merges --format=%s 2>/dev/null)
reason="picking up ${pr}${subject:-a change}"

release=""
if [ -n "$supervised" ]; then
  sha=$(git rev-parse HEAD 2>/dev/null) || { echo "REFUSING TO RESTART: $REPO is not a git checkout" >&2; exit 1; }
  if [ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]; then
    echo "note: uncommitted changes in $REPO are NOT part of the release (it is built from $sha)" >&2
  fi
  echo "== release ${sha:0:12} (built outside the live checkout)"
  release=$("$RELEASE_SH" prepare "$sha") || { echo "REFUSING TO RESTART: could not prepare release $sha" >&2; exit 1; }
  cd "$release" || { echo "cannot enter $release" >&2; exit 2; }
fi

echo "== typecheck"
if ! bun run typecheck; then
  echo "REFUSING TO RESTART: typecheck failed" >&2
  exit 1
fi

# A full run killed by a signal is not a red build (bug #101): another session cleaned up "its" stale tests
# with `pkill -f "bun test"` and hit this run, which waited in the test-lock under the same name. bun exits
# 128+N when a signal ends it (the test-lock preload's handlers exit 129/130/143 the same way), so only such
# an exit is told apart and retried once, queuing under the test-lock again. Any exit below 128 is a real
# failure and refuses at once, with or without a test summary: a crash or a test that calls process.exit is
# not to be retried into a restart.
tests_out=$(mktemp "${TMPDIR:-/tmp}/jarvis-restart-tests.XXXXXX") || { echo "REFUSING TO RESTART: cannot create a temp file for the test output" >&2; exit 1; }
run_tests() {
  bun test 2>&1 | tee "$tests_out"
  return "${PIPESTATUS[0]}"
}
echo "== tests (queues behind any other full bun test on this host, see bunfig.toml)"
attempt=1
while :; do
  run_tests
  rc=$?
  [ "$rc" -eq 0 ] && break
  if [ "$rc" -ge 128 ]; then
    echo "== test run was killed (signal $((rc - 128))), not a test failure (exit $rc; attempt $attempt)" >&2
    if [ "$attempt" -lt 2 ]; then
      attempt=2
      echo "== tests, retry once (queues under the test-lock again)"
      continue
    fi
    rm -f "$tests_out"
    echo "REFUSING TO RESTART: the test run was killed twice (signal $((rc - 128))), no test failed; find what is killing it (a pkill/killall by name?) and run this again" >&2
    exit 1
  fi
  if grep -q '^\[test-lock\] gave up' "$tests_out"; then
    rm -f "$tests_out"
    echo "REFUSING TO RESTART: could not get the test lock (another full bun test held it past the timeout), no test result" >&2
    exit 1
  fi
  if ! grep -Eq '^Ran [0-9]+ tests? across' "$tests_out"; then
    echo "test run ended without a test summary (exit $rc): counted as a failure" >&2
  fi
  rm -f "$tests_out"
  echo "REFUSING TO RESTART: tests failed" >&2
  exit 1
done
rm -f "$tests_out"

if [ "${1:-}" = "--check-only" ]; then
  echo "== dashboard build (throwaway, --check-only)"
  out_dir=$(mktemp -d "${TMPDIR:-/tmp}/jarvis-web.XXXXXX")
  (cd web && bun install && bun x vite build --outDir "$out_dir" --emptyOutDir)
  built=$?
  rm -rf "$out_dir"
  if [ "$built" -ne 0 ]; then
    echo "dashboard build failed" >&2
    exit 1
  fi
  echo "checks passed; not restarting (--check-only)"
  exit 0
fi

echo "== dashboard build"
if ! bun run build:web; then
  echo "REFUSING TO RESTART: dashboard build failed" >&2
  exit 1
fi

if [ -n "$release" ]; then
  # Checks passed on the copy. Only now does `current` move; last-good stays put
  # until the supervisor has seen the new release answer /health.
  "$RELEASE_SH" activate "$sha" || { echo "REFUSING TO RESTART: could not activate release $sha" >&2; exit 1; }
fi

payload=$(REASON="$reason" bun -e 'console.log(JSON.stringify({ reason: process.env.REASON }))')

echo "== asking the bot to restart ($reason)"
# /api/restart is an admin endpoint: it needs the dashboard secret, read here on the host (dashboard-auth.sh)
# and handed to curl on stdin, so it is not in any argv.
# shellcheck source=dashboard-auth.sh
. "$HERE/dashboard-auth.sh"
export JARVIS_SOURCE_REPO="$REPO"
# Bootstrap: a bot still running the build from before the dashboard secret never made the file (the new
# code makes it on its first boot), so it cannot be signed for - and the new code is exactly what this
# restart is meant to start. ONLY an absent file (ENOENT) falls back to an unsigned request: a pre-auth bot takes
# it, a bot with the secret refuses it (401, or 503 without a secret), so nothing is weakened. A file that
# exists but is unreadable or empty is a sandboxed or broken host, not a bootstrap, and stays an error.
secret_file=$(dashboard_secret_path)
curl_auth=(-K -)
auth_cfg=""
unsigned=""
# `test -e` is false on ANY stat error (the seatbelt denies the lookup, a parent folder is unsearchable), so
# "absent" is only what the lookup itself says: ENOENT. Anything else that stops the lookup stays an error.
stat_err=$(LC_ALL=C ls -ld -- "$secret_file" 2>&1 >/dev/null) || true
if [ -z "$stat_err" ]; then
  auth_cfg=$(dashboard_curl_config) || { echo "checks passed, but the restart request cannot be signed: no dashboard secret" >&2; exit 1; }
elif case $stat_err in *"No such file or directory"*) true ;; *) false ;; esac; then
  unsigned=1
  curl_auth=()
  echo "WARNING: no dashboard secret yet ($secret_file does not exist), sending unsigned for a pre-auth bot" >&2
else
  echo "checks passed, but the restart request cannot be signed: $secret_file cannot be looked at ($stat_err)" >&2
  exit 1
fi
# the status code rides after the body on its own line, so a refusal can be told from a dead port
reply=$(printf '%s\n' "$auth_cfg" | curl -s --max-time 10 ${curl_auth[@]+"${curl_auth[@]}"} -w '\n%{http_code}' -X POST "http://127.0.0.1:${PORT}/api/restart" \
  -H 'content-type: application/json' -d "$payload")
code=${reply##*$'\n'}
out=${reply%$'\n'*}
if [ -n "$unsigned" ] && { [ "$code" = 401 ] || [ "$code" = 503 ]; }; then
  echo "checks passed, but the bot refused the unsigned restart request (HTTP $code): it is running the dashboard-secret build and the secret file $secret_file is missing here. Not retrying. Check DASHBOARD_SECRET_PATH, or restore the file (the bot's boot log says why it has none), then run this again" >&2
  exit 1
fi
if printf '%s' "$out" | grep -q '"ok":true'; then
  echo "checks passed; restarting once idle (reply lands first, new messages queue, running turns get up to 15 min, then are cut and picked up again)"
  if [ -n "$release" ]; then
    echo "the supervisor health-checks release ${sha:0:12} after the restart and returns to the last known good one by itself if it fails: $RELEASE_SH status"
  fi
else
  echo "checks passed, but the restart request failed: $out" >&2
  exit 1
fi
