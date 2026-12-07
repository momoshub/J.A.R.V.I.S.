#!/bin/sh
# Runs INSIDE the build container (bin/container-build.sh copies it there and execs it): installs
# the toolchain of a sandboxed turn. Toolchain only: no credential, no host path, no repo.
set -eu
CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION:?}
BUN_VERSION=${BUN_VERSION:?}

# git for the checkout, ripgrep/jq/curl/python3 for the tools a turn and the bot's slack helpers reach for, procps for ps.
# No gh, no ssh client, no docker, no cloud CLI: GitHub goes through the shims to the bot.
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ripgrep jq curl ca-certificates procps less python3
rm -rf /var/lib/apt/lists/*

npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "bun@${BUN_VERSION}"
npm cache clean --force

# The base image's `node` user (uid 1000) is the turn's user: the VM is the boundary, a turn gains
# nothing by being root in it. Its home is empty; per-session Claude state is mounted over
# /home/node/.claude at run time.
mkdir -p /home/node/.claude
chown -R node:node /home/node

claude --version
bun --version
git --version
