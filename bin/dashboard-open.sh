#!/usr/bin/env bash
# Open the admin dashboard in the browser, signed in.
#
#   dashboard-open.sh [--print]
#
# The dashboard's admin endpoints want a secret (see dashboard-auth.sh). The browser cannot read the
# host's file, so this puts the secret in the URL FRAGMENT: `http://127.0.0.1:<port>/#key=<secret>`. A
# fragment is never sent to the server and never logged by it; the page keeps it in this browser's local
# storage and removes it from the address bar. A sandboxed process can neither read the file nor start
# a browser (LaunchServices is denied), so only the owner's own shell gets here.
# The address bar entry is in the browser's history until the page rewrites it (loopback only, useless elsewhere).
# --print writes the URL instead of opening it (it holds the secret: do not paste it anywhere).
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=dashboard-auth.sh
. "$HERE/dashboard-auth.sh"

REPO=${JARVIS_SOURCE_REPO:-${JARVIS_REPO:-$(cd "$HERE/.." && pwd)}}
port=${DASHBOARD_PORT:-}
if [ -z "$port" ] && [ -r "$REPO/.env" ]; then
  port=$(sed -n 's/^DASHBOARD_PORT=\([0-9][0-9]*\).*/\1/p' "$REPO/.env" | tail -1)
fi
port=${port:-2001}

cfg=$(dashboard_curl_config) || exit 1
secret=${cfg#header = \"Authorization: Bearer }
secret=${secret%\"*}
url="http://127.0.0.1:$port/#key=$secret"
if [ "${1:-}" = "--print" ]; then printf '%s\n' "$url"; exit 0; fi
# The URL goes to osascript on stdin, never as an argument: a process argv is readable by any other process of
# this user (a sandboxed turn polling `ps`), and this URL holds the secret.
printf 'open location "%s"\n' "$url" | osascript -
