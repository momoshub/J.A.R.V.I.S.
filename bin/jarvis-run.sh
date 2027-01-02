#!/usr/bin/env bash
# Run one of the bot's own commands, as whoever this turn is talking to.
#
#   jarvis-run.sh <endpoint> [--show] <command line...>
#
# By default the command's output comes back to the caller ONLY and nothing is
# posted to the thread. `--show` is for a command the person in the thread
# directly asked for: its output then shows there, as if they had typed it.
#
# The ticket is NOT an argument. It is read from JARVIS_RUN_TICKET, which the
# bot puts in this process's environment when it spawns the turn.
#
# That is the whole point. A thread holds one long-lived CLI session, so the
# model's context accumulates every system prompt it has ever been handed - and
# when the ticket was printed in those prompts, the model would sooner or later
# type an old one. Tickets expire, are spent, end with their turn, and die with a restart, so a
# resumed session would reach a point where every command came back "that ticket
# is not valid any more" and nothing could fix it from inside the conversation.
# The environment of a process cannot be stale: it was set when this turn began.
#
# It also closes a worse door. An old ticket in that context belonged to
# whoever was speaking at the time, so reusing one would have run a command as
# somebody else - the exact escalation the ticket exists to prevent.
# @feature command runner for a turn | lets a turn run one of the bot's own commands as the person it is talking to; --show posts the output in the thread | more: docs/reference/commands.md | find: run command, execute, slash command, on behalf
set -uo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: jarvis-run.sh <endpoint> [--show] <command line...>" >&2
  exit 2
fi

ticket=${JARVIS_RUN_TICKET:-}
if [ -z "$ticket" ]; then
  echo "no ticket in this turn's environment - I cannot run a command here" >&2
  exit 3
fi

endpoint=$1
shift

# A resumed session remembers the old signature, which passed the ticket as the
# second argument. Drop a leading ticket-shaped token so an old habit runs the
# command instead of turning the ticket into part of it.
if [[ "${1:-}" =~ ^[0-9a-f]{32}$ ]]; then
  shift
fi

show=""
if [ "${1:-}" = "--show" ]; then
  show=1
  shift
  # An old ticket may follow the flag too.
  if [[ "${1:-}" =~ ^[0-9a-f]{32}$ ]]; then
    shift
  fi
fi

# `"$*"` joins the words with spaces and the bot splits the line again, so the
# caller's quoting is lost. For `watch` that turned a quoted note into options
# and a shell check (bug #116): `watch pr <url> "post --to the thread -- then"`
# read `--to the` as a write target and `then` as the check. So when the command
# is the argument `watch` itself, every argument before the check's own `--`
# argument that holds whitespace or a double quote (straight or curly, so a
# note split over two arguments cannot pair a `“` with a later `”`) goes back in double quotes (`\` and `"`
# escaped), which the watch parser keeps as one note word: a ` -- ` inside it is
# part of the note, so the check must be its own `--` argument. Left as typed:
# the check after `--`, an argument that starts with `--` (an option given with
# its value, `"--every 5m"`), and a first argument that is exactly a named wait
# and its target, in any case (`"pr <url>"`, `"CHECKS <url>"`, `"reply <link> from <@U1>"`);
# a note that merely starts with one of those words, or one with options inside
# it (`"pr <url> --until 2h"`), is quoted like any other. Other commands do not read quotes and are joined as before.
line="$*"
if [ "$#" -gt 0 ] && [ "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" = "watch" ]; then
  line=""
  in_check=""
  n=0
  named_wait='^(pr|checks|reply|url|worker|review)[[:space:]]+[^[:space:]]+([[:space:]]+from[[:space:]]+<@[^[:space:]]+>)?$'
  for a in "$@"; do
    n=$((n + 1))
    if [ -z "$in_check" ] && [ "$a" = "--" ]; then
      in_check=1
    elif [ -n "$in_check" ] || [[ "$a" == --* ]]; then
      :
    elif [ "$n" -eq 2 ] && [[ "$(printf '%s' "$a" | tr '[:upper:]' '[:lower:]')" =~ $named_wait ]]; then
      :
    elif [[ "$a" =~ [[:space:]] || "$a" == *\"* || "$a" == *“* || "$a" == *”* ]]; then
      a=${a//\\/\\\\}
      a=${a//\"/\\\"}
      a="\"$a\""
    fi
    line="${line:+$line }$a"
  done
fi
if [ -z "$line" ]; then
  echo "usage: jarvis-run.sh <endpoint> [--show] <command line...>" >&2
  exit 2
fi

payload=$(TICKET="$ticket" LINE="$line" SHOW="$show" python3 -c 'import json,os; p = {"ticket": os.environ["TICKET"], "line": os.environ["LINE"]}
if os.environ["SHOW"]: p["show"] = True
print(json.dumps(p))')
curl -s -X POST -H "Content-Type: application/json" -d "$payload" "$endpoint"
