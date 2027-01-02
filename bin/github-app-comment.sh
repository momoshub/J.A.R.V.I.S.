#!/usr/bin/env bash
# Post a turn's answer to GitHub as the GitHub App.
#
#   github-app-comment.sh <owner/repo> <issue-or-pr-number> <body-file>
#
# The ticket comes from the file JARVIS_RUN_TICKET_FILE names (an Orca worker's
# own) when that is set, else from JARVIS_RUN_TICKET in this process's
# environment (a chat turn's), never from an argument: the same order and the
# same exit 3 on an unreadable file as github-app.sh. The bot resolves it to the Slack thread
# this turn runs in, and only posts if that thread was opened for exactly this
# issue/PR - so a turn can answer the call it came from and nothing else. The
# app's private key never reaches the turn; the bot holds it.
#
# Endpoint, first that is set: GITHUB_APP_COMMENT_URL; the loopback dashboard on
# DASHBOARD_PORT; the base URL on line 2 of the JARVIS_RUN_TICKET_FILE (a
# worker's ticket file; its shell has no DASHBOARD_PORT); else 2001. A failed
# call names the endpoint it tried (GITHUB_APP_PRINT_ENDPOINT=1 prints it and exits,
# sending nothing).
# @feature GitHub answer | posts a turn's answer on the issue or PR its thread was opened from, as the GitHub App | more: docs/agents/github-app-and-worker-tickets.md | off: only that one issue or PR, and only with the GitHub App set up | find: comment, reply on github, issue, mention
set -uo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: github-app-comment.sh <owner/repo> <issue-or-pr-number> <body-file>" >&2
  exit 2
fi

ticket=
ticket_base=
# A worker's ticket file: line 1 the token, line 2 (optional) where the bot listens.
# It wins over JARVIS_RUN_TICKET, which in a worker is its coordinator's turn ticket.
if [ -n "${JARVIS_RUN_TICKET_FILE:-}" ]; then
  ticket=$(sed -n 1p "$JARVIS_RUN_TICKET_FILE" 2>/dev/null | tr -d '[:space:]')
  if [ -z "$ticket" ]; then
    echo "JARVIS_RUN_TICKET_FILE is set but holds no readable ticket ($JARVIS_RUN_TICKET_FILE) - I cannot post to GitHub here (unset it to use this turn's JARVIS_RUN_TICKET)" >&2
    exit 3
  fi
  ticket_base=$(sed -n 2p "$JARVIS_RUN_TICKET_FILE" 2>/dev/null | tr -d '[:space:]')
  # Digits only after the colon: a glob like [0-9]* would let
  # http://127.0.0.1:1@evil.example through (curl reads 127.0.0.1:1 as userinfo).
  case "$ticket_base" in
    http://127.0.0.1:*[!0-9]* | http://127.0.0.1:) ticket_base= ;;
    http://127.0.0.1:*) ;;
    *) ticket_base= ;;
  esac
else
  ticket=${JARVIS_RUN_TICKET:-}
fi
if [ -z "$ticket" ]; then
  echo "no ticket in this turn's environment - I cannot post to GitHub here" >&2
  exit 3
fi

repo=$1
number=$2
file=$3
if [ ! -s "$file" ]; then
  echo "body file $file is missing or empty" >&2
  exit 2
fi

# Explicit URL, then DASHBOARD_PORT, then the ticket file's base URL, then 2001.
if [ -n "${GITHUB_APP_COMMENT_URL:-}" ]; then
  endpoint=$GITHUB_APP_COMMENT_URL
elif [ -z "${DASHBOARD_PORT:-}" ] && [ -n "$ticket_base" ]; then
  endpoint=$ticket_base/api/github-app/comment
else
  endpoint=http://127.0.0.1:${DASHBOARD_PORT:-2001}/api/github-app/comment
fi
# Debug/test hook: print the endpoint this call would use and stop, sending nothing.
if [ -n "${GITHUB_APP_PRINT_ENDPOINT:-}" ]; then
  printf '%s\n' "$endpoint"
  exit 0
fi
payload=$(TICKET="$ticket" REPO="$repo" NUM="$number" FILE="$file" python3 -c '
import json, os
print(json.dumps({
    "ticket": os.environ["TICKET"],
    "repo": os.environ["REPO"],
    "number": int(os.environ["NUM"]) if os.environ["NUM"].isdigit() else 0,
    "body": open(os.environ["FILE"], encoding="utf-8").read(),
}))')
response=$(curl -s -X POST -H "Content-Type: application/json" -d "$payload" "$endpoint")
if [ -z "$response" ]; then
  echo "no usable answer from the bot at $endpoint" >&2
  exit 1
fi
printf '%s\n' "$response"
