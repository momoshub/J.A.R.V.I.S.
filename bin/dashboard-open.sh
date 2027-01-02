#!/usr/bin/env bash
# Open the admin dashboard in the browser, signed in.
#
#   dashboard-open.sh [--print [--host <origin>]]
#
# The dashboard's admin endpoints want a secret (see dashboard-auth.sh). The browser cannot read the
# host's file, so this puts the secret in the URL FRAGMENT: `http://127.0.0.1:<port>/#key=<secret>`. A
# fragment is never sent to the server and never logged by it; the page keeps it in this browser's local
# storage and removes it from the address bar. A sandboxed process can neither read the file nor start
# a browser (LaunchServices is denied), so only the owner's own shell gets here.
# The address bar entry is in the browser's history until the page rewrites it (loopback only, useless elsewhere).
# --print writes the URL instead of opening it (it holds the secret: do not paste it anywhere).
# --host <origin> (with --print only) prints that origin instead of loopback, for another machine on the tailnet:
#   dashboard-open.sh --print --host http://<tailnet-host>:<port>
# Paste the link into a dashboard tab that is already open: the page picks the key up on the hashchange, no reload.
# The origin is http(s)://host[:port] and nothing else (no path, query, fragment or userinfo). It is the origin the
# browser tab already uses: the dashboard binds loopback only, so another host reaches it through a proxy in front
# of it (e.g. `tailscale serve`), whose origin must also be in DASHBOARD_ALLOWED_ORIGINS for edits (POST).
# @feature dashboard opener | opens the admin dashboard in the browser already signed in; --print gives the link instead, --host for another machine | more: docs/agents/dashboard.md | off: needs the owner's own shell, a sandboxed process cannot | find: admin, web ui, login, console, settings page, url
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

print=0
host=""
while [ $# -gt 0 ]; do
  case "$1" in
    --print) print=1 ;;
    --host)
      if [ $# -lt 2 ]; then echo "dashboard-open.sh: --host needs an origin" >&2; exit 2; fi
      host=$2
      shift
      ;;
    --host=*) host=${1#--host=} ;;
    *) echo "usage: dashboard-open.sh [--print [--host <origin>]]" >&2; exit 2 ;;
  esac
  shift
done

origin="http://127.0.0.1:$port"
if [ -n "$host" ]; then
  if [ "$print" != 1 ]; then echo "dashboard-open.sh: --host only works with --print (it opens the local browser otherwise)" >&2; exit 2; fi
  host=${host%/}
  # http(s)://host[:port], a DNS name, IPv4 or bracketed IPv6: no path, query, fragment or userinfo
  re='^https?://([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(:([0-9]{1,5}))?$'
  if ! [[ "$host" =~ $re ]] || { [ -n "${BASH_REMATCH[4]}" ] && [ "$((10#${BASH_REMATCH[4]}))" -gt 65535 ]; }; then
    echo "dashboard-open.sh: --host must be http(s)://host[:port] only (no path, userinfo, query or fragment)" >&2
    exit 2
  fi
  origin=$host
fi

cfg=$(dashboard_curl_config) || exit 1
secret=${cfg#header = \"Authorization: Bearer }
secret=${secret%\"*}
url="$origin/#key=$secret"
if [ "$print" = 1 ]; then printf '%s\n' "$url"; exit 0; fi
# The URL goes to osascript on stdin, never as an argument: a process argv is readable by any other process of
# this user (a sandboxed turn polling `ps`), and this URL holds the secret.
printf 'open location "%s"\n' "$url" | osascript -
