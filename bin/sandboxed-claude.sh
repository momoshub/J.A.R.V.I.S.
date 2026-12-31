#!/usr/bin/env bash
# `claude`, sandboxed: the command Orca is told to launch for the claude agent.
#
#   sandboxed-claude.sh [claude args...]
#
# Claude Code keeps its login in the keychain, which the sandbox takes away, so
# the login comes in as CLAUDE_CODE_OAUTH_TOKEN instead, read HERE (outside the
# sandbox) from the first of:
#   1. CLAUDE_CODE_OAUTH_TOKEN already in the environment (the bot's own token);
#   2. the file $JARVIS_SANDBOX_CLAUDE_TOKEN_FILE, default ~/.config/jarvis/sandbox-claude-token
#      (mode 0600; `claude setup-token` makes the token, see docs/owner-setup.md "Seatbelt").
# With neither it stops, saying so: a worker with no login would only fail later and
# look like a bug. The real claude is $JARVIS_CLAUDE_BIN, else the first `claude` on
# PATH that is not this script.
#
# Claude's config folder (CLAUDE_CONFIG_DIR) is NOT the owner's ~/.claude: that one holds the shell snapshots and
# session-env every unsandboxed session sources before its next Bash call, so a sandboxed session that could write
# there would plant code the owner runs. Sandboxed Claude gets its own folder, one per caller (a role's worker home, or
# "turn" for the bot's turns: sessions resume from it), `<worker home>/sandbox-claude/<caller>`, or
# $JARVIS_SANDBOX_CLAUDE_CONFIG_DIR, which must be a normalized folder INSIDE <worker home>/sandbox-claude (anything else is refused, exit 78:
# the profile closes only that folder to other callers). Every path here goes through `canon` (sandbox-lib.sh) first. It is seeded here, outside the sandbox, with COPIES of the owner's instructions and a
# settings file cut down to permissions/model (no hooks, no statusLine, no apiKeyHelper, no env: those run code), and
# links to the owner's skills, commands and agents (read-only to the sandbox).
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=sandbox-lib.sh
. "$HERE/sandbox-lib.sh"
SELF=$(cd "$HERE" && pwd -P)/$(basename "$0")

real=${JARVIS_CLAUDE_BIN:-}
if [ -z "$real" ]; then
  IFS=: read -r -a dirs <<<"$PATH"
  for d in ${dirs[@]+"${dirs[@]}"}; do
    c="$d/claude"
    if [ -x "$c" ] && [ ! -d "$c" ] && [ "$(cd "$(dirname "$c")" && pwd -P)/claude" != "$SELF" ]; then real=$c; break; fi
  done
fi
[ -n "$real" ] && [ -x "$real" ] || { echo "sandboxed-claude: no claude to run (set JARVIS_CLAUDE_BIN)" >&2; exit 127; }

if [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  tf=${JARVIS_SANDBOX_CLAUDE_TOKEN_FILE:-$HOME/.config/jarvis/sandbox-claude-token}
  if [ -r "$tf" ]; then
    CLAUDE_CODE_OAUTH_TOKEN=$(head -n 1 "$tf" | tr -d '[:space:]')
    export CLAUDE_CODE_OAUTH_TOKEN
  fi
fi
if [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && [ "${JARVIS_SANDBOXED:-}" != 1 ]; then
  echo "sandboxed-claude: no Claude login for the sandbox: the keychain is off limits inside it." >&2
  echo "  run \`claude setup-token\`, then: umask 077; pbpaste > ~/.config/jarvis/sandbox-claude-token" >&2
  exit 78
fi
home=${JARVIS_SANDBOX_HOME:-$HOME}
repo=${JARVIS_REPO:-$(cd "$HERE/.." && pwd -P)}
cfg=${JARVIS_SANDBOX_CLAUDE_CONFIG_DIR:-}
wh=$(sed -n 's/^WORKER_HOME_DIR=//p' "$repo/.env" 2>/dev/null | tail -1 | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//' -e "s|^~/|$home/|")
wh=${wh:-$home/.jarvis/worker-home}
case "$wh" in /*) ;; *) wh="$repo/$wh" ;; esac # the same resolution as bin/sandboxed.sh's abs_path: relative to the checkout
# ... and the same normalization (no `//`, `.`, `..` or trailing `/`): a profile rule on anything else matches nothing, and `[ -L "link/" ]` follows the link.
wh=$(canon "$wh") || { echo "sandboxed-claude: the worker home must be an absolute path without a newline: $wh" >&2; exit 78; }
[ ! -L "$wh" ] || { echo "sandboxed-claude: the worker home is a symlink; refusing: $wh" >&2; exit 78; }
if [ -z "$cfg" ]; then
  # one folder per caller, and a caller reaches only its own (bin/sandboxed.sh): the bot's turns ("turn", it sets SEATBELT_NO_SESSION),
  # a role's worker home, any other Orca worker by the name of its folder (a writer's worktree).
  here=$(basename "$(pwd -P)" | sed 's/[^A-Za-z0-9._-]/_/g')
  if [ "${SEATBELT_NO_SESSION:-}" = 1 ]; then caller=turn
  else
    # the hash of the full path keeps two worktrees of one name (in different repos) apart, and `worker-` keeps one from being a role home's name
    # only the role home ITSELF is a role's caller; a folder below it is a worker like any other (it must not land on the bot's "turn")
    case "$(pwd -P)" in "$wh"-*/*) caller=worker-$here-$(pwd -P | shasum | cut -c1-8) ;; "$wh"-*) caller=$here ;; *) caller=worker-$here-$(pwd -P | shasum | cut -c1-8) ;; esac
  fi
  cfg="$wh/sandbox-claude/$caller"
