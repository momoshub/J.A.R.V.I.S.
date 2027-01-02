#!/usr/bin/env bash
# Start the Orca app with no turn environment.
#
#   orca-clean-launch.sh
#
# Every Orca worker inherits the Orca app's own environment (bug #108). An app started from a turn's
# shell (`open -a Orca` at the end of an upgrade, say) keeps that turn's tickets in its env for as
# long as it runs, and hands them to every worker it starts. A role home's settings blank them for
# the worker's shells, but the worker's own process and Orca's terminal host still hold them.
#
# So a turn never runs `open` on Orca itself (src/domain/toolPolicy.ts denies the usual forms to
# every role); it runs this instead. `open` gets only HOME, USER, LOGNAME, a system PATH and the
# locale, so the app starts the way the Dock or Spotlight would start it. Quit the running app
# first: `open` on an app that is already running only brings it to the front, and keeps its env.
#
#   ORCA_APP           the app bundle (default /Applications/Orca.app)
#   ORCA_LAUNCH_OPEN   the open binary (default /usr/bin/open; tests point it at a fake)
#
# Exit: whatever `open` exits with.
# @feature clean Orca start | starts the Orca app without handing it the turn's tickets; quit the running app first | more: docs/agents/orca-workers.md | off: full-access turns only | find: open orca, restart orca, upgrade, worker app
set -euo pipefail

app="${ORCA_APP:-/Applications/Orca.app}"
open_bin="${ORCA_LAUNCH_OPEN:-/usr/bin/open}"

exec env -i \
  HOME="$HOME" USER="${USER:-}" LOGNAME="${LOGNAME:-}" \
  PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG="${LANG:-en_US.UTF-8}" \
  "$open_bin" -a "$app"
