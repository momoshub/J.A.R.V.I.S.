# Owner setup: the one-time steps

Steps only the owner can take, by hand, on the host or in GitHub. How each mechanism works is in its guide under [`docs/agents/`](agents/README.md); every env key with its default is in [`docs/reference/env.md`](reference/env.md). Releases and the way back: [`docs/releases.md`](releases.md).

## Slack app

[`slack-app-manifest.yaml`](../slack-app-manifest.yaml) carries Socket Mode, the events (`app_mention`, `message.im`, `reaction_added`, and the channel, group and mpim message events for followed threads) and the scopes the code uses. The dashboard's Console also needs the `*:read` conversation scopes; without them it shows `missing_scope` and the rest works. An app created before `assistant:write` and the assistant view were in the manifest must add both and reinstall, or `assistant.threads.setTitle` answers `missing_scope`. Live streaming uses `chat.startStream` and falls back to a single post without it.

## Database location and backups

Keep the live SQLite files out of the git checkout: point `DATABASE_PATH` (and, with `SLACK_TRANSPORT=inbox`, `INBOX_DATABASE_PATH`) at a folder such as `~/.jarvis/data/`. To move an instance, also set `DATABASE_MIGRATE_FROM=data/<old>.db`: a missing, empty or table-less destination is filled once on boot from a consistent snapshot of the old file (`VACUUM INTO`, WAL included). A relative source resolves against the checkout; a configured but missing source refuses to start; a destination that has tables is never touched; the old file is only read.

Backups: `bun bin/db-backup.ts [--keep N] [--commit]` writes a snapshot to `DATABASE_BACKUP_DIR` (default `~/.jarvis/backups`, newest 14 kept). Make that folder a private git repository of its own and use `--commit` to keep a history; run it from cron or launchd, e.g. every 6 hours.

## Logs and observability

Asked what went wrong, the bot looks in Grafana first and Datadog second (`//bot logsource` shows and changes the order, see [`investigation-cloudwatch.md`](agents/investigation-cloudwatch.md)).

- **Grafana**: `gcx` on PATH and a logged-in stack (`gcx login`). `gcx` reads `~/.config/gcx/config.yaml` by default, which is not always where `gcx login` leaves the stack: point `GCX_CONFIG` at the file that has it (the launchd plist does), or every query fails with "context references no stack". A sandboxed role reads datasource proxies through `bin/grafana-get.sh` (GET only, read paths only), never `gcx api`.
- **Datadog**: a user-scope Datadog MCP server on the host (`claude mcp add --scope user --transport http datadog <the Datadog MCP url>`), authenticated once with OAuth in a browser. Until a server is authenticated it stays in `UNAUTHENTICATED_MCP_SERVERS` (`src/infrastructure/llm/mcpConfig.ts`) and no bot turn loads it. Only the read tools reach a turn.
- **CloudWatch** is never queried by hand: the `cloudwatch` command runs it behind a cost estimate.

## Dashboard sign-in

The bot makes the admin secret (`DASHBOARD_SECRET_PATH`, mode 0600) on first boot. Open the UI with `bin/dashboard-open.sh`. From another machine on your tailnet: `bin/dashboard-open.sh --print --host http://<host>:<port>` on the bot's host (behind a proxy such as `tailscale serve`, whose origin must also be in `DASHBOARD_ALLOWED_ORIGINS` for edits), then paste the link into the dashboard tab. The printed link holds the secret: paste it nowhere else. To rotate: delete the file and restart with the supervisor (`launchctl kickstart -k`), not `bin/jarvis-restart.sh`, then run the helper again. Details: [`dashboard.md`](agents/dashboard.md).

## Seatbelt (off by default)

What it closes and its limits: [`sandbox-seatbelt.md`](agents/sandbox-seatbelt.md) and [SECURITY.md](../SECURITY.md). To switch it on:

