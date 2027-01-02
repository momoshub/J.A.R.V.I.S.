#!/usr/bin/env bash
# Prove, on this Mac, what the container sandbox (TURN_SANDBOX=container) does and does not hold.
#
#   bin/container-selftest.sh
#
# Starts real Apple `container` VMs against a fake home, a fake checkout, another repository and a
# fake dashboard (tests/infrastructure/containerSandbox.test.ts), and prints what each probe saw
# from INSIDE: the home, other repos and `.env` are not there, keychain and ssh are absent, the
# internet is unreachable, the broker answers its hooks (a ticketed `gh` call reaches the bot) and
# refuses the rest. It also prints the one KNOWN LIMIT (a host service bound to all interfaces is
# reachable) and the start time. Needs the image (bin/container-build.sh); TURN_SANDBOX_IMAGE names
# another one than the default. Its network, keeper and VMs are its own (jarvis-turn-selftest-<pid>-...),
# so it may run beside a live bot. "SELFTEST OK image=... claude=..." comes last, once the image's claude
# told its version (SELFTEST_CLI_VERSION, when set, is the one it must be) and reached the model API.
# Elsewhere the tests skip themselves with a "SKIPPED container sandbox tests" line: that is not a pass.
set -uo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd -P)" || exit 1
[ "$(uname)" = Darwin ] || echo "not macOS: the container tests will be SKIPPED (this is not a pass)"
export CONTAINER_SELFTEST=1
# --no-env-file: the checkout has the bot's .env, and no test here may see it
exec bun test --no-env-file tests/infrastructure/containerSandbox.test.ts tests/domain/turnSandbox.test.ts tests/infrastructure/containerBroker.test.ts tests/infrastructure/containerRuntime.test.ts
