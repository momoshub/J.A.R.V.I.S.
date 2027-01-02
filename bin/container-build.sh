#!/usr/bin/env bash
# Build the turn image for TURN_SANDBOX=container with Apple's `container` CLI and pin its tag.
#
#   bin/container-build.sh                                build jarvis-turn:<IMAGE_VERSION>
#   bin/container-build.sh --cli-version V --tag jarvis-turn:T
#                                                         build T with claude-code V; refuses a tag that exists
#   bin/container-build.sh --print                        print the default tag only (no build)
#
# The bot runs the second form itself when the host's claude CLI moved (src/application/turnImage.ts):
# the tag is then jarvis-turn:<IMAGE_VERSION>-<V>. Setting TURN_SANDBOX_IMAGE in .env pins one image
# and turns that off. Bump IMAGE_VERSION here and TURN_IMAGE_VERSION in src/domain/turnImage.ts when
# bin/container/setup.sh changes. Needs macOS 26 with apple/container installed and its service
# running (`container system start`).
#
# How it builds: a base container runs bin/container/setup.sh on the default (internet) network,
# then `container commit` saves it. It does NOT use `container build`: that starts a BuildKit VM
# which insists on Rosetta (a host without it cannot start the builder, measured on 1.7.1).
# This is the only moment the turn toolchain touches the internet; a running turn never does.
set -uo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd -P)" || exit 1

IMAGE_VERSION=1
BASE_IMAGE=${BASE_IMAGE:-docker.io/library/node:22-bookworm-slim}
CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION:-2.1.285}
BUN_VERSION=${BUN_VERSION:-1.4.3}
TAG="jarvis-turn:$IMAGE_VERSION"

usage() { echo "usage: bin/container-build.sh [--print | --cli-version <x.y.z> --tag jarvis-turn:<tag>]" >&2; exit 2; }
NEW_TAG=0
case "$#:${1:-}:${3:-}" in
  0::) ;;
  1:--print:) echo "$TAG"; exit 0 ;;
  4:--cli-version:--tag)
    [[ "$2" =~ ^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$ ]] || usage
    [[ "$4" =~ ^jarvis-turn:[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}$ ]] || usage
    CLAUDE_CODE_VERSION=$2 TAG=$4 NEW_TAG=1 ;;
  *) usage ;;
esac
command -v container >/dev/null 2>&1 || { echo "container-build: apple/container is not installed (brew install container)" >&2; exit 127; }
container system status >/dev/null 2>&1 || { echo "container-build: the container service is not running (container system start)" >&2; exit 1; }

if [ "$NEW_TAG" = 1 ] && container image inspect "$TAG" >/dev/null 2>&1; then
  echo "container-build: $TAG exists already, not building over it" >&2
  exit 1
fi

NAME="jarvis-turn-build-$$"
cleanup() { container stop "$NAME" >/dev/null 2>&1; container rm "$NAME" >/dev/null 2>&1; }
trap cleanup EXIT

container run -d --name "$NAME" --cpus 4 --memory 4g "$BASE_IMAGE" sleep 3600 >/dev/null || { echo "container-build: could not start $BASE_IMAGE" >&2; exit 1; }
# A VM can be cut off while the host is online (a full-tunnel VPN does that on some Macs). Exit 75 says so: nothing was tried.
container exec "$NAME" node -e 'setTimeout(() => process.exit(1), 10000); fetch("https://registry.npmjs.org/-/ping").then(() => process.exit(0), () => process.exit(1))' ||
  { echo "container-build: the build VM cannot reach registry.npmjs.org" >&2; exit 75; }
container copy bin/container/setup.sh "$NAME:/tmp/setup.sh" || exit 1
container exec -u 0 -e "CLAUDE_CODE_VERSION=$CLAUDE_CODE_VERSION" -e "BUN_VERSION=$BUN_VERSION" "$NAME" sh /tmp/setup.sh || { echo "container-build: setup failed" >&2; exit 1; }
container exec -u 0 "$NAME" rm -f /tmp/setup.sh
container stop "$NAME" >/dev/null 2>&1
container commit "$NAME" "$TAG" || exit $?
echo "built $TAG (claude-code $CLAUDE_CODE_VERSION, bun $BUN_VERSION)"