1. `claude setup-token`, then `umask 077; pbpaste > ~/.config/jarvis/sandbox-claude-token` (Claude Code's own login is in the keychain, which the sandbox denies).
2. In Orca: Settings, Agents, `claude`, command override: `<checkout>/bin/sandboxed-claude.sh`. This wraps every Orca worker, including one a worker starts itself. If workers cut worktrees in other repos, prefix the command with `JARVIS_SANDBOX_WRITE_REPOS=<checkout>[:<checkout>]`.
3. Run `bin/sandboxed-claude.sh -p hi` once with the token file in place (an authenticated turn through the OAuth token has not been run end to end; the first run also seeds the caller's own Claude config folder).
4. In `.env`: `SEATBELT=on`. Restart the bot.
5. Run `bin/sandbox-selftest.sh` to see every escape refused.

Expect a cold package cache per worker, no ssh remotes (push over https with a `push` ticket), and owner turns without the claude.ai connectors or desktop control. Switch off: `SEATBELT=off` and clear the Orca override.

## Container sandbox (off by default)

Non-owner turns in their own VM: [`sandbox-container.md`](agents/sandbox-container.md), limits in [SECURITY.md](../SECURITY.md). To switch it on:

1. `brew install container`, then `container system start` (macOS 26).
2. `bin/container-build.sh` builds the first image, `jarvis-turn:1` (about a minute, internet only while building). After that the bot builds, tests and switches to a new image by itself when the host's `claude` changes version, and sends you a DM if that fails. Those builds work with a VPN on and start from `jarvis-turn:1`, so keep it; its apt tools stay as old as it is until you rebuild it. The first build needs internet inside a VM, which a full-tunnel VPN can cut off. Set `TURN_SANDBOX_IMAGE` only to hold one image: the bot then never moves it.
3. The turn's Claude login must work as `CLAUDE_CODE_OAUTH_TOKEN`: the keychain login cannot go into a VM.
4. **Precondition**: no other host service may listen on all interfaces (a VM can reach those). Check `lsof -nP -iTCP -sTCP:LISTEN | grep '\*:'`; bind what it lists to loopback, add a `pf` rule on the bridge, or do not switch this on. Non-owner sessions started on the host cannot `--resume` inside the container.
5. In `.env`: `TURN_SANDBOX=container`. Restart the bot; the log names the broker, or says the container service is down (non-owner turns then fail, never run on the host).
6. Run `bin/container-selftest.sh`. `//bot playground` lets the owner try a contained turn in one thread.

## Merge gate (off by default)

The bot merges with the GitHub App's credential once the gate holds ([`github-app-and-worker-tickets.md`](agents/github-app-and-worker-tickets.md)). Before `MERGE_GATE=on`:

1. **Let the app merge**: give the GitHub App *Contents: Read and write* and accept the new permission on the installation. Until then the merge call returns 403.
2. **Drop the approval nobody can give**: the app opens the PR and cannot approve its own, so set the required approving reviews on `main` to 0, keeping the required checks and `enforce_admins` (an admin, once, through the branch protection API).
3. **Make the bot the only merger**: a full `PUT` of the branch protection with `restrictions` naming only the app, next to the current `required_status_checks` (`checks`, `gitleaks`) and `enforce_admins: true`.
4. **Take the human merger out of the writer's reach**: log the admin account out of `gh` on the host and keep only non-admin logins for the reviewer, verifier and push accounts. Keep the admin token off the host.
5. **Turn it on**: set `MERGE_GATE_ATTESTERS` to the reviewer's and verifier's logins, `MERGE_GATE=on` in `.env` and `MERGE_GATE_REQUIRED=1` where writers run; restart when idle. A docs-only PR's `bin/merge-when-green.sh <n>` should print `merged by the bot`.

## Verdict identity: role tickets

Turn `MERGE_GATE_ROLE_TICKETS=on` first: merging does not change, and every stamped comment leaves an audit row you can watch. Turn `MERGE_GATE_APP_VERDICTS=on` only once the coordinator really mints and binds role tickets for its reviewers and verifiers and a PR or two has merged with both stamped verdicts on the head. From then on no human login counts for a verdict, the owner's included; the way around a stuck PR is `MERGE_GATE=off`, not a comment. Leave it off on an instance that runs no Orca workers. How it works: [`github-app-and-worker-tickets.md`](agents/github-app-and-worker-tickets.md).
