#!/usr/bin/env bash
# Run a command under the seatbelt profile (bin/sandbox/jarvis.sb).
#
#   sandboxed.sh [--print-profile] [--] <command> [args...]
#
# This is what turns "prompt rules are the only thing in the way" into an OS
# boundary: the command, and everything it starts, cannot read the keychain, gh's
# login, the GitHub App key, the bot's .env and databases or the Orca runtime
# token, cannot reach the ssh agent, and cannot start anything outside the sandbox through the paths the
# profile names (see its header and the limits in docs/agents/sandbox-seatbelt.md: it is a denylist outside the checkout)
# (launchd, LaunchServices, Apple Events, cron/at, shell startup files). What it
# still needs from those credentials it asks the bot for, over loopback, with its
# ticket: bin/sandbox-shims/{gh,orca,git-credential-jarvis} are first on its PATH.
#
# Where it is used (all behind SEATBELT=on; with it off nothing changes):
#   - the bot starts every turn through it (src/infrastructure/llm/claudeCli.ts);
#   - Orca starts every worker through bin/sandboxed-claude.sh, set once as the
#     agent's command override in Orca's settings (see docs/owner-setup.md, "Seatbelt").
#
# It fails CLOSED: not macOS, no sandbox-exec, or a profile that will not render is
# an error, never a command run unsandboxed. A process already inside the sandbox
# just runs the command (the OS refuses a nested sandbox, and a child can never
# loosen its parent's), so a worker that calls this again gains nothing.
#
# Environment (all optional): JARVIS_SANDBOX_HOME (the home to protect, default $HOME),
# JARVIS_REPO (the bot's checkout, default the one this script is in),
# SEATBELT_SESSION_HOURS (life of the proxy session token, default 12), SEATBELT_SECRET_PATH (the signing secret; else the
# checkout's .env, else the default), ORCA_TERMINAL_HANDLE (an Orca worker's own terminal, signed into its session),
# SEATBELT_NO_SESSION=1 (mint no session: what the bot sets for a turn),
# DASHBOARD_PORT (where the bot's proxy listens; default read from the checkout's .env, else 2002),
# JARVIS_SANDBOX_WRITE_REPOS (colon-separated absolute checkouts of OTHER repos a worker may cut worktrees in: the profile then lets it
# write `<checkout>/.claude/worktrees` and git's object store there, nothing else; set by the owner, never read from inside the sandbox).
# What a caller may write besides its scratch: its own linked worktree (found from the cwd), `<checkout>/.claude/worktrees`, and a
# private cache folder per launch (BUN_INSTALL_CACHE_DIR, npm_config_cache, PLAYWRIGHT_BROWSERS_PATH, COREPACK_HOME, XDG_CACHE_HOME, PIP_CACHE_DIR).
set -uo pipefail

PRINT=0
[ "${1:-}" = "--print-profile" ] && { PRINT=1; shift; }
[ "${1:-}" = "--" ] && shift

# Already inside? Ask the OS, never an environment variable: a parent that set JARVIS_SANDBOXED=1 and is not
# sandboxed would otherwise get its command run bare. The OS refuses a nested sandbox-exec; that refusal IS the test.
if [ "${JARVIS_SANDBOXED:-}" = 1 ] && [ "$PRINT" = 0 ] && command -v sandbox-exec >/dev/null 2>&1 \
  && ! sandbox-exec -p '(version 1)(allow default)' /usr/bin/true >/dev/null 2>&1; then
  [ "$#" -gt 0 ] || { echo "usage: sandboxed.sh [--] <command> [args...]" >&2; exit 2; }
  exec "$@"
fi

HERE=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=sandbox-lib.sh
. "$HERE/sandbox-lib.sh"
REPO=${JARVIS_REPO:-$(cd "$HERE/.." && pwd -P)}
REPO=$(canon "$REPO") || { echo "sandboxed.sh: the checkout must be an absolute path without a newline: $REPO" >&2; exit 78; }
HOME_DIR=${JARVIS_SANDBOX_HOME:-$HOME}
PROFILE_TEMPLATE=${JARVIS_SANDBOX_PROFILE:-$HERE/sandbox/jarvis.sb}

die() { echo "sandboxed.sh: $*" >&2; exit "${2:-1}"; }

