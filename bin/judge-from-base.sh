#!/usr/bin/env bash
# Run a gate script as it is on the base branch, against the PR worktree you are standing in.
#
#   judge-from-base.sh <risk-class|probe-harness|verify-brief|flow-audit-brief|reviewer-metrics> [args...]
#
# Why: the scripts that judge a PR (risk class, probe, verifier brief, flow audit, the replay cases
# the probe reads) live in the same tree the PR edits, so a PR that changes one would grade itself
# with its own change. This unpacks bin/, src/ and docs/probe-cases/ of origin/main (JUDGE_BASE_REF
# overrides the ref) into a temp folder and runs the script from there, keeping the current folder
# as the working directory: the diff, the candidate file and the git state stay the PR's, the rules
# and the cases come from the base. The probe's --cases is pinned to the base copy, so it is refused here.
# The script runs with the base's own imports only (no node_modules needed). Exit: the script's, 2 usage, 1 the base could not be read.
set -uo pipefail

NAME=${1:-}
case "$NAME" in
  risk-class | probe-harness | verify-brief | flow-audit-brief | reviewer-metrics) ;;
  *) echo "usage: judge-from-base.sh <risk-class|probe-harness|verify-brief|flow-audit-brief|reviewer-metrics> [args...]" >&2; exit 2 ;;
esac
shift

REF=${JUDGE_BASE_REF:-origin/main}
if [ -z "${JUDGE_BASE_REF:-}" ]; then
  git fetch -q origin main || { echo "cannot fetch origin/main: a stale base would judge with old rules" >&2; exit 1; }
fi
SHA=$(git rev-parse --verify --end-of-options "$REF^{commit}" 2>/dev/null) || { echo "cannot resolve $REF" >&2; exit 1; }

TMP=$(mktemp -d "${TMPDIR:-/tmp}/judge-base.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT
git archive "$SHA" bin src docs/probe-cases | tar -x -C "$TMP" || { echo "cannot unpack $REF" >&2; exit 1; }
[ -f "$TMP/bin/$NAME.ts" ] || { echo "$NAME.ts does not exist on $REF" >&2; exit 1; }

EXTRA=()
if [ "$NAME" = probe-harness ]; then
  for a in "$@"; do
    [ "$a" = "--cases" ] && { echo "--cases is pinned to the base's docs/probe-cases here" >&2; exit 2; }
  done
  EXTRA=(--cases "$TMP/docs/probe-cases")
fi

echo "judge: $NAME from $REF ($SHA)" >&2
bun "$TMP/bin/$NAME.ts" "$@" ${EXTRA[@]+"${EXTRA[@]}"}