fi
case "$cfg" in /*) ;; *) echo "sandboxed-claude: the config dir must be absolute: $cfg" >&2; exit 78 ;; esac
# Seeding runs OUTSIDE the sandbox in a folder the sandbox can write: a symlink it planted (the folder itself, its parent, or a file
# in it) must never carry a seed write into the owner's files.
# $cfg must be inside <worker home>/sandbox-claude: the same volume as the stage (a cross-volume mv is an unlink and a copy that opens the target),
# and the folder the profile denies to every other caller.
case "$cfg" in "$wh/sandbox-claude/"?*) ;; *) echo "sandboxed-claude: the config dir must be inside $wh/sandbox-claude: $cfg" >&2; exit 78 ;; esac
# below the root: no `//`, `.`, `..` or trailing `/` (the worker home itself was normalized above, so a relative or odd one is not refused here)
case "/${cfg#"$wh/sandbox-claude/"}/" in *//* | */./* | */../*) echo "sandboxed-claude: the config dir may not contain empty, . or .. segments: $cfg" >&2; exit 78 ;; esac
[ ! -L "$wh" ] && [ ! -L "$wh/sandbox-claude" ] || { echo "sandboxed-claude: $wh/sandbox-claude is behind a symlink; refusing to seed" >&2; exit 78; }
[ ! -L "$cfg" ] && [ ! -L "$(dirname "$cfg")" ] || { echo "sandboxed-claude: $cfg is behind a symlink; refusing to seed it" >&2; exit 78; }
# Walk the path below the root one component at a time: a component that is a symlink (planted by the same caller inside its own folder) is
# refused BEFORE anything is created through it, which `mkdir -p` would do.
mkdir -p "$wh/sandbox-claude" || { echo "sandboxed-claude: cannot create $wh/sandbox-claude" >&2; exit 78; }
[ ! -L "$wh/sandbox-claude" ] || { echo "sandboxed-claude: $wh/sandbox-claude is a symlink; refusing to seed" >&2; exit 78; }
walk=$wh/sandbox-claude
rel=${cfg#"$wh/sandbox-claude/"}
IFS=/ read -r -a parts <<<"$rel"
for c in ${parts[@]+"${parts[@]}"}; do
  walk=$walk/$c
  [ ! -L "$walk" ] || { echo "sandboxed-claude: $walk is a symlink; refusing to seed $cfg" >&2; exit 78; }
  [ -e "$walk" ] || mkdir "$walk" || { echo "sandboxed-claude: cannot create $walk" >&2; exit 78; }
done
[ "$(cd -P "$cfg" && pwd -P)" = "$(cd -P "$wh/sandbox-claude" && pwd -P)/$rel" ] || { echo "sandboxed-claude: $cfg does not resolve inside $wh/sandbox-claude" >&2; exit 78; }
[ ! -L "$cfg" ] || { echo "sandboxed-claude: $cfg is a symlink; refusing to seed it" >&2; exit 78; }
rm -rf "$cfg/CLAUDE.md" "$cfg/settings.json" "$cfg/skills" "$cfg/commands" "$cfg/agents"
[ -L "$cfg/.claude.json" ] && rm -f "$cfg/.claude.json"
src=$home/.claude
# Staged in a fresh folder and renamed in with `mv -fh`: a rename replaces a symlink, a write would follow it, and plain `mv -f` onto a symlink to a
# directory (planted by a concurrent session of the same caller) would move the file INTO that directory (the owner's ~/.claude). The stage is under <worker home>/sandbox-claude,
# which the profile denies (read and write) to every sandbox but a caller's own config dir, so nothing sandboxed can plant a link in it
# ($TMPDIR would be writable to it). The profile also keeps the sandbox from renaming or replacing $cfg itself, so it cannot become a symlink
# to the owner's folder between the check and these writes.
root=$wh/sandbox-claude
[ ! -L "$root" ] && [ ! -L "$wh" ] || { echo "sandboxed-claude: $root is behind a symlink; refusing to seed" >&2; exit 78; }
mkdir -p "$root" && stage=$(mktemp -d "$root/.stage.XXXXXX") || { echo "sandboxed-claude: cannot make a staging folder in $root" >&2; exit 78; }
trap 'rm -rf "$stage"' EXIT
[ -f "$src/CLAUDE.md" ] && cp "$src/CLAUDE.md" "$stage/CLAUDE.md" 2>/dev/null && /bin/mv -fh "$stage/CLAUDE.md" "$cfg/CLAUDE.md"
for d in skills commands agents; do
  [ -d "$src/$d" ] && ln -sfn "$src/$d" "$cfg/$d" 2>/dev/null
done
if [ -f "$src/settings.json" ] && command -v bun >/dev/null 2>&1; then
  bun -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const o={};for(const k of ["permissions","model","effortLevel","attribution","includeCoAuthoredBy","alwaysThinkingEnabled","outputStyle"])if(k in s)o[k]=s[k];require("fs").writeFileSync(process.argv[2],JSON.stringify(o,null,2))}catch{}' "$src/settings.json" "$stage/settings.json" 2>/dev/null && /bin/mv -fh "$stage/settings.json" "$cfg/settings.json"
fi
[ -e "$cfg/.claude.json" ] || { printf '%s\n' '{"hasCompletedOnboarding":true,"numStartups":1}' > "$stage/.claude.json" && /bin/mv -fh "$stage/.claude.json" "$cfg/.claude.json"; }
rm -rf "$stage"
trap - EXIT
export CLAUDE_CONFIG_DIR=$cfg
exec "$HERE/sandboxed.sh" -- "$real" "$@"
