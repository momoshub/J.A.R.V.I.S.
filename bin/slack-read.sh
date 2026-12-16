#!/usr/bin/env bash
# Read Slack with the bot's OWN token: history, a thread, a channel, a user.
#
#   slack-read.sh history  <channel> [limit] [latest-ts]
#   slack-read.sh replies  <channel> <thread-ts> [limit]
#   slack-read.sh replies-since <channel> <thread-ts> <after-ts> [cursor]
#   slack-read.sh root     <channel> <ts>
#   slack-read.sh info     <channel>
#   slack-read.sh user     <user-id>
#   slack-read.sh find     <#channel-name>
#
# Sandboxed roles have no `curl`, and for good reason: a general outbound
# request is an exfiltration channel. But the bot can genuinely read these, so
# refusing is a worse answer than a narrow door. This script is that door - read
# methods only, and it cannot post, edit, delete, invite or set anything. It
# calls Slack through slack-api.sh: the turn holds a ticket for this run, never
# the bot's token, and the bot applies its own allowlist as well.
#
# A PUBLIC channel the bot has not joined returns `not_in_channel`. Rather than
# fail, it joins (the bot has channels:join) and retries, and says so on
# stderr - a join is visible to everyone in the channel, so it is never silent.
# A PRIVATE channel it was not invited to stays refused, which is correct.
#
# History and replies are CLEANED before they are printed. A message the bot
# streamed into carries a `task_card` block per tool call, and Slack's flattened
# `text` runs those titles together with the actual reply - invisible in Slack,
# but read back here it looks exactly as though the bot had typed its own shell
# commands into the channel. The blocks themselves are dropped too: they are the
# bulk of the payload (a 12-message thread came back at 47KB) and they say
# nothing the text does not.
#
# `replies-since` is the cheap read a thread watch polls with: ONE raw page of
# at most 200 replies strictly newer than <after-ts> (Slack's `oldest`), so a
# long thread never costs more than the new messages, and the caller follows
# `response_metadata.next_cursor` for more. No cleaning and no naming: a watch
# only asks whether anyone spoke, and naming a 280-message thread is one
# users.info call per author, which is how a check ran out of its 30 seconds.
#
# `root` answers what thread a ts belongs to: conversations.replies on a ts that is a REPLY returns only that
# one message (its `thread_ts` names the real root), so a watch armed on a reply link must re-read the root.
#
# Every user id is NAMED before it is printed. The raw payload carries only
# `user: U0ALEX00001` and `<@U0ALEX00001>` in the text, and a model handed that
# fills in a name from memory: it once named the wrong person as the
# author of a message. Each distinct id is looked up once with
# users.info, the message gets a `user_name` field and every mention becomes
# `<@U…:name>`, the same shape the turn's own prompt uses for the trigger
# message and every earlier message of the transcript (speaker and mentions
# alike). The name is the display name, else the real name, else the
# handle. An id that cannot be resolved stays as it is, never guessed. A reply
# writes the bare `<@U…>`: the outbound formatter strips `:name`.
#
# A user-group tag gets the same treatment: Slack sends `<!subteam^S…>` with no
# handle, so a model reading it guesses a `<@S…>` user mention, which pings
# nobody. ONE usergroups.list per read (only when a group is tagged) names every
# group, `<!subteam^S…>` -> `<!subteam^S…:handle>`. Without the usergroups:read
# scope, or on any failure, the tag stays as it is and the reason goes to stderr.
set -uo pipefail

here=$(cd "$(dirname "$0")" && pwd)

# api <method> key=value...
api() {
  "$here/slack-api.sh" "$@"
}

ok() { printf '%s' "$1" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("ok") else 1)' 2>/dev/null; }
err() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("error",""))' 2>/dev/null; }

# Join a public channel so its history can be read, then hand back the retry.
join_if_public() {
  local channel=$1
  local info; info=$(api conversations.info "channel=$channel")
  if [ "$(printf '%s' "$info" | python3 -c 'import json,sys; c=json.load(sys.stdin).get("channel",{}); print(c.get("is_private"))' 2>/dev/null)" != "False" ]; then
    echo "refusing: $channel is private and the bot was not invited to it" >&2
    return 1
  fi
  echo "note: joining public channel $channel to read it" >&2
  api conversations.join "channel=$channel" >/dev/null
}

read_with_join() {
  local method=$1; shift
  local out; out=$(api "$method" "$@")
  if ! ok "$out" && [ "$(err "$out")" = "not_in_channel" ]; then
    local channel=""
    for a in "$@"; do case "$a" in channel=*) channel=${a#channel=} ;; esac; done
    join_if_public "$channel" || { printf '%s' "$out"; return 1; }
    out=$(api "$method" "$@")
  fi
  printf '%s' "$out"
}

