#!/usr/bin/env bash
# Host-side half of the dashboard's admin secret (sourced, or run: `dashboard-auth.sh path|curl-config`).
#
# Every admin endpoint of the dashboard wants `Authorization: Bearer <secret>`, the secret being the
# 0600 file the bot makes on its first boot (DASHBOARD_SECRET_PATH, default ~/.config/jarvis/dashboard-secret;
# the seatbelt profile denies it to a sandboxed process). Only host-side helpers (the restart helper,
# dashboard-open.sh) may read it. A ticketed helper (github-app.sh, slack-*.sh, jarvis-run.sh) never does.
#
#   dashboard_secret_path   the file: $DASHBOARD_SECRET_PATH, else the checkout's .env, else the default
#   dashboard_curl_config   a curl config line with the header, for `curl -K -` (so the secret is not in argv)
#                           and exit 1 with the reason on stderr when the file is missing or empty
#
# Run with `path` it prints the file's path, with `curl-config` the config line.
dashboard_secret_path() {
  local p=${DASHBOARD_SECRET_PATH:-} repo
  repo=${JARVIS_SOURCE_REPO:-${JARVIS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}}
  if [ -z "$p" ] && [ -r "$repo/.env" ]; then
    p=$(sed -n 's/^DASHBOARD_SECRET_PATH=//p' "$repo/.env" | tail -1 | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//')
  fi
  p=${p:-$HOME/.config/jarvis/dashboard-secret}
  case "$p" in "~/"*) p="$HOME/${p#\~/}" ;; esac
  printf '%s' "$p"
}

dashboard_curl_config() {
  local f secret
  f=$(dashboard_secret_path)
  secret=$(tr -d '[:space:]' <"$f" 2>/dev/null)
  if [ -z "$secret" ]; then
    echo "dashboard secret: $f is missing or empty (the bot makes it on its first boot; a sandboxed process cannot read it)" >&2
    return 1
  fi
  printf 'header = "Authorization: Bearer %s"\n' "$secret"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    path) dashboard_secret_path; echo ;;
    curl-config) dashboard_curl_config ;;
    *) echo "usage: dashboard-auth.sh path|curl-config" >&2; exit 2 ;;
  esac
fi
