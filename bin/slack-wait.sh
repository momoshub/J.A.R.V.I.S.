#!/usr/bin/env bash
# Has anything new been said in this thread?
#
#   slack-wait.sh <channel> <thread-ts> <after-ts> [from-user-id] [own-ids]
#
# Exits 0 as soon as a reply newer than <after-ts> exists (optionally only one
# from a given person) and prints "ts=<its ts> <what it said>" - the ts is what
# the next watch on this thread starts after. A post by <own-ids> (the bot's user id
# and bot id, comma separated: the bot itself) never counts: its own message in the thread is not the answer. 1 while there is nothing new, and 2 if the thread could
# not be read for good (channel_not_found, thread_not_found, invalid_auth,
# missing_scope, not_in_channel on a private channel, an unreadable answer): a watch counts exit 2 as a BROKEN check
# and gives up after ten in a row, with the reason from stderr. A read that
# fails for a moment (ratelimited, fatal_error, internal_error,
# service_unavailable, request_timeout, or no answer at all from the proxy) is
# "not yet", exit 1, so an outage of Slack never ends a long watch.
#
# This poll is the FALLBACK of `watch reply`: the Slack message event fires the
# watch the moment a reply lands (application/replyWatch.ts), and this catches
# what an event missed, so it runs every few minutes, not every minute.
#
# This is what lets the bot wait for an ANSWER: another agent's investigation
# posted back into the thread, a colleague confirming a deploy, Amazon Q
# reporting a build. Without it, waiting on a person or another bot means
# ending the turn and hoping somebody prods it later.
#
# It reads only what is newer than <after-ts> (`oldest`) and follows the cursor
# through every page. conversations.replies is oldest first, so a plain read of
# one page of a thread over 200 messages never contained the newest replies and
# the watch answered "nothing new" until its deadline.
set -uo pipefail

# Slack answers that say "try again", not "this will never work".
TRANSIENT='ratelimited fatal_error internal_error service_unavailable request_timeout'

here=$(cd "$(dirname "$0")" && pwd)
channel=${1:?channel}
thread=${2:?thread ts}
after=${3:?after ts}
from=${4:-}
self=${5:-}

# <thread-ts> may be a REPLY's ts (a link to a message inside a thread): Slack then
# returns just that one message, so the check would sit at exit 1 forever. Ask
# which thread it belongs to first and poll that root.
# slack-read.sh's own status is not the answer (a private channel the bot was not invited to
# returns its not_in_channel JSON AND a non-zero status): read what it printed, whatever the
# status, and let the parser below decide - empty is "no answer" (1), not_in_channel is for good (2).
rootout=$("$here/slack-read.sh" root "$channel" "$thread" 2>/dev/null)
root=$(printf '%s' "$rootout" | python3 -c '
import json, sys
raw = sys.stdin.read()
if not raw.strip():
    print("no answer from Slack", file=sys.stderr)
    sys.exit(1)
try:
    d = json.loads(raw)
    m = (d.get("messages") or [{}])[0]
    if not d.get("ok"):
        e = d.get("error", "not ok")
        print("Slack said: %s" % e, file=sys.stderr)
        sys.exit(1 if e in sys.argv[2].split() else 2)
    print(m.get("thread_ts") or m.get("ts") or sys.argv[1])
except SystemExit:
    raise
except Exception:
    print("unreadable answer from Slack", file=sys.stderr)
    sys.exit(2)
' "$thread" "$TRANSIENT") || exit $?
thread=$root

# A bound, not a target: 20 pages of 200 is 4000 new replies in one interval.
max_pages=20
cursor=""
page=0

while [ "$page" -lt "$max_pages" ]; do
  out=$("$here/slack-read.sh" replies-since "$channel" "$thread" "$after" $cursor 2>/dev/null)
  # prints "hit" or "none <next-cursor>"; exits 2 when the page is not usable
  res=$(printf '%s' "$out" | python3 -c '
import json, sys
after = float(sys.argv[1])
who = sys.argv[2]
me = sys.argv[4]
raw = sys.stdin.read()
if not raw.strip():
    print("no answer from Slack", file=sys.stderr)
    sys.exit(1)
try:
    d = json.loads(raw)
except Exception:
    print("unreadable answer from Slack", file=sys.stderr)
    sys.exit(2)
if not d.get("ok"):
    e = d.get("error", "not ok")
    print("Slack said: %s" % e, file=sys.stderr)
    sys.exit(1 if e in sys.argv[3].split() else 2)
for m in d.get("messages", []):
    try:
        ts = float(m.get("ts", 0))
    except (TypeError, ValueError):
        continue
    if ts <= after:
        continue
    # Its own post is never the answer the bot waits for.
    if me and (m.get("user") in me.split(",") or m.get("bot_id") in me.split(",")):
        continue
    if who and m.get("user") != who and m.get("bot_id") != who:
        continue
    # Something was said, and it was not the thread parent being re-read.
    print("hit ts=" + str(m.get("ts")) + " " + m.get("text", "")[:300].replace("\n", " "))
    sys.exit(0)
print("none " + ((d.get("response_metadata") or {}).get("next_cursor") or ""))
' "$after" "$from" "$TRANSIENT" "$self") || exit $?
  case "$res" in
    hit*) printf '%s\n' "${res#hit }"; exit 0 ;;
  esac
  cursor=${res#none }
  [ -n "$cursor" ] || exit 1
  page=$((page + 1))
done
echo "slack-wait: gave up after $max_pages pages of replies" >&2
exit 2