# Drop the rendering, keep the conversation: tool-card titles out of `text`,
# `blocks` and `bot_profile` out of every message. Anything unparseable is
# passed through untouched, because a cleaner is never worth a lost read.
clean() {
  python3 -c '
import json, sys
raw = sys.stdin.read()
try:
    d = json.loads(raw)
    for m in d.get("messages", []):
        text = m.get("text", "")
        at = 0
        for b in m.get("blocks", []) or []:
            if b.get("type") != "task_card":
                continue
            title = (b.get("title") or "").strip()
            if not title:
                continue
            i = text.find(title, at)
            if i == -1:
                continue
            end = i + len(title)
            if text[end:end + 1] == " ":
                end += 1
            elif i > 0 and text[i - 1] == " ":
                i -= 1
            text = text[:i] + text[end:]
            at = i
        m["text"] = text.strip()
        m.pop("blocks", None)
        m.pop("bot_profile", None)
        if "root" in m:
            m["root"].pop("blocks", None)
    json.dump(d, sys.stdout, ensure_ascii=False)
except Exception:
    sys.stdout.write(raw)
'
}

# Every user id in the messages: authors, mentions, reply_users, reactions.
user_ids() {
  python3 -c '
import json, re, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
seen = []
def add(u):
    if isinstance(u, str) and re.fullmatch(r"[UW][A-Z0-9]{2,}", u) and u not in seen:
        seen.append(u)
for m in d.get("messages", []):
    add(m.get("user"))
    add(m.get("parent_user_id"))
    for u in m.get("reply_users", []) or []:
        add(u)
    for u in re.findall(r"<@([UW][A-Z0-9]+)(?:\|[^>]*)?>", m.get("text", "")):
        add(u)
print("\n".join(seen[:100]))
'
}

# Look each id up once, then write the names in. Unparseable input, or an id
# users.info will not answer for, passes through untouched.
name_users() {
  local raw; raw=$(cat)
  # lookups go through a file and the payload through stdin, never the env: a
  # big read would pass ARG_MAX and exec would fail before the fallback runs
  local lookups; lookups=$(mktemp "${TMPDIR:-/tmp}/slack-read.XXXXXX") || { printf '%s' "$raw"; return; }
  local id
  for id in $(printf '%s' "$raw" | user_ids); do
    printf '%s\t%s\n' "$id" "$(api users.info "user=$id" | tr -d '\n')" >> "$lookups"
  done
  if [[ $raw == *'<!subteam^'* ]]; then
    local groups; groups=$(api usergroups.list | tr -d '\n')
    if ! ok "$groups"; then
      local why; why=$(err "$groups")
      echo "note: usergroups.list failed (${why:-no answer}); user groups stay bare ids$([ "$why" = missing_scope ] && echo ' (the Slack app needs usergroups:read)')" >&2
    fi
    printf 'GROUPS\t%s\n' "$groups" >> "$lookups"
  fi
  printf '%s' "$raw" | LOOKUPS="$lookups" python3 -c '
import json, os, re, sys
raw = sys.stdin.read()
names = {}
groups = {}
for line in open(os.environ["LOOKUPS"], encoding="utf-8").read().splitlines():
    uid, _, body = line.partition("\t")
    if uid == "GROUPS":
        try:
            for g in json.loads(body).get("usergroups") or []:
                if g.get("id") and g.get("handle"):
                    groups[g["id"]] = g["handle"]
        except Exception:
            pass
        continue
    try:
        u = json.loads(body).get("user") or {}
    except Exception:
        continue
    p = u.get("profile") or {}
    name = p.get("display_name") or p.get("real_name") or u.get("real_name") or u.get("name")
    if name:
        names[uid] = name
try:
    d = json.loads(raw)
    def mention(mt):
        uid = mt.group(1)
        return "<@%s:%s>" % (uid, names[uid]) if uid in names else mt.group(0)
    def group(mt):
        handle = groups.get(mt.group(1)) or (mt.group(2) or "").lstrip("@").strip()
        return "<!subteam^%s:%s>" % (mt.group(1), handle) if handle else mt.group(0)
    for m in d.get("messages", []):
        if m.get("user") in names:
            m["user_name"] = names[m["user"]]
        if "text" in m:
            m["text"] = re.sub(r"<@([UW][A-Z0-9]+)(?:\|[^>]*)?>", mention, m["text"])
            m["text"] = re.sub(r"<!subteam\^(S[A-Z0-9]+)(?:\|([^>]*))?>", group, m["text"])
    json.dump(d, sys.stdout, ensure_ascii=False)
except Exception:
    sys.stdout.write(raw)
' || printf '%s' "$raw"
  rm -f "$lookups"
}

case "${1:-}" in
  history) read_with_join conversations.history "channel=${2:?channel}" "limit=${3:-20}" ${4:+"latest=$4"} ${4:+"inclusive=true"} | clean | name_users ;;
  replies) read_with_join conversations.replies "channel=${2:?channel}" "ts=${3:?thread ts}" "limit=${4:-50}" | clean | name_users ;;
  replies-since) read_with_join conversations.replies "channel=${2:?channel}" "ts=${3:?thread ts}" "oldest=${4:?after ts}" "limit=200" ${5:+"cursor=$5"} ;;
  root)    read_with_join conversations.replies "channel=${2:?channel}" "ts=${3:?ts}" "limit=1" ;;
  info)    api conversations.info "channel=${2:?channel}" ;;
  user)    api users.info "user=${2:?user id}" ;;
  find)    api conversations.list "types=public_channel" "limit=1000" "exclude_archived=true" ;;
  *)
    echo "usage: slack-read.sh history|replies|info|user|find ..." >&2
    exit 2
    ;;
esac