if [ "$PRINT" = 0 ]; then
  [ "$#" -gt 0 ] || { echo "usage: sandboxed.sh [--] <command> [args...]" >&2; exit 2; }
  [ "$(uname)" = Darwin ] || die "the sandbox needs macOS (sandbox-exec); refusing to run the command unsandboxed" 78
  command -v sandbox-exec >/dev/null 2>&1 || die "sandbox-exec not found; refusing to run the command unsandboxed" 78
fi
[ -r "$PROFILE_TEMPLATE" ] || die "cannot read the profile $PROFILE_TEMPLATE" 78

# A path goes into the profile inside a quoted string and a regex: refuse what would break out of either.
safe_path() {
  case "$1" in
    /*) ;;
    *) die "$2 must be an absolute path: $1" 78 ;;
  esac
  case "$1" in
    *\"* | *\\* | *$'\n'*) die "$2 has a quote, backslash or newline in it: $1" 78 ;;
  esac
  # A rule built on a path the kernel never shows (`//`, `.`, `..`, a trailing `/`) matches nothing: fail closed. `canon` (sandbox-lib.sh) makes them.
  case "$1/" in
    *//?* | */./* | */../*) die "$2 is not a normalized path: $1" 78 ;;
  esac
  case "$1" in
    ?*/) die "$2 is not a normalized path (trailing slash): $1" 78 ;;
  esac
}
HOME_DIR=$(cd "$HOME_DIR" 2>/dev/null && pwd -P) || die "no such home: $HOME_DIR" 78
safe_path "$HOME_DIR" "the home"
safe_path "$REPO" "the checkout"
re_escape() { printf '%s' "$1" | sed -e 's/[][\.*^$+?(){}|]/\\&/g'; }

SSH_SOCK=${SSH_AUTH_SOCK:-/nonexistent/no-ssh-agent}
SSH_SOCK=$(canon "$SSH_SOCK") || die "SSH_AUTH_SOCK must be an absolute path: $SSH_SOCK" 78
safe_path "$SSH_SOCK" "SSH_AUTH_SOCK"

profile=$(sed \
  -e "s|@SSH_AUTH_SOCK@|$SSH_SOCK|g" \
  -e "s|@HOME_RE@|$(re_escape "$HOME_DIR")|g" \
  -e "s|@REPO_RE@|$(re_escape "$REPO")|g" \
  -e "s|@HOME@|$HOME_DIR|g" \
  -e "s|@REPO@|$REPO|g" \
  "$PROFILE_TEMPLATE") || die "could not render the profile" 78
