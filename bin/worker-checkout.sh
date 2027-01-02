#!/usr/bin/env bash
# Cut, or remove, a read-only checkout of a PR head for a reviewer or verifier worker.
#
#   worker-checkout.sh add <pr> [sha] [--repo <path>]   fetch the PR head, check it out detached, install, print the folder
#   worker-checkout.sh remove <pr> [--repo <path>]      remove that checkout
#
# --repo <path> names another repository's local clone (a momoshub npm/jest one such as momoshub-be)
# instead of the repository this script lives in. The checkout is then `<cwd>/checkouts/<repo name>-pr-<pr>`
# and deps are installed with `npm ci` when it has a package-lock.json (else `bun install`), so the verifier
# can run `npx jest` / `npm run test` there. Same refusals, same detached read-only checkout.
#
# Why a script: a reviewer or verifier starts in its own worker home, not in the repository, and its
# tool rules (src/domain/workerRoles.ts) give it no way to reach the repository from there: `git -C`
# is denied, `cd <repo> && git ...` and any `cd` outside the home need an approval nobody gives, and
# so `git fetch` / `git worktree add` on the main repository are refused. This script does the git
# work itself (its own calls are not subject to the role rules, like merge-when-green.sh) and puts the
# checkout INSIDE the worker home, the one place the worker may `cd` to and run `bun install`,
# `bun test` and `bun bin/...` in. It never commits, pushes or merges and touches no branch: the
# checkout is detached at the PR head.
#
#   folder   <cwd>/checkouts/pr-<pr>   (run from inside a checkout, <cwd> is the folder above its `checkouts`).
#            Refused (exit 2) when that is inside the main repository or any of its worktrees: the main
#            checkout is what the bot runs from, and nothing is created or deleted there.
#   sha      the full 40-hex head the worker judges; refused when the PR head moved on
#
# Prints `CHECKOUT=<folder>` and `HEAD=<sha>`. Exit: 0 done, 1 failed, 2 usage.
# @feature PR checkout for a worker | makes and removes a read-only checkout of a PR head for a reviewer or verifier, in this repository or another clone | more: docs/agents/orca-workers.md | off: full-access turns and workers only | find: worktree, branch, clone, review locally, pull request
set -euo pipefail

usage() {
  echo "usage: worker-checkout.sh add <pr> [sha] [--repo <path>] | remove <pr> [--repo <path>]" >&2
  exit 2
}

other_repo=""
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) [ $# -ge 2 ] || usage; other_repo=$2; shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
set -- ${args[@]+"${args[@]}"}
[ $# -ge 2 ] || usage
action=$1
pr=$2
case "$pr" in '' | *[!0-9]*) echo "worker-checkout: <pr> must be a number, got '$pr'" >&2; exit 2 ;; esac

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# The main repository, even when this script was started from one of its worktrees.
if [ -n "$other_repo" ]; then
  [ -d "$other_repo" ] || { echo "worker-checkout: --repo $other_repo is not a folder" >&2; exit 2; }
  common=$(git -C "$other_repo" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || { echo "worker-checkout: --repo $other_repo is not a git repository" >&2; exit 2; }
  repo=$(dirname "$common")
  name=$(basename "$repo")-
else
  common=$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)
  repo=$(dirname "$common")
  name=""
fi
# The worker usually `cd`s into a checkout and runs `remove` from there: the root is still the home's.
base=$(pwd -P)
case "$base" in */checkouts/*pr-*) base=${base%%/checkouts/*} ;; esac
root=$base/checkouts
# Never inside the main repository or one of its worktrees (the repo itself is the first line of the list).
while IFS= read -r wt; do
  wt=${wt#worktree }
  case "$root/" in "$wt"/*) echo "worker-checkout: $root is inside $wt: run it from your own worker home" >&2; exit 2 ;; esac
done < <(git -C "$repo" worktree list --porcelain | grep '^worktree ')
dir=$root/${name}pr-$pr

case "$action" in
  add)
    want=${3:-}
    if [ -n "$want" ]; then
      case "$want" in *[!0-9a-f]* | '') echo "worker-checkout: sha must be lowercase hex" >&2; exit 2 ;; esac
      [ ${#want} -eq 40 ] || { echo "worker-checkout: sha must be the full 40-hex head" >&2; exit 2; }
    fi
    git -C "$repo" fetch --quiet origin "pull/$pr/head"
    head=$(git -C "$repo" rev-parse FETCH_HEAD)
    if [ -n "$want" ] && [ "$want" != "$head" ]; then
      echo "worker-checkout: PR $pr head is $head, not $want (it moved): re-read the PR" >&2
      exit 1
    fi
    mkdir -p "$root"
    if [ -e "$dir" ]; then
      git -C "$repo" worktree remove --force "$dir" 2>/dev/null || rm -rf "$dir"
    fi
    # A wiped home leaves a registered but missing worktree, which `worktree add` refuses (exit 128).
    git -C "$repo" worktree prune
    git -C "$repo" worktree add --quiet --detach "$dir" "$head"
    if [ -n "$other_repo" ] && [ -f "$dir/package-lock.json" ]; then
      (cd "$dir" && npm ci >&2)
    else
      (cd "$dir" && bun install --frozen-lockfile >&2) || (cd "$dir" && bun install >&2)
    fi
    if [ -z "$other_repo" ] && [ -d "$dir/web" ]; then (cd "$dir/web" && bun install --frozen-lockfile >&2) || (cd "$dir/web" && bun install >&2); fi # the dashboard tests boot the real router
    echo "CHECKOUT=$dir"
    echo "HEAD=$head"
    ;;
  remove)
    if [ ! -e "$dir" ]; then
      echo "worker-checkout: nothing at $dir" >&2
      git -C "$repo" worktree prune
      exit 1
    fi
    git -C "$repo" worktree remove --force "$dir" 2>/dev/null || rm -rf "$dir"
    git -C "$repo" worktree prune
    echo "removed $dir"
    ;;
  *) usage ;;
esac
