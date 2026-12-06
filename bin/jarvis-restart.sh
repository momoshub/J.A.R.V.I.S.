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
# process group), stdin from /dev/null, everything written to a fixed log, and
# prints that log path. The outcome (every step, then "== exit N") is read from the
# log. A lock (restart.lock, pid inside) refuses a second run while one is alive.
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
# Typecheck and tests both have to pass. Restarting into code that does not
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
  if ! mkdir "$LOCK" 2>/dev/null; then
    other=$(cat "$LOCK/pid" 2>/dev/null || true)
    if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
      echo "a restart is already running (pid $other); its log: $LOG" >&2
      exit 1
    fi
    # stale: the run that held it is gone (or never got to write its pid)
    rm -rf "$LOCK"
    mkdir "$LOCK" 2>/dev/null || { echo "a restart is already starting; its log: $LOG" >&2; exit 1; }
  fi
  : > "$LOG"
  export JARVIS_RESTART_FOREGROUND=1 JARVIS_RESTART_LOCK="$LOCK"
  if command -v perl >/dev/null 2>&1; then
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV or die "exec: $!"' bash "$0" ${1+"$@"} </dev/null >>"$LOG" 2>&1 &
  else
    nohup bash "$0" ${1+"$@"} </dev/null >>"$LOG" 2>&1 &
  fi
  child=$!
  disown "$child" 2>/dev/null || true
  echo "$child" > "$LOCK/pid"
  # return only once the child runs in its own session (it marks that as its first act): a
  # SIGTERM to the turn's group right after this returns must not catch it before setsid
  for _ in $(seq 1 150); do
    [ -e "$LOCK/started" ] && break
    kill -0 "$child" 2>/dev/null || break
    sleep 0.1
  done
  echo "restart helper running detached (pid $child); it returns now, read the outcome from the log (ends with '== exit N'): $LOG"
  exit 0
fi

if [ -n "${JARVIS_RESTART_LOCK:-}" ]; then
  : > "$JARVIS_RESTART_LOCK/started"
  trap 'code=$?; rm -rf "$JARVIS_RESTART_LOCK"; echo "== exit $code"' EXIT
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

echo "== tests (queues behind any other full bun test on this host, see bunfig.toml)"
if ! bun test; then
  echo "REFUSING TO RESTART: tests failed" >&2
  exit 1
fi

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