# --- the paths this deployment really uses: databases and the worker home -----------------------------
# .env may put the databases anywhere (here: ~/.jarvis/data); deny exactly the files the bot opens, with their -wal/-shm.
env_value() { # <NAME>: the last NAME=value of the checkout's .env, quotes stripped
  [ -r "$REPO/.env" ] || return 0
  sed -n "s/^$1=//p" "$REPO/.env" | tail -1 | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//'
}
abs_path() { # <value> <default>: ~ and relative paths the way src/config/env.ts reads them
  local v=${1:-$2}
  case "$v" in
    "~/"*) v="$HOME_DIR/${v#\~/}" ;;
    /*) ;;
    *) v="$REPO/$v" ;;
  esac
  canon "$v" || die "not a usable absolute path (newline?): $v" 78
}
db_rules=";; --- the databases this deployment names in .env ---"
# (the dashboard's admin secret is one of them: wherever DASHBOARD_SECRET_PATH puts it, the sandbox may not read or move it)
# (TOKEN_DATABASE_PATH and TOKEN_KEY_PATH belong to the removed `2fa` token database: nothing opens them any more, but a host may keep
#  those files, possibly at a custom path, until its owner deletes them, so their denies stay until no host has them)
for pair in DATABASE_PATH:data/bot.db TOKEN_DATABASE_PATH:data/tokens.db TOKEN_KEY_PATH:data/tokens.key INBOX_DATABASE_PATH:data/inbox.db DASHBOARD_SECRET_PATH:$HOME_DIR/.config/jarvis/dashboard-secret; do
  dbp=$(abs_path "$(env_value "${pair%%:*}")" "${pair#*:}") || exit 78
  safe_path "$dbp" "${pair%%:*}"
  db_rules="$db_rules"$'\n'"(deny file-read* file-write* (regex #\"^$(re_escape "$dbp")\"))"
done
worker_home=$(abs_path "$(env_value WORKER_HOME_DIR)" "$HOME_DIR/.jarvis/worker-home") || exit 78
safe_path "$worker_home" "WORKER_HOME_DIR"
# A worker home that is itself a symlink would put every rule below on a path the kernel never shows.
[ ! -L "$worker_home" ] || die "WORKER_HOME_DIR must not be a symlink: $worker_home" 78
# The worker home and its per-role homes (`<home>-writer`, `-reviewer`...: worker-mcp-trim --role) are a worker's own working folders.
wh_re="$(re_escape "$worker_home")(-[^/]*)?"
profile="$profile"$'\n'";; the worker home (a worker's own working folder, and its per-role siblings) is writable again"$'\n'"(allow file-read* file-write* (subpath \"$worker_home\") (regex #\"^$wh_re(/|\$)\"))"$'\n'";; ... except what configures the next session started there (the MCP exclusion, hooks, instructions)"$'\n'"(deny file-write* (regex #\"^$wh_re/\\.claude(/|\$)\") (regex #\"^$wh_re/(\\.mcp\\.json|CLAUDE\\.md|AGENTS\\.md)\$\"))"
# The bot writes `<worker home>-models.json` (src/domain/workerModels.ts) unsandboxed and it picks every worker's model; the sibling rule above
# would open it. Any case: the disk ignores it, a rule does not.
profile="$profile"$'\n'"(deny file-write* (regex #\"^$(re_escape "$worker_home")-[Mm][Oo][Dd][Ee][Ll][Ss]\\.[Jj][Ss][Oo][Nn]\"))"
profile="$profile"$'\n'"$db_rules"
# A home itself cannot be renamed away and back (that would walk around the .claude deny above).
profile="$profile"$'\n'"(deny file-write-unlink (regex #\"^$wh_re\$\"))"
# Claude's config folders (bin/sandboxed-claude.sh sets CLAUDE_CONFIG_DIR): one per caller, and a caller reaches only its own. Another caller's
# folder holds its transcripts and its .claude.json (MCP servers: code), and the bot's turns resume from theirs.
cfg_root="$worker_home/sandbox-claude"
profile="$profile"$'\n'"(deny file-read* file-write* (subpath \"$cfg_root\"))"
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  safe_path "$CLAUDE_CONFIG_DIR" "CLAUDE_CONFIG_DIR"
  case "$CLAUDE_CONFIG_DIR" in "$HOME_DIR/.claude" | "$HOME_DIR/.claude/"*) die "CLAUDE_CONFIG_DIR may not be the owner's ~/.claude" 78 ;; esac
  # ... and the folder itself can be neither renamed nor replaced (a symlink put in its place would carry the unsandboxed seeding of the
  # next launch into the owner's ~/.claude).
  profile="$profile"$'\n'"(allow file-read* file-write* (subpath \"$CLAUDE_CONFIG_DIR\"))"$'\n'"(deny file-write-unlink (literal \"$CLAUDE_CONFIG_DIR\"))"
fi

# --- writes under ~/Workspaces: the caller's own worktree and nothing else ----------------------------------------------------------
# Not git: a planted .git/config would run (core.fsmonitor) in whatever unsandboxed git touches it. The cwd's folder is walked up to a
# `.git` FILE (a linked worktree; a `.git` directory is somebody's main checkout and is not opened), whose `gitdir:` line names
# `<common>/worktrees/<name>`.
git_store_rules() { # <common git dir> [<worktree name>]: what commit and push need (and `git worktree add`, without a name), minus what git reads as code
  local g=$1 wtn=${2:-} wt="(subpath \"$1/worktrees\")"
  safe_path "$g" "a git dir"
  # With a name: only that worktree's own metadata, never a sibling's (a repointed commondir/config runs in the next unsandboxed git there).
  [ -n "$wtn" ] && wt="(subpath \"$g/worktrees/$wtn\")"
  # packed-refs is denied: once `main` is packed, rewriting it would move main past the literal deny on refs/heads/main.
  printf '%s\n' "(allow file-write* (subpath \"$g/objects\") (subpath \"$g/refs\") (subpath \"$g/logs\") $wt (regex #\"^$(re_escape "$g")/[^/]*\\.lock\$\") (literal \"$g/FETCH_HEAD\") (literal \"$g/ORIG_HEAD\"))" \
    "(deny file-write* (literal \"$g/refs/heads/main\") (literal \"$g/refs/heads/master\") (literal \"$g/packed-refs\"))"
}
write_rules=";; --- the caller's own worktree, the bot's .claude/worktrees (above) and the repos the owner named ---"
add_repo() { # <checkout root>: its .claude/worktrees and git store
  local r
  r=$(cd "$1" 2>/dev/null && pwd -P) || return 0
  safe_path "$r" "a workspace repo"
  [ -d "$r/.git" ] || return 0
  write_rules="$write_rules"$'\n'"(allow file-write* (subpath \"$r/.claude/worktrees\"))"$'\n'"$(git_store_rules "$r/.git")"
}
IFS=: read -r -a wrepos <<<"${JARVIS_SANDBOX_WRITE_REPOS:-}"
for r in ${wrepos[@]+"${wrepos[@]}"}; do [ -n "$r" ] && add_repo "$r"; done
gd=""
top=$(pwd -P)
while [ "$top" != "/" ] && [ ! -e "$top/.git" ]; do top=$(dirname "$top"); done
if [ -f "$top/.git" ] && [ "$top" = "$REPO" ]; then top=""; fi
if [ "$top" != "$REPO" ] && [ -f "$top/.git" ]; then
  gd=$(sed -n 's/^gitdir: //p' "$top/.git" | head -1)
  case "$gd" in /*) ;; *) gd="$top/$gd" ;; esac
  gd=$(cd "$gd" 2>/dev/null && pwd -P) || gd=""
  case "$gd" in
    */.git/worktrees/*)
      safe_path "$top" "the worktree"
      write_rules="$write_rules"$'\n'"(allow file-write* (subpath \"$top\"))"$'\n'"$(git_store_rules "${gd%/worktrees/*}" "$(basename "$gd")")"
      ;;
  esac
fi
# A caller may write its OWN worktree, never a sibling's: another worktree's `.git` file or `.git/worktrees/<name>` metadata (a repointed
# gitdir/commondir loads a planted config: core.fsmonitor, filters, pager run in the next unsandboxed git there) and its working tree
# (`.claude/settings.local.json`, `.envrc`: run in the next session opened there). The siblings that exist now are denied; one cut after this
# launch (by another caller) is not (limit 12).
deny_siblings() { # <checkout root> <common git dir>
  local r=$1 g=$2 d p
  for d in "$r"/.claude/worktrees/*/; do
    [ -d "$d" ] || continue
    p=$(cd "$d" && pwd -P) || continue
    [ "$p" = "${top:-}" ] && continue
    safe_path "$p" "a worktree"
    write_rules="$write_rules"$'\n'"(deny file-write* (subpath \"$p\"))"
  done
  for d in "$g"/worktrees/*/; do
    [ -d "$d" ] || continue
    p=$(cd "$d" && pwd -P) || continue
    [ "$p" = "${gd:-}" ] && continue
    safe_path "$p" "a worktree's git dir"
    write_rules="$write_rules"$'\n'"(deny file-write* (subpath \"$p\"))"
  done
}
deny_siblings "$REPO" "$REPO/.git"
for r in ${wrepos[@]+"${wrepos[@]}"}; do
  [ -n "$r" ] && [ -d "$r/.git" ] && deny_siblings "$(cd "$r" && pwd -P)" "$(cd "$r" && pwd -P)/.git"
done
if [ -n "${gd:-}" ] && [ "${gd%/worktrees/*}" != "$REPO/.git" ]; then deny_siblings "${gd%/.git/worktrees/*}" "${gd%/worktrees/*}"; fi
profile="$profile"$'\n'"$write_rules"
# Renaming a parent moves everything below it out from under its deny: no ancestor of the checkout or the home
# (up to /) may be renamed or deleted.
anc_rules=";; --- no renaming the folders above the checkout and the home ---"
for base in "$REPO" "$HOME_DIR"; do
  d=$base
  while [ "$d" != "/" ] && [ -n "$d" ]; do
    anc_rules="$anc_rules"$'\n'"(deny file-write-unlink (literal \"$d\"))"
    d=$(dirname "$d")
  done
done
profile="$profile"$'\n'"$anc_rules"
case "$profile" in *@[A-Z_]*@*) die "the profile still has an unreplaced @NAME@" 78 ;; esac
if [ "$PRINT" = 1 ]; then printf '%s\n' "$profile"; exit 0; fi

# --- where the bot's proxy listens -------------------------------------------
port=${DASHBOARD_PORT:-}
if [ -z "$port" ] && [ -r "$REPO/.env" ]; then
  port=$(sed -n 's/^DASHBOARD_PORT=\([0-9][0-9]*\).*/\1/p' "$REPO/.env" | tail -1)
