#!/usr/bin/env bash
# Build the turn image for TURN_SANDBOX=container with Apple's `container` CLI and pin its tag.
#
#   bin/container-build.sh            build jarvis-turn:<IMAGE_VERSION>
#   bin/container-build.sh --print    print the tag only (no build)
#
# The tag is the pin: bump IMAGE_VERSION when bin/container/setup.sh or a pinned version changes,
# and set TURN_SANDBOX_IMAGE to the same tag in .env. Needs macOS 26 with apple/container installed
# and its service running (`container system start`).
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

case "${1:-}" in
  --print) [ "$#" -eq 1 ] && { echo "$TAG"; exit 0; } ;;
  "") [ "$#" -eq 0 ] ;;
  *) false ;;
esac || { echo "usage: bin/container-build.sh [--print]" >&2; exit 2; }
command -v container >/dev/null 2>&1 || { echo "container-build: apple/container is not installed (brew install container)" >&2; exit 127; }
container system status >/dev/null 2>&1 || { echo "container-build: the container service is not running (container system start)" >&2; exit 1; }

NAME="jarvis-turn-build-$$"
cleanup() { container stop "$NAME" >/dev/null 2>&1; container rm "$NAME" >/dev/null 2>&1; }
trap cleanup EXIT

container run -d --name "$NAME" --cpus 4 --memory 4g "$BASE_IMAGE" sleep 3600 >/dev/null || { echo "container-build: could not start $BASE_IMAGE" >&2; exit 1; }
container copy bin/container/setup.sh "$NAME:/tmp/setup.sh" || exit 1
container exec -u 0 -e "CLAUDE_CODE_VERSION=$CLAUDE_CODE_VERSION" -e "BUN_VERSION=$BUN_VERSION" "$NAME" sh /tmp/setup.sh || { echo "container-build: setup failed" >&2; exit 1; }
container exec -u 0 "$NAME" rm -f /tmp/setup.sh
container stop "$NAME" >/dev/null 2>&1
container commit "$NAME" "$TAG" || exit $?
echo "built $TAG (claude-code $CLAUDE_CODE_VERSION, bun $BUN_VERSION); set TURN_SANDBOX_IMAGE=$TAG"
