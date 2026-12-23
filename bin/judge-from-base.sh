#!/usr/bin/env bash
# Run a gate script as it is on the base branch, against the PR worktree you are standing in.
#
#   judge-from-base.sh <risk-class|probe-harness|verify-brief|flow-audit-brief|reviewer-metrics> [args...]
#
# Why: the scripts that judge a PR (risk class, probe, verifier brief, flow audit, the replay cases
# the probe reads) live in the same tree the PR edits, so a PR that changes one would grade itself
# with its own change, and the wrapper is one of them: run it as the base's copy,
# `bash <(git show origin/main:bin/judge-from-base.sh) <name> <args>`. This unpacks bin/, src/ and docs/probe-cases/ of origin/main, fetched first, into a temp folder and runs the script from there, keeping the current folder
# as the working directory (a case file the PR adds, git diff <base>...HEAD, is copied in only when `--case <its id>` names it, so without --case the run keeps the base's default set; a case the base has, by file or by id, stays the base's): the diff, the candidate file and the git state stay the PR's, the rules
# and the cases come from the base. The probe's --cases and --ledger are pinned (the base's cases, the repository's shared ledger), so they are refused here (in the --flag=value form too), as are --extend-rounds, which is the owner's to grant, and a --base-ref other than origin/main, and no other ref is accepted: a run that picks its own judge or its own ledger is a rerun until it wins.
# JUDGE_BASE_REF, with JUDGE_ALLOW_TEST_REF=1, is the seam the tests use.
# The script runs with the base's own imports only (no node_modules needed). Exit: the script's, 2 usage, 1 the base could not be read.
set -uo pipefail

NAME=${1:-}
case "$NAME" in
  risk-class | probe-harness | verify-brief | flow-audit-brief | reviewer-metrics) ;;
  *) echo "usage: judge-from-base.sh <risk-class|probe-harness|verify-brief|flow-audit-brief|reviewer-metrics> [args...]" >&2; exit 2 ;;
esac
shift

REF=origin/main
if [ -n "${JUDGE_BASE_REF:-}" ]; then
  [ "${JUDGE_ALLOW_TEST_REF:-}" = 1 ] || { echo "JUDGE_BASE_REF is not accepted: the judge is always origin/main" >&2; exit 2; }
  REF=$JUDGE_BASE_REF
else
  git fetch -q origin main || { echo "cannot fetch origin/main: a stale base would judge with old rules" >&2; exit 1; }
fi
SHA=$(git rev-parse --verify --end-of-options "$REF^{commit}" 2>/dev/null) || { echo "cannot resolve $REF" >&2; exit 1; }

TMP=$(mktemp -d "${TMPDIR:-/tmp}/judge-base.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT
git archive "$SHA" bin src docs/probe-cases | tar -x -C "$TMP" || { echo "cannot unpack $REF" >&2; exit 1; }
[ -f "$TMP/bin/$NAME.ts" ] || { echo "$NAME.ts does not exist on $REF" >&2; exit 1; }

EXTRA=()
if [ "$NAME" = probe-harness ]; then
  PREV=
  for a in "$@"; do
    case "$a" in
      --cases | --cases=* | --ledger | --ledger=*) echo "${a%%=*} is pinned here (the base's docs/probe-cases, the repository's shared ledger)" >&2; exit 2 ;;
      --extend-rounds | --extend-rounds=*) echo "--extend-rounds is the owner's to grant, so it is not accepted here: the owner runs the harness by hand" >&2; exit 2 ;;
      --base-ref=*) [ "${a#--base-ref=}" = origin/main ] || { echo "--base-ref is pinned to origin/main here" >&2; exit 2; } ;;
    esac
    [ "$PREV" = --base-ref ] && [ "$a" != origin/main ] && { echo "--base-ref is pinned to origin/main here" >&2; exit 2; }
    PREV=$a
  done
  # a case the PR ADDS is copied in only when --case names its id, so the run's case set stays the base's unless the PR's one new case is asked for by id; a file the base has, or one whose id a base case has, stays the base's
  WANT=()
  PREV=
  for a in "$@"; do
    case "$a" in --case=*) WANT+=("${a#--case=}") ;; esac
    [ "$PREV" = --case ] && WANT+=("$a")
    PREV=$a
  done
  case_id() { grep -o '"id"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null | head -1 | sed 's/.*:[[:space:]]*"//; s/"$//'; }
  if [ ${#WANT[@]} -gt 0 ]; then
    BASE_IDS=$(for f in "$TMP"/docs/probe-cases/*.json; do case_id "$f"; done)
    while IFS= read -r f; do
      [ -n "$f" ] && [ -f "$f" ] && [ ! -e "$TMP/$f" ] || continue
      ID=$(case_id "$f")
      [ -n "$ID" ] && printf '%s\n' "${WANT[@]}" | grep -qxF -- "$ID" || continue
      if printf '%s\n' "$BASE_IDS" | grep -qxF -- "$ID"; then echo "ignoring added case $f: id $ID is a base case" >&2; continue; fi
      cp "$f" "$TMP/$f"
    done < <(git diff --diff-filter=A --name-only "$SHA...HEAD" -- docs/probe-cases/ | grep -E '^docs/probe-cases/[^/]+\.json$')
  fi
  EXTRA=(--cases "$TMP/docs/probe-cases")
fi

echo "judge: $NAME from $REF ($SHA)" >&2
bun "$TMP/bin/$NAME.ts" "$@" ${EXTRA[@]+"${EXTRA[@]}"}