fi
port=${port:-2002}

# --- a proxy session: read-only gh and Orca messaging, no ticket needed --------
# Signed with a secret only the unsandboxed side can read (this script, the bot).
# The bot starts a turn with SEATBELT_NO_SESSION=1: a turn stands on its ticket and its role, never on a session.
session=""
secret_path=${SEATBELT_SECRET_PATH:-}
if [ -z "$secret_path" ] && [ -r "$REPO/.env" ]; then
  # the bot reads SEATBELT_SECRET_PATH from .env; an Orca-launched wrapper has no such variable, so read the same line
  secret_path=$(sed -n 's/^SEATBELT_SECRET_PATH=//p' "$REPO/.env" | tail -1 | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//' -e "s|^~/|$HOME_DIR/|")
fi
secret_path=${secret_path:-$HOME_DIR/.config/jarvis/sandbox-secret}
if [ "${SEATBELT_NO_SESSION:-}" != 1 ]; then
  BUN=$(command -v bun || true)
  [ -n "$BUN" ] || BUN="$HOME_DIR/.bun/bin/bun"
  if [ -x "$BUN" ]; then
    session=$("$BUN" "$HERE/sandbox-session.ts" mint "$secret_path" "${SEATBELT_SESSION_HOURS:-12}" "${ORCA_TERMINAL_HANDLE:-}" 2>/dev/null) || session=""
  fi
  [ -n "$session" ] || die "could not mint the proxy session (is bun installed, and is $HOME_DIR/.config/jarvis writable?)" 78
fi

# --- this launch's temp folders ------------------------------------------------------
# The real path: on macOS /tmp is a symlink, and `find` does not follow one given as its start path (it would match nothing).
tmp_dir=$(cd -P -- "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P) || die "no temp dir" 78
# Old ones from earlier launches are removed first (a bun and npm cache per launch adds up): this user's own, by these two names only.
find "$tmp_dir" -maxdepth 1 -type d \( -name 'jarvis-cache.*' -o -name 'jarvis-gh.*' \) -user "$(id -u)" -mtime +3 -exec rm -rf {} + 2>/dev/null

# --- an empty gh config, so a stray `gh` finds no login ----------------------------
gh_dir=$(mktemp -d "$tmp_dir/jarvis-gh.XXXXXX") || die "no temp dir" 78

# --- package caches: a folder of this launch, never the owner's (a planted package would be installed by the owner later) -----------
# Playwright's already-installed browsers stay usable: read-only links to them, so nothing is downloaded and nothing of the owner's is written.
cache_dir=$(mktemp -d "$tmp_dir/jarvis-cache.XXXXXX") || die "no temp dir" 78
mkdir -p "$cache_dir/bun" "$cache_dir/npm" "$cache_dir/xdg" "$cache_dir/corepack" "$cache_dir/pip" "$cache_dir/playwright"
for b in "$HOME_DIR"/Library/Caches/ms-playwright/*; do [ -e "$b" ] && ln -s "$b" "$cache_dir/playwright/$(basename "$b")"; done

export JARVIS_SANDBOXED=1
export BUN_INSTALL_CACHE_DIR="$cache_dir/bun" npm_config_cache="$cache_dir/npm" XDG_CACHE_HOME="$cache_dir/xdg" COREPACK_HOME="$cache_dir/corepack" PIP_CACHE_DIR="$cache_dir/pip" PLAYWRIGHT_BROWSERS_PATH="$cache_dir/playwright"
export JARVIS_PROXY_URL="http://127.0.0.1:$port"
export JARVIS_PROXY_SESSION="$session"
unset SEATBELT_NO_SESSION
export GH_CONFIG_DIR="$gh_dir"
export PATH="$HERE/sandbox-shims:$PATH"
# Credentials in the environment are credentials: none of the host's own may ride in.
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN SSH_AUTH_SOCK GIT_ASKPASS SSH_ASKPASS GIT_SSH GIT_SSH_COMMAND
# git asks the bot for a credential (scoped to the ticket's repo) and nothing else.
export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=
export GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1="$HERE/sandbox-shims/git-credential-jarvis"
export GIT_TERMINAL_PROMPT=0

exec sandbox-exec -p "$profile" "$@"
