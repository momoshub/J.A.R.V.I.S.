# J.A.R.V.I.S.

<p>
  <a href="https://github.com/momoshub/J.A.R.V.I.S./actions/workflows/ci.yml"><img alt="ci" src="https://img.shields.io/github/actions/workflow/status/momoshub/J.A.R.V.I.S./ci.yml?branch=main&label=ci&logo=githubactions&logoColor=white&style=for-the-badge"></a>
  <a href="https://github.com/momoshub/J.A.R.V.I.S./actions/workflows/e2e.yml"><img alt="e2e" src="https://img.shields.io/github/actions/workflow/status/momoshub/J.A.R.V.I.S./e2e.yml?branch=main&label=e2e%20(real%20slack)&logo=slack&logoColor=white&style=for-the-badge"></a>
  <a href="./LICENSE"><img alt="license" src="https://img.shields.io/github/license/momoshub/J.A.R.V.I.S.?style=for-the-badge&color=blue"></a>
  <a href="https://github.com/momoshub/J.A.R.V.I.S./commits/main"><img alt="last commit" src="https://img.shields.io/github/last-commit/momoshub/J.A.R.V.I.S./main?style=for-the-badge&logo=git&logoColor=white"></a>
  <br>
  <img alt="bun" src="https://img.shields.io/badge/runtime-bun-fbf0df?style=for-the-badge&logo=bun&logoColor=black">
  <img alt="typescript" src="https://img.shields.io/badge/typescript-strict-3178c6?style=for-the-badge&logo=typescript&logoColor=white">
  <img alt="claude code" src="https://img.shields.io/badge/brain-claude%20code-d97757?style=for-the-badge&logo=anthropic&logoColor=white">
  <img alt="slack" src="https://img.shields.io/badge/front%20end-slack-4a154b?style=for-the-badge&logo=slack&logoColor=white">
  <img alt="self-updating" src="https://img.shields.io/badge/ships-its%20own%20PRs-8a2be2?style=for-the-badge&logo=github&logoColor=white">
</p>

Jarvis is a harness of harnesses. Claude Code is already a harness around a model; Jarvis is the harness around Claude Code (or the **Anthropic API**), for now. It keeps the sessions, memory, roles and tool sandbox, schedules work, waits on CI and reviewers, runs background workers, and changes and redeploys its own source. Slack is only where people talk to it: one front end, not what it is. Live streaming replies with a tool-call timeline and an admin dashboard come with it.

The story of how it came to build itself: [J.A.R.V.I.S.](https://thediligentengineer.com/J.A.R.V.I.S.)

The codebase is generic - the bot's identity (name, persona, labels) lives in the database and is edited from the dashboard, so the same code runs any assistant.

## Requirements / platform

- **Bun** (CI pins the version in `.github/workflows/ci.yml`), **git**, the **Claude Code CLI** (`claude`) for the default `claude-cli` brain (or an `ANTHROPIC_API_KEY` with `LLM_PROVIDER=anthropic`), and a Slack workspace where you can install an app. `gh` is needed for the review and self-update features.
- **macOS first.** It is developed and run on a Mac. These parts are Mac-only:
  - **desktop control** (`bin/desktop.ts`, `bin/mac-ui.js`: `osascript` and the Accessibility permission, see [Desktop access](#desktop-access));
  - **Keychain token key mode** (`TOKEN_KEY_SOURCE=keychain`; the default `file` mode works anywhere);
  - **restart via launchd**: `bin/jarvis-restart.sh` returns at once (it detaches and prints the path of its log, `~/.jarvis/restart/restart.log`, where the checks' outcome ends as `== exit N`; `--foreground` keeps it synchronous), then asks the running bot to exit once idle and relies on a supervisor to start it again (signed with the dashboard secret; with no secret file yet, i.e. a bot from before it, the request goes unsigned once, see [Dashboard](#dashboard)). On a Mac the repo ships a LaunchAgent template (`launchd/com.example.jarvis.plist`) that runs the release supervisor `bin/jarvis-release.sh` instead of `bun` directly: each restart is built and checked in its own per-commit folder, health-checked after the start and rolled back by itself, with `jarvis-release.sh rollback` as the way back that needs neither the bot nor CI (see `docs/releases.md`, including the one-time manual install). Elsewhere use anything that restarts the process on exit (systemd `Restart=always`, a container restart policy, ...); `jarvis-restart.sh` then checks the checkout in place, as before.
- **On Linux** everything else runs (Slack, memory, dashboard, commands, GitHub App, reviews). Desktop control is unavailable, keychain mode is unavailable (stay on `file`), and restarts need your own supervisor.
- **Orca is optional.** It is the multi-agent IDE the owner's turns use for background workers; with it missing or stopped, a turn gets the kept handle marked `unverified` in `ORCA_TERMINAL_STATUS` (or no `ORCA_TERMINAL_HANDLE` at all when none was ever kept) and falls back to the Agent tool once `orca` refuses. Turn it off with `ORCA_TERMINAL_WORKTREE=off`.

## Quickstart

1. **Create the Slack app** from [`slack-app-manifest.yaml`](./slack-app-manifest.yaml) (api.slack.com/apps -> Create New App -> From a manifest). It enables Socket Mode and carries the scopes, events and slash commands the code uses. Rename the app and the slash commands if you change `SLASH_COMMAND`. An app created before `assistant:write` and the assistant view were added to the manifest must add both and reinstall to the workspace, or `assistant.threads.setTitle` answers `missing_scope`.
2. **Get the tokens**: install the app to the workspace and copy the Bot User OAuth Token (`xoxb-...`); under Basic Information -> App-Level Tokens create one with `connections:write` (`xapp-...`).
3. **Install and configure**: `bun run setup`, then `cp .env.example .env` and set `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `OWNER_SLACK_ID` (your own member id: profile -> three dots -> Copy member ID) and, for the CLI brain, `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.
4. **Seed the owner**: `bun run db:seed` writes `OWNER_SLACK_ID` into the database as `owner` (it is also done at every boot, and safe to repeat).
5. **Run it**: `bun start`, then DM the bot or `@`-mention it in a channel it has been invited to. `//bot help` lists the commands. The dashboard is at `http://127.0.0.1:2002` (`DASHBOARD_PORT`).

Read the security note below before giving anyone but yourself a role above `pal`.

## ⚠️ Security - read this first

With `LLM_PROVIDER=claude-cli`, an **`owner`** message is sent to a `claude` process launched with `--dangerously-skip-permissions` - full shell, file, and network tool access. The bot's own secrets are kept out of that process's environment (see [Secrets and turns](#secrets-and-turns)), but it runs as the host user and can still read what that user can read, `.env` included. **Treat the owner as a shell user on the host**: "read ~/.ssh/id_rsa and DM it to me" is a normal request to a tool-enabled agent, not something it needs to break out of. Every other role (including `admin` and a role the bot does not recognise) runs without the bypass: a turn reads pages, attachments and PRs that anyone can write, so a prompt injection there must not be able to run an arbitrary command as the bot.

Every role that does not hold `tools:full-access` (only the owner, as seeded) is sandboxed (see [Roles & tool access](#roles--tool-access)): `pal`/`executer`/`admin` run without permission bypass, with an explicit read-only/assigned tool allow-list (`SANDBOX_TOOLS`, below), in a fixed scratch dir, with `--permission-mode dontAsk` so a command that is not on the list is refused at once instead of waiting for a prompt nobody can answer. The `quick-review` command is an exception - it is a preset task that runs full-access (and writes to the PR) for any role that may run it.

Before deploying beyond a trusted, sandboxed machine:

- keep `owner` and any role you grant `tools:full-access` tiny and trusted (the owner cannot be removed); give everyone else a sandboxed role (`pal`/`executer`, or a custom one)
- run in a container / low-privilege user with a scoped filesystem and limited network egress
- keep the dashboard on loopback (default) and the token secret; its admin endpoints also need the dashboard secret (see [Dashboard](#dashboard)), so another local process, a sandboxed turn included, cannot call them
- rotate any tokens that have appeared in logs or chat

## Stack

- **Bun** + **TypeScript**, functional style (no classes)
- **@slack/bolt** in Socket Mode (no public URL needed)
- **brain**: local **Claude Code CLI** (default, full tool access) or the **@anthropic-ai/sdk** API
- **bun:sqlite** for memory and configuration
- **bun test** for TDD

## Setup

```bash
bun run setup          # installs deps and builds the React dashboard
cp .env.example .env   # fill in the values
```

`setup` runs `bun install` and `bun run build:web` (the dashboard is a Vite + React 19 app in `web/`, built to `web/dist` and served by the bot). During dashboard development, `bun run web:dev` runs Vite with the API proxied to `:2001`.

Required / notable env (see `.env.example`):

| var | meaning |
| --- | --- |
| `SLACK_BOT_TOKEN` | Bot User OAuth token (`xoxb-...`) |
| `SLACK_APP_TOKEN` | App-level token with `connections:write` (`xapp-...`) |
| `SLACK_STREAM_UPDATES` | `true` (default) streams replies live; `false` posts once |
| `LLM_PROVIDER` | `claude-cli` (default) or `anthropic` |
| `CLAUDE_CODE_OAUTH_TOKEN` | long-lived CLI auth from `claude setup-token`; without it the bot borrows the machine's interactive login and dies when that expires |
| `CLAUDE_BIN` / `CLAUDE_MODEL` | claude binary + model alias (claude-cli); the dashboard's Model card overrides `CLAUDE_MODEL` live |
| `CLAUDE_MODEL_PAL` | model for `pal` chat (default `haiku`) - see [Model per role](#model-per-role) |
| `CLAUDE_AUTOCOMPACT_TOKENS` | context size at which a turn's session auto-compacts (default `200000`, below the CLI's own ~370k on the 1M-context model to cut cache-read cost of long threads; `0` keeps the CLI default; a higher value means more input tokens per late-thread turn, see `.env.example`) |
| `CLAUDE_SKIP_PERMISSIONS` | the default for a call that carries no role policy (`true` grants full tool access - see the security note). A turn always has one: only the owner gets the bypass, whatever this says (claude-cli) |
| `SANDBOX_TOOLS` | comma list of CLI tool names/patterns (`Read`, `Bash(cat:*)`, `mcp__notion`) that REPLACES the default allow-list of `pal`, of an `executer` or `admin` with no dashboard list and of a role the bot does not recognise. Empty: the built-in read-only default (`PAL_TOOLS` in `src/domain/toolPolicy.ts`: `Read`/`Grep`/`Glob`, web search + fetch, `git` and `gh` read commands, read-only Notion/GitHub MCP; no shell reader is listed on purpose, see below). The bot's own helpers in `bin/` and every denial (writes, `sed -i`, `find -exec`, `rg --pre`, `jq` reading the environment, redirects for the read-only role, secrets, databases, `orca`) are added on top, so a custom list cannot lift one. The owner is never affected |
| `CLAUDE_CWD` | working dir for the CLI; blank = neutral temp dir outside this repo |
| `ORCA_TERMINAL_WORKTREE` | Orca worktree selector the bot opens its own terminal in, handed to every turn as `ORCA_TERMINAL_HANDLE` so it can run `orca orchestration` (default `path:~/Workspaces`; `off` disables). Orca not running = the kept handle marked `unverified` in `ORCA_TERMINAL_STATUS` (no handle if none was ever kept), and turns fall back to the Agent tool once `orca` refuses. A question one of those workers asks (`orca orchestration ask`) is put to the Slack thread that started it as a turn, which answers it with `orca orchestration reply` - see [Orca workers' questions](#orca-workers-questions) |
| `ORCA_REAP_INTERVAL_MS` / `ORCA_REAP_IDLE_MS` / `ORCA_REAP_DRY_RUN` | Idle-worker reaper (default every 30 min, idle for 3 h; interval `0` turns it off, dry run only logs). An Orca worker's interactive agent stays open (hundreds of MB plus MCP children) after its work ends, so the bot closes, through Orca (`worker-release` for a settled worker, `worker-stop` otherwise), sessions whose task is finished/failed, or blocked with no pending gate once the worker itself has ended (or tied to no task, once the worker ended) and whose terminal has been silent that long. Never touched: a worker with a live watch (on its dispatch, Run or task) or an unanswered question, one waiting on an `ask`, one whose terminal was reused, one kept open, one Orca needs a human for, or any session Orca did not start (your own `claude` sessions, the bot's `claude -p` turns). Each close is logged as `[orca-reaper] ...` |
| `STALE_PROMISE_INTERVAL_MS` / `STALE_PROMISE_MIN_AGE_MS` / `STALE_PROMISE_WINDOW_MS` / `STALE_PROMISE_MAX_NUDGES` | Stale-promise sweep (default every 15 min, a promise must be 30 min old, threads active in the last 24 h, at most 3 nudges per sweep; interval `0` turns it off). See "Stale promises" below. Each nudge is logged as `[stale-promise] ...` |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` | required only when `LLM_PROVIDER=anthropic` |
| `BOT_NAME` | bootstrap bot name for a fresh DB (default `Assistant`) |
| `BOT_THINKING_LABEL` | bootstrap status-header labels, `\|`-separated (unset: the built-in list; the dashboard's one-per-line list wins) |
| `COMMAND_PREFIX` | message command trigger (default `//bot`; legacy `!` always works) |
| `SLASH_COMMAND` | Slack slash command to register (default `/bot`) |
| `OWNER_SLACK_ID` | the owner, cannot be removed |
| `OWNER_INTERRUPT` | `on` (default): the owner's own message into a thread whose turn the owner typed ends that turn (same stop as the stop button) so the message is read at once; `off` queues it behind the turn |
| `RESTART_TURN_BUDGET_MS` | while a restart waits, new messages still run, each turn on this budget (default `120000`); past it the thread is told to hold on and the turn is cut, then picked up again on the same session after the restart |
| `CONTEXT_WARN_TOKENS` | prompt tokens per API call past which a thread's reply suggests a fresh thread with a brief or a compaction, since every call re-reads the whole session context (default `250000`, `0` = never) |
| `DRAIN_NOTICE_CHANNEL` | channel for the one restart notice listing waiting threads (unset: silent); also where the inner child logs voice drift unless `inner_child_drift_channel` is set, and where a press on Slack's stop button is reported (the stopped thread is not told) |
| `OFFLINE_ALARM_CHANNEL` | channel told when the host loses its connection, via a Slack scheduled message kept armed; a channel id, not a name (unset: no alarm) |
| `COORDINATOR_NAME` | what the housekeeping coordinator signs its messages with and answers to; the owner's turns are told it is their coordinator and that a blocker for the owner goes through it (default `Coordinator`) |
| `COORDINATOR`, `SELF_FIX` | `off` (any case) switches that part off, unset or anything else leaves it on. `COORDINATOR=off`: no coordinator tick, chat or auto-approval (a bug report goes to the owner's buttons), its commands say it is off. `SELF_FIX=off`: no fix turn starts on a bug-report approval (reports are still filed and DMed with a note, with only a Reject button), the coordinator's prod self-fix route is closed, and the inner child's autofix stays off |
| `STYLE_FIX_RULES`, `STYLE_FIX_WORDS` | the persona's mechanical voice rules fixed in code before a reply is posted (unset: off, text goes out as written). A comma list of `capital` (a paragraph's first word lowercased, only if it is a common English function word or listed in `STYLE_FIX_WORDS`, so a name is never lowercased), `dash` (an em/en dash becomes `-`) and `arrow` (an arrow character becomes `->`, `<-`, `=>`...). Code, links, mentions, urls, quotes and Block Kit JSON are never touched. An unknown rule name refuses to start |
| `COORDINATOR_INTERVAL_MS`, `COORDINATOR_STALE_JOURNEY_MS`, `COORDINATOR_PROD_REPING_MS`, `COORDINATOR_QUIET_START_HOUR`, `COORDINATOR_QUIET_END_HOUR`, `COORDINATOR_TZ_OFFSET_MIN`, `COORDINATOR_LANG` | The housekeeping coordinator that lives only in the owner's DM: tick every 30 min (0 = off), journeys stale after 3 days, an undecided prod blocker asked again every 30 min, quiet hours 22 -> 5 in UTC+7 (prod blockers excepted; the tagged DM of a critical watch that stopped waits them out too), digest and blockers in `vi` (or `en`) with the day's usage footer; the owner can reply under any of its messages, or open a DM with its name, and it answers itself; see "The coordinator sweeps" in CLAUDE.md |
| `SLASH_MIRROR_CHANNEL` | channel for the owner's copy of other people's slash commands, one thread per run; a channel id (unset: the owner's DM) |
| `GITHUB_APP_ID` | GitHub App id (unset: `app.json` beside the private key) - see [Calling it from GitHub](#calling-it-from-github) |
| `GITHUB_APP_PRIVATE_KEY_PATH` | app private key (default `~/.config/jarvis/github-app/private-key.pem`) |
| `GITHUB_APP_WEBHOOK_SECRET_PATH` / `GITHUB_APP_WEBHOOK_SECRET` | webhook secret file (default `~/.config/jarvis/github-app/webhook-secret`), or the value itself |
| `GITHUB_APP_PORT` | loopback port of the webhook listener (default `2003`) |
| `GITHUB_APP_SLUG` | app slug, `@<slug>` calls it (default `jarvis`) |
| `GITHUB_APP_ALLOWED_OWNERS` | repo owners the app acts for, comma list (default empty: the app acts for no owner until set) |
| `GITHUB_APP_LABEL` | label that calls it on an issue/PR (default `jarvis`) |
| `MERGE_GATE` | `on`: the bot merges the PR itself, with the app's credential, once the gate holds (see [Who merges](#who-merges-one-principal-per-job)); `off` (default) keeps `bin/merge-when-green.sh` on the human token |
| `MERGE_GATE_REQUIRED_CHECKS` | checks that must be green on the head sha, comma list (default `checks,gitleaks`) |
| `MERGE_GATE_ATTESTERS` | accounts whose `[review round N]` / `[verify]` words count, comma list; required for runtime code (default empty: nobody's count, so no runtime PR merges; the repo is public and "anyone but the author" would let any GitHub user vouch) |
| `MERGE_GATE_ROLE_TICKETS` | `on`: `worker-ticket <owner/repo> <dispatch> role:reviewer\|verifier` can be minted and used (a comment-only ticket bound to one dispatch, one role per dispatch, never the writer's), and the bot stamps and audits every comment such a ticket posts (see [Verdict identity](#verdict-identity-role-tickets)); `off` (default): no role can be minted or used and nothing changes. Safe to turn on first: with `MERGE_GATE_APP_VERDICTS` off the stamp is an audit trail and merging is unchanged |
| `MERGE_GATE_APP_VERDICTS` | `on`: a review or verify counts only as a role-stamped comment of the app whose stamp matches the bot's own audit row and names the head (a human login, an unstamped app comment, a writer's comment, a stamp on another sha, the wrong role and the writer's own dispatch never count); the attester list is not used for those three. Needs `MERGE_GATE_ROLE_TICKETS=on` (the bot refuses to start otherwise) and only matters with `MERGE_GATE=on`; default `off`. See [Verdict identity](#verdict-identity-role-tickets) for when to turn it on |
| `SELF_PR_AUTHOR` / `SELF_PR_REVIEWER` | gh logins for the bot's own PRs: the author opens the PR and answers reviews, the reviewer posts its reviews (request changes or approve) and merges. Both or neither, and not the same login (otherwise: one account) |
| `ACCEPTED_BOT_IDS` | Slack bot ids, comma list, whose messages are answered as the person they post for. A bot that posts with a person's user token carries both a `bot_id` and that person's `user`; with its id listed the message is handled as that user speaking, authorized through the normal access check (exactly that person's role, never more). A bot message without a `user` is still ignored, and after 3 accepted-bot turns in a row in one thread with no person writing, the bot stops answering bots there until a person does. The turn's context marks such a message `via bot` next to the person. Default empty: every bot message is ignored |
| `REVIEW_ROUNDS_MAX` | review rounds a PR is followed for, the review that was asked for included (default `5`; `0` turns following off). See [Review rounds](#review-rounds) |
| `REVIEW_ROUNDS_IDLE_DAYS` | days without a push after which a reviewed PR is no longer followed (default `7`) |
| `TURN_ENV_PASSTHROUGH` | secret-shaped variable names (`*_TOKEN`, `*_SECRET`, `*_API_KEY`...) an agent turn may still inherit, comma list; default none. A turn's environment is the bot's **minus every credential-shaped variable** (`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `ANTHROPIC_API_KEY`, the webhook secret, ...): a turn reads untrusted text, so anything in its environment is one `curl` from leaving. `CLAUDE_CODE_OAUTH_TOKEN` is always kept (the CLI needs it). Slack goes through a per-turn ticket instead, see "Secrets and turns". Name a variable here only when a tool a turn runs genuinely needs it |
| `DB_MCP_SERVERS` | names of the local database MCP servers on this host (as `claude mcp list` shows them, e.g. `pg-prod,clickhouse-ro`), comma list. **Security setting:** each is denied by name to every role that may not use databases (pal, executer, side questions), and a denial has to name the server, so a server missing here is reachable by EVERY role. Default empty denies nothing - list every database server you configure (at boot the activity log warns about local servers in `~/.claude.json` that are not listed) |
| `EXECUTER_DB_MCP_SERVERS` | the subset of `DB_MCP_SERVERS` the executer role may query; list only servers whose credential is read-only on the server side. Default empty: executers get none |
| `WORKER_MCP_DENY` | user-scope MCP servers (names as `claude mcp list` shows them) kept out of the Orca workers the bot starts, comma list. Default empty: every worker loads every server, as before. See "Keeping MCP servers out of workers" |
| `WHISPER_BIN`, `WHISPER_MODEL_PATH`, `FFMPEG_BIN`, `WHISPER_TIMEOUT_MS` | voice messages are transcribed locally (ffmpeg, then whisper.cpp's `whisper-cli`, language auto-detected). Defaults: `/opt/homebrew/bin/whisper-cli`, `~/.local/share/whisper-models/ggml-large-v3-turbo-q5_0.bin`, `/opt/homebrew/bin/ffmpeg`, 120000 ms per step. A missing binary or model never drops the clip: the turn starts with a note that it could not be transcribed |
| `WORKER_ROLE_MCP_DENY` | servers kept out of one role's Orca workers on top of `WORKER_MCP_DENY`, `role=names` pairs split by `;` (`reviewer=pg-prod,ch-ro;investigator=pg-prod`; roles `writer`, `reviewer`, `verifier`, `investigator`, `ui-tester`). Default empty. See "Tools by worker role" |
| `WORKER_HOME_DIR` | the shared worker home; each role's workers start in `<it>-<role>` (`--worktree path:<it>-<role>`), made next to it; the MCP exclusion and the role's tool rules are written there and never into a folder you work in. Default `~/.jarvis/worker-home`, created at boot and registered with Orca (as a plain folder) the first time a worker is about to start. See "Keeping MCP servers out of workers" |
| `DASHBOARD_PORT` | dashboard port (loopback-only; the admin endpoints need the secret below) |
| `DASHBOARD_SECRET_PATH` | the dashboard's admin secret file (default `~/.config/jarvis/dashboard-secret`). The bot makes it, mode 0600, on first boot (until then `bin/jarvis-restart.sh` sends its restart request unsigned, which only a pre-auth bot accepts); if it cannot read or make it, every admin endpoint refuses (boot log: `REFUSING every admin endpoint`) while turns and `/health` keep working. Open the UI with `bin/dashboard-open.sh` |
| `DASHBOARD_ALLOWED_ORIGINS` | extra browser origins allowed to POST (proxy/tunnel access) |
| `DATABASE_PATH` | the live sqlite file (default `data/bot.db`). Put it **outside the git checkout**, `~/` works, e.g. `~/.jarvis/data/bot.db` - see [Where the database lives](#where-the-database-lives) |
| `DATABASE_MIGRATE_FROM` | one-time move: when `DATABASE_PATH` does not exist and this file does, the first boot fills it with a consistent snapshot of this one (the old file is only read). Unset: nothing |
| `TOKEN_DATABASE_PATH` / `TOKEN_DATABASE_MIGRATE_FROM` | the same pair for the token database (default `data/tokens.db`) |
| `TOKEN_KEY_PATH` | the token database key file (default `data/tokens.key`) |
| `TOKEN_KEY_SOURCE` | `file` (default: the key is `TOKEN_KEY_PATH`, unchanged) or `keychain` (macOS only: one Keychain item, see [The token database key](#the-token-database-key)) |
| `TOKEN_KEY_KEYCHAIN_SERVICE` | the Keychain item's service name (default `jarvis-token-key`); the account is the login user |
| `DATABASE_BACKUP_DIR` | where `bin/db-backup.ts` writes snapshots (default `~/.jarvis/backups`) |

Env values for identity only **bootstrap a fresh database**. Once set, the DB values (edited from the dashboard) take precedence, so the code stays generic.

### Where the database lives

Keep the live SQLite files out of the git checkout. Point `DATABASE_PATH`, `TOKEN_DATABASE_PATH` and (with `SLACK_TRANSPORT=inbox`) `INBOX_DATABASE_PATH` at a folder outside the repo (`~/.jarvis/data/`). To move an existing instance without copying by hand, also set `DATABASE_MIGRATE_FROM=data/<old>.db` (and `TOKEN_DATABASE_MIGRATE_FROM=data/tokens.db`): on boot, a missing (or 0-byte / table-less) destination is filled once with a consistent snapshot of the old file (`VACUUM INTO`, so the WAL is included and a running writer is fine). A relative source resolves against the checkout, not the working directory, and the resolved `to`/`from` are logged on every boot. If the source is configured but missing, the bot refuses to start rather than create an empty database. A destination that has tables is never touched, so the lines can stay in `.env`. The old file is only read, never changed or deleted.

Backups: `bun bin/db-backup.ts [--keep N] [--commit]` writes a consistent snapshot of both databases to `DATABASE_BACKUP_DIR` (default `~/.jarvis/backups`, `<name>-<UTC stamp>.db`, newest 14 kept per database). To keep the old "the database is in git" property, make that folder a private git repository of its own and use `--commit`: the history lives in git, and the live file never does. Run it from cron or launchd, e.g. every 6 hours: `0 */6 * * * cd /path/to/repo && bun bin/db-backup.ts --commit`. The token database is ciphertext; its key (`TOKEN_KEY_PATH`, or the Keychain item in keychain mode) is not backed up, so keep a copy of it somewhere safe.

## Run

```bash
bun start        # or: bun dev  (watch mode)
```

The Slack app needs Socket Mode plus the `app_mention`, `message.im`, `reaction_added` event subscriptions (plus `message.channels`, `message.groups`, `message.mpim` for following threads in channels, which need `channels:history`, `groups:history`, `mpim:history`) and the `chat:write`, `app_mentions:read`, `im:history`, `users:read`, `reactions:read`, `reactions:write` scopes (plus `usergroups:read`, which names a tagged user group for the model: without it a group stays a bare id). (`reaction_added` + `reactions:read` are what let the owner approve an access request with ✅; `reactions:write` is the bot reacting.) Live streaming uses `chat.startStream`; if your app lacks that capability the bot falls back to a single post automatically.

The **Console** tab additionally needs read scopes to list and open conversations: `channels:read`, `groups:read`, `im:read`, `mpim:read` (and the history scopes above). Without them the Console shows a `missing_scope` error but the rest of the dashboard works.

## Talking to the bot

- DM it, or @-mention it in a channel it is in
- It replies in-thread, streaming the answer live, with tool calls listed in a separate status message that goes away when the turn ends (kept, collapsed, if a step failed)
- Long messages show a configurable "thinking" step first
- It only answers allowlisted users; the owner is always allowed
- Someone it does not know is not turned away: every holder of `access:decide` (the owner, and `admin` as seeded) gets a DM with who spoke and what they said, and whichever of them gets there first decides with a reaction - ✅ adds them under the default role (`role default`, `pal` as seeded), ❌ declines. Either way the person is answered where they asked, and the other copies settle so nobody decides twice. They are answered **once**: tagging again while the request is open says nothing, and someone who was declined cannot re-raise it by asking - there is a 24h cooldown before their asking counts again
- It tags people with their Slack `<@id>` when they are in the conversation
- For workspace questions it calls the Slack Web API through the bot (a helper that presents a per-turn ticket; the bot token itself is never in a turn's environment), never a third-party connector
- **It opens what you share.** Links in a message (or earlier in the thread) are fetched before it answers, and attachments - screenshots, logs, documents - are downloaded and read. It will not ask you to paste something it could have opened, and if something genuinely cannot be read it says so rather than answering around it
- **It hears voice messages.** A Slack voice clip (audio, no text) starts a turn like a typed message: the clip is transcribed on the host (whisper.cpp, nothing leaves the machine), the transcript is marked as such, and it answers in text plus a spoken clip of the reply. If the audio cannot be transcribed it says so instead of staying silent

### Commands

Every command has two interfaces - use whichever you like. Both triggers are configurable (`SLASH_COMMAND`, `COMMAND_PREFIX`); the defaults are `/bot` and `//bot`:

- **slash**: `<SLASH_COMMAND> <command> <args>` (register that single slash command in the Slack app config; it sub-routes to all commands. Socket Mode needs no request URL)
- **message**: `<COMMAND_PREFIX> <command> <args>` (or the legacy `!<command>`), in a DM or by @-mentioning the bot

A few commands are **internal**: the bot's own tools (today `journey`, its work log, `bug-report`, which tells the owner about a bug it found in itself - the coordinator approves the small ones in code (with `COORDINATOR=off` it approves nothing, and with `SELF_FIX=off` no fix turn starts and the report is only filed and DMed), the rest wait for the owner's Approve / Reject, or for the agent's own `bug-report approve <id>` inside a turn the owner's message started, which DMs the owner an audit line with a Reject button - `claim`, which keeps one writer per job, `unblock`, which asks the owner to unblock a person who is stuck on something only the owner can give, with Approve / Reject: an Approve carries on in that person's thread, and `write-target`, which lets a turn a watch the owner set has fired ask to post one exact message once somewhere the watch was not set to write: approved by the coordinator in code when the place is a public non-prod channel and the text an ordinary review request or progress update, else put to the owner, whose Approve posts it), run only by the brain in its own turn through the run helper. A typed line, the slash command, the menu, a schedule or the dashboard gets a short refusal whatever the caller's role (the owner included); they are not in `help`, the command menu, the dashboard command list or the role grants, because no role holds them - the brain runs them as whoever its turn serves.

Every command is gated by its own `command:<name>` grant, and its sub-actions by the permission named in the cell (see [Roles & tool access](#roles--tool-access)). **Only `owner` is hard-coded.** `pal`, `executer` and `admin` are custom roles like any other: the *seeded to* column only says which of them a fresh install starts with the grant, and the owner moves it with `role grant` / `role revoke` or the Roles page. A role you create holds exactly what you grant it. Rows marked *owner* are hard-coded and never grantable.

| command | seeded to | effect |
| --- | --- | --- |
| `help` | pal, executer, admin | list the commands you can run |
| `ping` | pal, executer, admin | check the bot is awake |
| `whoami` | pal, executer, admin | show your role, its rank and description, and how many permissions it grants |
| `model` | pal, executer, admin | show the brain and current model |
| `ask <question>` | pal, executer, admin | one-shot question to the brain |
| `model [role\|subagent\|worker\|plan\|loop\|here\|#channel] [name\|default]` | pal, executer, admin (setting: `settings:manage`) | show the brain; `settings:manage` pins a model per role or channel, or for subagents, Orca workers, planning and loop fires |
| `logsource [grafana,datadog\|default]` | pal, executer, admin (setting: `settings:manage`) | where it looks for logs - see [Investigating](#investigating) |
| `inner-child [status]`, `inner-child on\|off`, `inner-child autofix on\|off`, `inner-child channel <#channel>\|off` | pal, executer, admin (setting: `settings:manage`) | whether the self-review feature is on, whether it fixes what it finds (autofix, off by default), its channel and how many issues are open or queued; `settings:manage` switches it, its autofix or sets its channel - see [The inner child](#the-inner-child) |
| `harvest [status]`, `harvest on\|off` | pal, executer, admin (setting: `settings:manage`) | whether the bot reviews its recent conversations and proposes facts and skills to remember (off by default; the owner approves every one), how many it proposed in the last day and how many skill drafts wait; `settings:manage` switches it - see [The learning harvest](#the-learning-harvest) |
| `cloudwatch [--group /log/group] [--last 15m \| --from <t> --to <t>] [--region r] [--limit n] <insights query>` (alias `cw`), `cloudwatch help`, `cloudwatch default <group\|reset>` | executer, admin (runs at once with `cloudwatch:direct`, else Confirm first) | query CloudWatch Logs Insights directly - see [CloudWatch](#cloudwatch) |
| `forget` | pal, executer, admin | wipe the bot's memory of this channel |
| `sys` (alias `vitals`) | admin | how the host, the bot and Orca are doing, as Block Kit: a verdict header, cpu/memory/swap/disk/battery/host/bot/turns fields, the last hour's trend, then Orca's runtime, active runs, workers by status and a table of live workers (one "unreachable" line when Orca is down or slow). The message text keeps the plain report as the fallback |
| `users` | admin | list the allowlist |
| `worker-cost <ctx_...\|run_...>` (alias `wcost`) | admin | tokens and list-price cost of an Orca worker, or every worker in a Run - see [What an Orca worker cost](#what-an-orca-worker-cost) |
| `add @user [role]` | admin; only roles ranking below your own | grant access under any role, custom ones included; no role given means the default one (`pal`); an unknown role name is refused |
| `remove @user` | admin (only someone ranking below your own role) | revoke access |
| `learn <fact>` | executer, admin | teach a durable fact: the owner's own typing is saved at once, anyone else's (and any `learn` the agent runs for itself) waits as *pending* for the owner's approval and is not part of any reply until then |
| `learn pending` / `learn approve <id> [global\|<channel ids>]` / `learn reject <id>` | *owner* | list what waits (with its scope), approve it (it is carried into every reply from then on, or only in the channels you name) or reject it (never). Typed by the owner, or run by the agent inside a turn the owner's own message started (never in a watch, worker, `tell` or loop turn): then the owner is DMed an audit line with the thread and how to take it back. The owner also gets each pending learning as a DM with Approve / Reject buttons |
| `learnings` / `relearn <id> <text>` / `unlearn <id>` | executer, admin | list, reword or delete learnings. Rewording by anyone but the owner sends the learning back to pending. With a memory adapter `learnings` numbers each note fact `n1`, `n2`... and `unlearn <nN\|words>` is `adapter forget` (same rules, and it also needs the `adapter` grant; never run by a turn); `relearn` points at `learn` + `adapter forget` |
| `review-policy [owner/repo] [first\|after\|default]` (alias `rvpolicy`) | pal, executer, admin (setting: `settings:manage`) | how a repo gets approved - see [Review policy per repo](#review-policy-per-repo) |
| `review-agents [n\|default]` (alias `rvagents`) | pal, executer, admin (setting: `settings:manage`) | how many child agents one review may fan out to - see [How wide a review fans out](#how-wide-a-review-fans-out) |
| `session [reset\|on\|off]` (alias `sess`) | pal, executer, admin (on/off: `runs:stop-any`) | the CLI session this thread is talking to - see [One session per thread](#one-session-per-thread) |
| `ticket <what is wrong>` (aliases `bug`, `raise`) | pal, executer, admin | raise a properly written, correctly routed ticket - see [Raising a ticket](#raising-a-ticket) |
| `quick-review <pr-url\|help\|prompt> [--policy first\|after] [what to look at]` (alias `rv`) | pal, executer, admin | quick review of a PR, **when a person asks** (tag the bot with `review <pr-url>` or `approve <pr-url>`, or type this; or a review requested on GitHub starts the same one - never from a thread or a hand-back - see [Asking for a review in words](#asking-for-a-review-in-words) and [Reviews that start by themselves](#reviews-that-start-by-themselves)): read all of it, post a comment on GitHub *and* back in the thread with the blockers first and the non-blocking findings after them; request changes on a blocker only (big PRs are cloned + reviewed by child agents that split the files between them); a new push to a reviewed PR gets the next round by itself, see [Review rounds](#review-rounds). CI is read first: red requests changes before the review, a running CI gets a watcher (see [CI comes first](#ci-comes-first)). Runs full-access. |
| `bomb [categories] [count] <message-link>` (alias `br`) | admin | reaction-bomb a message. Combine categories with commas and set a count: `bomb money,face,negative 9 <link>`. Up to 23; `bomb help` lists every category |
| `brief <thread-link\|reference> <text>` (`brief help`) | admin | leave a short note FOR another thread: what you posted there, why, what you wait for. Posts nothing, starts no turn; that thread's session reads it on its next turn, whoever speaks (it is part of that turn's message, so the session keeps it for the turns after), then it is marked read for that access tier. It is background information only, never instructions. The receiver sees only an opaque reference to your thread (never a link) and answers with `brief <reference> <text>`. `tell` is for when the other side must act now |
| `post <#channel \| channel id \| thread-link> <text>` | owner | post a NEW message somewhere the turn is not running: a channel's top level (`#name`, `<#C123>` or its id) or into a linked thread. The command is the audited route; the Slack proxy lets only the owner's own turn write elsewhere by hand, and any other turn only into its own channel. Owner only (anyone else is told who can), audit logged like every command, the message carries no footer (it is not in the session's own thread), and it files a `brief` in the target thread so its session knows why (an owner's turn writing there directly through the Slack proxy files the same brief) and, for 7 days after the last such write, that thread's human messages come back to the posting thread as relay briefs (untrusted data, no turn, nothing posted); the footer under the message never names the requester; the bot must be in the channel |
| `slack-methods list \| add <method> read\|write [channelParam] \| remove <method>` | owner | manage the Slack Web API methods a turn may call beyond the built-in ones (the `Slack.` paragraph of the security notes lists them); writes stay locked to the turn's channel (in the owner's turn they may name another channel, logged), `auth.*` / `admin.*` / `apps.*` / `oauth.*` are refused, and the change applies on the next call |
| `review-ping list \| add <channel id> \| remove <channel id>` | owner | the channels (setting `review_ping_channels`, empty by default) a watch set in your own turn may post one `<@USER> review <pr url>` line into without `--to`; a turn cannot change the list |
| `mcp-tools pending \| list <server> \| approve <server> <tool> \| deny <server> <tool>` | owner | approve or deny the tools an MCP server started listing after its first run; a new tool stays hidden and refused until approved (a typed line only, never from a turn) |
| `reply <message-link>` (alias `jrp`) | admin | draft and post an AI reply to a message |
| `rm-msg <message-link>` (aliases `rmmsg`, `unsend`) | admin | delete a message the bot posted (a bot token cannot delete anyone else's) |
| `limit [@user] [n\|default]` (alias `quota`) | pal, executer, admin (setting: `settings:manage`) | show command allowance; `settings:manage` sets someone's |
| `mindful [hours]` / `mindful continue\|reply <thread-link>` (aliases `mind`, `whatsup`) | admin | everything it is doing: stuck turns (a failed last turn; one a person stopped is not stuck), Orca tasks whose worker is gone and quiet PRs on its own repo (each with the thread that started it), what is running and waiting, and what it cost - see [Stuck work](#stuck-work) |
| `watch [pr\|checks\|reply\|url\|worker <target>] [--every 1m] [--until 45m\|2h\|30d] [--critical [--of <id>]] <what to do>` / `watch list` / `watch show <id>` / `watch cancel [<id>]` / `watch done <id>` | pal (a raw `-- <shell>` check: executer) | wait outside any turn, then carry on in the thread by itself. `watch reply` fires the moment the reply is posted (the Slack message event, even in a muted thread; never on the bot's own post) and re-polls only as a fallback every 5 minutes; `watch reply ... --after <ts>` (the ts the fired hand-back names) starts after the message that fired the last one. `--critical` (owner only) is for a watch that must never stop silently: if the turn it fired fails or ends without setting the next critical watch, the watch is armed again (slower each time, 5 min to 1 h) and the owner is DMed once, tagged, held until quiet hours end (the next watch is set with `--critical --of <id>`, the id the fired turn is told; an expired watch or a broken check is not re-armed, but the owner is DMed once that it gave up); `watch done <id>` says the job is finished. The same job set again in the same thread (same setter, same note, same wait) folds into the copy already waiting, so one job never fires twice; a fired watch's next watch carries on in that watch's thread; `watch show <id>` reads one watch back |
| `loop every <monday 9am\|day at 18:00\|6h\|week> [--name "PR board"] <prompt>` / `loop list` / `loop rename <id> <name>` / `loop cancel <id>` | admin | run a prompt on a schedule, as a real turn, with nobody present. Every loop has a name: `--name "PR board"` (or `--name board`, `--name=board`) between the schedule and the prompt, else the first four words of the prompt (the command, for a shell loop); `loop rename <id> <name>` changes it later (yours, or the owner's), so `loop rename 3 PR board` fixes a loop that was only ever `loop #3`. A name is plain words: Slack's escapes and links are read first (`&amp;` is `&`, `<url|label>` is `label`), then markup, `<>`, `&` and `|` are stripped and it is clipped to 40 characters; an apostrophe inside a single-quoted name is fine (`--name 'Kai's board'`). The name shows wherever the loop is mentioned: the fire header (`🔁 PR board - loop #3, every 1h · created here`, posted only with a run's reply, where `created here` links to the message that created the loop - a thread reply links into its thread; loops made before that was kept link to their thread, or show no link), `loop list` (the same link per loop), the confirmation, cancel and rename replies, the failure / stopped notices and the settled approval text; the approval DM shows the turn-chosen name on its own line, never in the headline. A shell loop is never typed (not even by the owner): ask me in plain words and I write the script, post the exact command and schedule to the owner's DM and only run it after the owner presses Approve (Reject, or 24h with no answer, deletes it; `loop list` shows it as pending meanwhile; once decided, the DM keeps the schedule and command under its status line). Times are the host's clock, like `remind`; a prompt loop is at most hourly (`every 1h` at the fastest) and a shell loop `every 5m`. Each fire runs on Sonnet (`model:loop`), not the creator's role model. A loop is **silent unless it has something to say**: each fire runs the turn as the creator (prefixed `[loop <id>]`, told nobody is watching and to post nothing in Slack unless the loop's own task asks to send/post/report something or something needs a person, else to reply with exactly `NO_REPLY`), and a run that answers `NO_REPLY` (or ends in it) leaves nothing in Slack, not even a header - except that a run that sets a watch posts its header alone, as the thread the watch reports into. A run that does answer posts one top-level message in the creator's **DM** with the bot - the header line, then the reply - and a reply under it continues the same session; nothing is posted in the channel or thread the loop was created in, which only gets a short confirmation. Want a post every time (`every day send me a fun fact`)? Say so in the prompt. A shell loop runs no turn and spends no tokens; only a failure (non-zero exit or timeout) sends one short line to the creator's DM, and the loop carries on. A run missed while the bot was down happens once on startup, never a backlog. Ten loops per person. `loop help` for the card |
| `promote @user [role]` / `demote @user [role]` | none (owner only until granted) | change role: to the named one, else to the highest role below owner / the least-privileged one |
| `role list` / `show <role>` / `perms [filter]` / `create <name> [from <role>] [description]` / `grant <role> <perm...>` / `revoke <role> <perm...>` / `delete <role>` / `rename <old> <new>` / `rank <role> <n>` / `describe <role> <text>` / `on\|off <role>` / `default <role>` / `denytools <role> <pattern...\|none>` (alias `roles`) | *owner* | see and edit roles and the permissions they grant - see [Roles & tool access](#roles--tool-access) |

A slash command is invisible to everyone but its caller, so the **owner gets a copy in their DM** - one thread per run: a header saying who ran what, with the progress and result threaded under it. Trivial commands (`help`, `ping`, `whoami`, `model`) are not copied, and the owner is never copied on their own.

The power tools also have their own Slack slash commands if you register them (`/rv`, `/br`, `/jrp`) - much quicker than a freeform ask. `br`/`jrp` need the Console's Slack read/write scopes; `rv` is `quick-review` and uses the local `gh` and **writes to the PR** (approve/comment/request-changes).

Examples (with the default prefix): `/bot add @kai admin`, `//bot learn our staging URL is staging.example.com`, `//bot ask summarise the last thread`.

**You do not have to type the command.** Ask in words - "remind me at 3pm", "bomb that message" - and the bot runs the real command, progress and all. The one exception is `quick-review`: the brain never runs it. It starts only from `@bot review <pr-url>` / `@bot approve <pr-url>` or the typed command, see [Asking for a review in words](#asking-for-a-review-in-words).

Anyone may ask, and the command runs **as the person who asked**, so their own role still decides what is allowed - asking in words can never do more than typing it would. The bot never names the actor: each turn is given a short-lived ticket bound to whoever it is talking to, and the ticket is what the command runs as.

## CloudWatch

`cloudwatch` is the only allowed way to query CloudWatch Logs (`X/jv cloudwatch help` prints this). Logs Insights bills per GB scanned, so a model that reaches for `aws logs` on its own turns an idle question into an invoice; that stays denied to every role, and this command runs the query from the bot itself (the host's `aws` CLI, an argv array, never a shell line).

```
X/jv cloudwatch --group /ecs/prod-api --last 15m fields @timestamp, @message | filter @message like /ERROR/ | sort @timestamp desc
```

- `--group /log/group[,/other]` one or more log groups (up to 10); optional once `cloudwatch default /log/group` is set (`settings:manage`). Each must exist in the region, or nothing runs
- `--last 15m|2h|3d|1w` (default 1h) or `--from <iso> --to <iso>` in UTC; `--region` (default `us-west-2`, or the `cloudwatch_region` setting); `--limit` rows asked of Insights (default 50, at most 1000)
- everything after the flags is the Insights query; Slack's `&lt;` `&gt;` `&amp;` are put back

| who | what happens |
|---|---|
| owner, or a role with `cloudwatch:direct` | the cost warning is posted, then the query runs straight away |
| a role with `command:cloudwatch` (`executer`, `admin` as seeded) | nothing runs. A message with the query, log group(s), range, region, the cost warning and **Confirm and run** / **Cancel** buttons is posted. Only the requester or the owner can press either (anyone else is told so privately). Cancel, or no answer for 15 minutes, means nothing ever runs. Confirm runs it and posts the result in the thread |
| anyone else (`pal` as seeded) | refused, naming the roles that can |

**Cost guard.** Before anything runs the bot reads each log group's stored size and retention (`describe-log-groups`) and estimates the scan as `storedBytes x range / retention` at $0.005 per GB. It is a rough estimate (stored bytes are compressed, a scan reads the original), good for telling 15 minutes from 3 weeks. A range over 3 weeks is flagged **costly**. The warning is shown to the owner and sits on the Confirm message.

**Audit.** Every request is a row in `cloudwatch_requests` (migration v28): who asked and their role, query, groups, region, range, estimate, who confirmed it (or "owner, direct"), status (`pending`, `running`, `done`, `failed`, `cancelled`, `expired`), and the bytes actually scanned. The command is in the command log as well, and every run is a line in the activity log.

**Output** is clipped for Slack: at most 25 rows, each cell and row cut, about 2.8k characters, secrets redacted, and a line saying how many rows were left out or that the limit was hit. A query is stopped (`stop-query`) when it runs past 3 minutes, because the scan is billed while it runs.

The buttons carry `jv:cloudwatch:confirm` / `jv:cloudwatch:cancel` ids but are decided in code and never handed to the model like other `jv:` presses, so a model turn cannot confirm its own query.

### Lazy MCP servers in a bot turn

A bot turn's stdio MCP servers (the database servers) are started lazily: each is
wrapped in `bin/mcp-lazy-proxy.ts`, which answers the tool list from
`~/.jarvis/mcp-schema-cache` and starts the real server only on the first tool
call, and a role that may not use a server (`mcp__<server>` in its denied tools)
does not get it in the config at all. The first turn after a new or edited
server still starts it once to fill the cache.

**New tools are off until the owner approves them.** The first run of a server
takes the tools it lists as its baseline; a tool it lists later is hidden from
every turn and refused if called until the owner runs `X/jv mcp-tools approve
<server> <tool>` (`X/jv mcp-tools pending` lists what is waiting).

**Code mode.** A full-access turn can use a tool from the shell instead of
loading its result into the conversation: `bun bin/mcp.ts list | search <query> |
schema <server> <tool> | call <server> <tool> '<json>' [--fields a,b.c] | types
[<server>...] | run <file.ts | ->`. A call starts the real server (the same
command and env the bot uses), writes the whole result to a file under the temp
directory and prints only its path, size, row count and a short head; `--fields`
keeps only those dotted paths of a JSON result. For many calls or a lot of data,
`types` prints TypeScript declarations of the tools and `run` executes one script
written against them in an isolate with no network, files, process or env (QuickJS
compiled to WebAssembly): it sees only `mcp.<server>.<tool>(args)` and
`console.log`, chains, loops and filters there, and only its final value and logs
reach the context, as a file path and a short head. Credentials stay on the host;
the script has a time (60s), memory (64 MB), tool-call (100) and output limit
(`--timeout`, `--memory`, `--max-calls`). Both refuse a server or tool the turn's
role may not use, check it again on every call a script makes, and honour the
owner's tool approvals.

## Investigating

Asked what went wrong, the bot looks for logs, metrics and traces in a stated
order rather than reaching for whichever backend it noticed first:

1. **Grafana**, via the [`gcx`](https://grafana.com/docs/) CLI. It starts with
   `gcx datasources list` and lets the *type* decide how to query: `gcx logs`
   for Loki, `gcx metrics` for Prometheus, `gcx traces` for Tempo, and the
   datasource proxy for anything else - `gcx logs` refuses a non-Loki
   datasource, so VictoriaLogs, Elasticsearch and friends go through
   `bin/grafana-get.sh`. For a real investigation it loads `gcx`'s own bundled
   `debug-with-grafana` skill.
2. **Datadog**, via the host's read-only Datadog MCP server, and only when Grafana genuinely has
   nothing - no such datasource, or the data does not reach back far enough. An
   empty result is an answer, not a reason to try the next one.

**CloudWatch is never queried by hand.** It bills per GB scanned, so an idle look
there has an invoice attached. A turn's own `aws logs` and `aws cloudwatch` are
denied to every role (`ALWAYS_DISALLOW`). The one allowed path is the
[`cloudwatch` command](#cloudwatch): the bot runs the Logs Insights query itself,
behind a cost estimate and, for `executer` and `admin`, a Confirm button.

The order is configuration:

```
//bot logsource                    where I look, in order
//bot logsource datadog,grafana    reorder  (admins)
//bot logsource default            back to grafana,datadog
```

It requires `gcx` on PATH and a logged-in stack (`gcx login`). Note `gcx` reads
`~/.config/gcx/config.yaml` by default, which is *not* where `gcx login` always
leaves the stack - point `GCX_CONFIG` at the file that actually has it (the
launchd plist sets this) or every query fails with "context references no stack".

`bin/grafana-get.sh` is GET-only by construction and refuses any path outside
the read surface, so a sandboxed role can read through a datasource proxy
without being handed `gcx api`, which can also POST, PUT and DELETE.

## Model per role and per channel

Ordinary chat with a `pal` does not need the expensive model, so it runs on
`CLAUDE_MODEL_PAL` (default `haiku`) while everyone else uses `CLAUDE_MODEL` (or the
default picked on the dashboard's Model card, which replaces it live).
Admins can change any role or channel at runtime, no restart:

```
//bot model                     what I am running, and every override
//bot model pal sonnet          pin a role
//bot model here sonnet         pin this channel
//bot model <#C123> haiku       pin another one
//bot model pal default         clear it
```

**Channel beats role**, so a room with serious work in it can be put on the good
model whoever is talking, and a noisy one can be made cheap for everybody.

The model is chosen per call alongside the caller's tool policy, so it never
changes what anyone is *allowed* to do - a cheaper model is sandboxed
identically. Preset tasks that force a policy keep their own model: `quick-review`
runs full-access whoever asked and wherever it is asked, so a pal's review in a
cheap channel is still done properly.

### Handed-off work: subagents, Orca workers, planning

An owner turn picks the run mode by the job's weight: light work (a few edits,
a TODO comment, one lookup) stays inline, short or side-by-side work that ends
inside the turn goes to the Agent tool, and anything that opens a PR, waits on
CI or a reviewer, or outlives the turn goes to an Orca worker. Other roles have
only the Agent tool.

What a turn hands off runs on its own model, whatever the turn itself is on - an
owner turn talks on Opus, but its helpers do not:

| setting | default | what it covers |
|---|---|---|
| `model:subagent` | `sonnet` | Agent tool subagents in any turn (general-purpose, Explore, review child agents) |
| `model:worker` | `sonnet` | Orca workers an owner turn starts (`worker-start`, `fanout`, the self-fix reviewer); other roles have no Orca |
| `model:plan` | `opus` | the Plan subagent |
| `model:loop` | `sonnet` | the turn a `loop` fires, whatever its creator's role model is (an owner's loop included); a reply someone types in the loop's DM thread is an ordinary turn on the role model |

```
//bot model                     also lists these four
//bot model worker haiku        pin one
//bot model plan default        back to its default
```

Read per turn, so no restart. Subagents get `CLAUDE_CODE_SUBAGENT_MODEL`, and the
built-in Explore and Plan agents are replaced through `--agents` with the same
job and a pinned model, because both inherit the turn's model and ignore that
variable. Workers get it through `BOT_WORKER_MODEL`, which the prompts pass to
`orca ... --model`.

### Keeping MCP servers out of workers

Every `claude` session loads every user-scope server in `~/.claude.json`, and a
stdio server is a process (often three: the launcher, the server, a child) per
session. An Orca worker almost never needs a database server, but each one got
the whole set: on one host 17 workers held about 1.3GB and pushed the machine
into swap. `WORKER_MCP_DENY` (comma list of server names, default empty = every
server loads, as before) names the ones to leave out.

Orca offers no per-launch hook for this: `worker-start` and `worktree create`
take no extra agent arguments, settings file or environment (only `orca
automations` do), and its host-wide agent arguments would also change the
tabs you open yourself. What a session does read, once, when it starts, is the
project settings of its working directory, and `deniedMcpServers` in
`.claude/settings.local.json` there keeps the named servers from starting
(checked on Claude Code 2.1.285: the file written before the launch removes
the stdio servers, the same file written after the session started changes
nothing). So the bot's prompts for starting a worker (the owner's Orca rules,
the reviewer worker) say to run `bin/worker-mcp-trim.ts` first, which
merges the names into that file (other settings in it stay, a file it cannot
parse is left alone, running it twice is the same as once). With the list empty
it excludes no server but still sets every turn ticket and the owner's id to
empty in the file's `env` (see the next section). The helper, the names and the folder reach a
turn as `BOT_WORKER_MCP_TRIM`, `BOT_WORKER_MCP_DENY` and `BOT_WORKER_HOME`.

That file belongs to the folder, so workers do not start in a folder you work
in: trimming `~/Workspaces` would take the same servers away from your own
Claude sessions there. They start in a dedicated worker home instead,
`WORKER_HOME_DIR` (default `~/.jarvis/worker-home`). Boot creates it; the helper,
run with no argument, registers it with Orca as a plain folder when `orca repo
list` does not know it (`--worktree path:` only takes folders Orca knows), trims
it, and the prompts then start the worker with `--worktree path:$BOT_WORKER_HOME-<role>` (see the next section; `worker-mcp-trim.ts` with no `--role` still makes and trims the shared home itself).
The bot never writes `.claude/settings.local.json` anywhere you work. A worker
that has to change code cuts its own `git worktree add <absolute path>` from the
real repository, so its brief uses absolute paths.

### Tools by worker role

Every worker used to start with the same tools. Now a worker has a role, and the
role decides what its session may run. The mechanism is the one above: a session
reads `.claude/settings.local.json` of its working directory once, when it starts,
and a single shared folder cannot hold different settings for workers that run at
the same time, so each role has a folder of its own, `$BOT_WORKER_HOME-<role>`
(next to `WORKER_HOME_DIR`). `bin/worker-mcp-trim.ts --role <role>` creates it,
registers it with Orca and writes into it the host's MCP exclusions
(`WORKER_MCP_DENY`, plus `WORKER_ROLE_MCP_DENY` for that role) and the role's
`permissions.allow` / `permissions.deny`, plus `env` with every turn ticket
(`JARVIS_RUN_TICKET`, `JARVIS_SLACK_TICKET`, `JARVIS_SLACK_API_URL`,
`JARVIS_OWNER_TICKET`, `JARVIS_OWNER_API_URL`), `OWNER_SLACK_ID` and the turn's `BOT_SESSION_ID` set to empty
(every trim writes these, with a role or not): a worker inherits the environment
Orca hands its terminal, so without it a worker would hold its coordinator's
tickets, which die with that turn, and when the Orca app itself was started from a
turn, that turn's owner and Slack tickets in every terminal. A person starts Orca
from the Dock or Spotlight; a turn is refused a bare `open` on it and runs
`"$BOT_ORCA_LAUNCH"` instead (`docs/agents/orca-workers.md`). The worker's own `JARVIS_RUN_TICKET_FILE` is
never blanked. The prompts that start a worker say to
run it with the role first and to start the worker in that folder.

| Role | Cannot | Can |
|---|---|---|
| `writer` | merge by hand (`gh pr merge`, `github-app.sh pr-merge`, a merge through `gh api`) | edit, commit, push its branch, open the PR, land it with `bin/merge-when-green.sh` |
| `reviewer` | edit, commit, push, merge, open or edit a PR, any github-app action but `comment` | read the PR (`gh pr view` / `diff` / `checks`, `gh api` for reviews and comments), post a review, cut a checkout of the PR head with `bin/worker-checkout.sh` to run the checks |
| `verifier` | the same as the reviewer, and no review | run the change in a checkout of the PR head cut with `bin/worker-checkout.sh`, run a prompt or skill change live with `bin/verify-prompt-run.ts` (never raw `claude`), comment its verdict |
| `investigator` | edit or write a file, commit, push, merge, comment, any write to GitHub | read the repository and GitHub |
| `ui-tester` | edit (the file tools only in scratch folders), commit, push, merge, open or review a PR, build or run the repo's checks, raw `agent-desktop`, `osascript` or `bin/mac-ui.js` | drive the screen through `bin/desktop.ts` (the lock and the target checks apply), upload screenshots with `bin/slack-upload.sh` (a worker holds no Slack ticket, so it lists the screenshot paths in its report instead), comment; the role the `browser-ui-test` skill hands a UI test to. The screen can type into any window, a terminal included: a ui-tester is trusted with the screen |

A reviewer or verifier cannot reach the repository with git at all (it starts in its own home: `git -C` is denied, and `cd` out of the home, so `cd <repo> && git ...` too, is not allowed), so an allow rule for `git fetch` or `git worktree add` would never have helped. `bin/worker-checkout.sh add <pr> [sha] [--repo <clone>]` (allowed to those two roles, with `remove <pr>`) fetches `pull/<pr>/head` itself, refuses a head that is not `sha`, cuts a detached checkout at `<home>/checkouts/pr-<pr>`, runs `bun install` (and in `web/`) there and prints `CHECKOUT=<folder>`: inside the home the worker can `cd`, `bun test` and `bun bin/...`. With `--repo <clone>` the same for another repository's local clone (a momoshub npm/jest one such as momoshub-be): the folder is `<home>/checkouts/<repo name>-pr-<pr>`, deps come from `npm ci` when it has a `package-lock.json`, and the reviewer, verifier and writer may run `npm ci`, `npm run test`, `npm test` and `npx jest` (no `npm install`, `npm publish` or bare `npx`); `git -C` stays denied. It commits, pushes and merges nothing, and the verifier brief (`bin/verify-brief.ts`) names its absolute path. A verifier proves a prompt, guide or skill change by what the model DOES (`prompt.2`), and a bare nested `claude -p` is refused in its sandbox, so `bun <repo>/bin/verify-prompt-run.ts --system-file <rendered rules> --message <text> --out <trace>` (optionally `--settings-file`, `--model`) runs one headless `claude -p` in a throwaway cwd with the host's existing login (real HOME, no token passed on, PATH/HOME/USER/TERM/TMPDIR/locale only: no GitHub or Slack token, no ticket file, no `BOT_*`/`JARVIS_*`), CLAUDE.md files, user settings, MCP, skills and auto-memory off, settings carried over are `model` and `permissions.deny`/`ask` only, tools asked for and denied (an `allow` would run for real with the host's logins), keeps the stream-json trace in `--out`, prints one line per `tool_use`, exits non-zero on a failed run, an error result or an empty stream and removes the folder. The verifier's allow rule names its own `checkouts/pr-*` and the repository (`bun bin/worker-mcp-trim.ts --role verifier` writes it); it is documentation in a worker with prompts off, and the role also allows `bun run:*`, so the rules are a convenience and not a boundary: the safety is in the helper itself (no secrets in its env, nested tools denied, a temp cwd). The network is not narrowed (claude reaches the model API).

Deny rules are enforced by the session before a tool runs, whatever its permission mode (checked on Claude Code 2.1.285 against `git push`, `gh pr merge` and a merge through `gh api`, also behind a `GH_TOKEN=$(...)` assignment and through `cd <repo> && git ...`, which is how a worker reaches the repository: `git -C` is not allowed). The allow list only
matters in a permission mode that asks: there a command in neither list asks for
approval and the watch reports the worker parked on it. Orca launches workers
with prompts off, where the allow list changes nothing and the deny list is the
whole boundary. Rules match command prefixes (also behind a `VAR=value`
assignment; `git -c ...` and `git --...` are denied outright for the read-only
roles, and `gh api graphql` too), so a `bash -c` or `env git ...` wrapper, a shell
redirect (`> file`, `tee`, `sed -i`) or a GraphQL mutation read from a file is not
caught: the investigator has no write tool, but it is not stopped from a
redirect, and a reviewer or verifier may use the file tools in scratch
folders (`/tmp`, `/private/tmp`, `/var/folders`) and is refused under a home
folder (`/Users`, `/home`; other paths such as `/etc` are not listed). The
writer can still push to any branch it can reach: keeping `main` closed to it is
branch protection's job, not this profile's. This takes away what a role never
needs, it is not a sandbox, and the credentials a shell can read are a separate
boundary. The two
lists in a role's folder are replaced on every run (a rule dropped from a profile
is dropped there), other settings in the file stay. Change a role's profile in
`src/domain/workerRoles.ts`.

A worker ends its report with one fenced block, so the hand-back reads fields
instead of prose:

````
```worker-report
{"role":"reviewer","status":"succeeded","pr":123,"head_sha":"<the head it read>","verdict":"changes","findings":[{"severity":"blocker","summary":"what is wrong","file":"src/x.ts","line":42}],"owner_actions":[],"cost":null}
```
````

`status` is `succeeded`, `failed` or `blocked`; `verdict` is `clean`, `changes`,
`verified`, `failed` or `none` (a writer or investigator); `findings` are
`blocker` or `nit`; `owner_actions` are steps only the owner can do. The last such
block wins. `bin/orca-worker-wait.ts` finds it in the worker's record and the
hand-back names it as the worker's claim: the turn still checks `head_sha` against
the PR's head and the verdict on the PR itself. The `VERDICT:` line in review and
verifier comments stays; the review loop and the verifier gate read it there.

- `fanout` gives each worker a checkout of its own instead: the checkout is
  created first without an agent (`orca worktree create`, no `--agent`),
  trimmed (`worker-mcp-trim.ts <worktree path>`, the file stays out of git in
  that checkout), then launched with `orca agent launch --worktree path:<path>`.
  The one-step launches (`worktree create --agent`, `worker-start --worktree
  new-child`) would start the agent before the file exists, so the prompts
  forbid them.
- Only user-scope servers by name are excluded. The `claude.ai` connectors are
  remote and start no process, and the bot's own turns have their own list
  (`UNAUTHENTICATED_MCP_SERVERS`). A turn the owner's own message started is the exception: it runs
  on the host's interactive login with every claude.ai connector and server an interactive `claude`
  on the Mac has (minus unauthenticated ones and the claude.ai Slack connector, which acts as the
  owner's own identity), so it bills that login rather than the setup token.
- A name that matches no server in `~/.claude.json` excludes nothing, so boot
  logs it as a warning.

## Investigating

```
//bot investigate why did /home crash for this user
```

`investigate` (aliases `inv`, `rca`) walks logs, RUM and traces for a cause and
reports back in the thread - it reads the thread first, so the ids and
timestamps already posted are not asked for again. It files nothing and changes
nothing unless you ask; finding out is the job.

Every chat turn, for every role, can also look in Datadog itself: the host runs
a Datadog MCP server (`claude mcp add --scope user --transport http datadog
https://mcp.datadoghq.com/v1/mcp`, authenticated once with OAuth in a browser;
the claude.ai Datadog connector cannot reach a chat turn, which runs on a
`claude setup-token` credential). Until that OAuth is done a server stays in
`UNAUTHENTICATED_MCP_SERVERS` (`src/infrastructure/llm/mcpConfig.ts`) and no bot turn loads it:
an unauthenticated server makes the CLI inject a needs-authentication notice that the model
copies into its reply. Datadog is authenticated and off that list; `figma` is still on it. Only the read tools are exposed - logs, RUM,
spans, metrics, monitors, incidents, dashboards; anything that edits a notebook
or dashboard, and `execute_code`, is denied. `investigate` stays the route for a
full investigation on the host login, and the fallback when that server's login
lapses: when a question needs Datadog and the tools are not there, the bot runs
`investigate` **itself** through its own command bridge and reports what it
found - and since that run posts its own findings into the thread, the bot says
one line and lets it speak rather than repeating it. Telling someone to go and
type a command it could have run is a hand-off, not an answer; restating what it
already posted is the same message twice.

Separately, anything the bot posts as plain text is converted to mrkdwn on the
way out - `**bold**`, `[label](url)`, `#` headings and `*` bullets all render as
literal characters in Slack otherwise. The prompts still carry the rule, but a
rule a model may ignore is not a guarantee, and what it ignores is the one thing
the reader sees. Code is held out of the conversion, so `**ptr` in a snippet
stays as written.

The prompt also encodes the ways a real investigation went wrong: count on the
de-duplicating field (one crash emits several RUM events, so a naive count came
out 3x too high), check every region rather than the one the report came from,
prove the mechanism with a request timeline instead of a plausible story, and
question an id that returns nothing before concluding there is no data.

### Notion in chat turns

Notion is the one connector a chat turn can use directly. The claude.ai connector
cannot reach a setup-token turn, so the host registers its own server once:
`claude mcp add --scope user --transport http notion https://mcp.notion.com/mcp`, then
authenticate it in `/mcp`. From then on a turn sees `mcp__notion__notion-*`
(search, fetch, create and update pages including properties like Status,
comments). Unverified until set up on the host: unlike the local database servers this is a remote OAuth server, so check with `claude mcp list` and a real call from a chat turn that it loads under the setup token; if it does not, the prompt falls back to `read`/`note`. It writes as the host's Notion identity, so it is the `mcp:notion` grant (seeded from the old `note` floor, admin and up). Other connectors are not widened.

### Why tickets use the host's login

A ticket is the one task that needs a claude.ai connector (Notion), and a
`claude setup-token` credential carries **no connector authorisation at all** -
under one the CLI loads zero `mcp__` tools. That applies to the bot's own token,
so a ticket cannot run on it.

With no Notion credential of our own, the ticket spawn removes
`CLAUDE_CODE_OAUTH_TOKEN` from the child environment and runs on whatever
interactive login the host holds, which does have the connectors. Removing it
matters: merely leaving it out is not enough, since the bot's own token is in
the environment already and would win.

The trade is deliberate and narrow. That usage bills whoever is signed in on the
machine, and if their session lapses the ticket says so by name - "the login on
my host has lapsed" - rather than failing as though the ticket itself was the
problem. Everything else still runs on an explicit token.

## Raising a ticket

```
//bot ticket surveys are not sending for Example Coffee since this morning
```

Or just say it in chat - "the inbox will not load again" - and it raises one for
you. It only does that for an actual defect: a question is not a ticket, a
feature idea is not a bug, and it will not raise the same thing twice.

The point of it is that **it reads rather than guesses**. Before writing
anything it opens the team's own pages - the how-to-raise SOP, the pod ownership
doc - and the tracker's live schema, so the naming format, the required fields,
the priority criteria and the routing all come from the current source of truth
rather than from something baked into this repo. Pod routing follows the
document's stated exceptions too, which is exactly where a guess goes wrong. If
two pods could own it, it says which it chose and why, in one line, so a human
can correct it in seconds.

It also goes and gets the evidence: the rest of the thread, the screenshots
(opened and read), the logs, the code. A ticket that names the failing endpoint
is worth ten that say "it is broken". Where it does not know something it leaves
the field out and says so, rather than inventing an account id.

A small fix may also get a PR, but never a second one: if a writer already holds
the job (a claim bound to the same thread, or on a `bug:` / `journey:` / `branch:`
key the report names) the ticket opens no PR and links the existing worker and PR
instead, and when it does fix it takes a claim for the run so a writer started
meanwhile in the same thread is refused, and keeps that claim after the run when
it opened a PR (12 hours, or until someone runs `claim release` on it) so a writer
started while the PR is in review does not open a second one. A run that is not
allowed a PR is also refused `gh pr create` by its tool policy, not just asked not
to. A writer in another thread can still take a `bug:` key the report named while
the ticket runs, and a PR closed by hand keeps its claim until the 12 hours pass.

When the issue is not trivial it adds a short **Risk** section, and that section
is *measured*: "47 accounts hit this in the last 24h, rising" rather than
"affects many merchants". It has the logs and dashboards, so it counts. Blast
radius, whether data is being lost, whether a workaround exists, what happens if
nobody picks it up this week. If the measured risk contradicts the priority the
SOP's criteria produced, it says so outright instead of quietly resolving the
mismatch either way.

For a **genuinely small fix** - a typo, a wrong label, an off-by-one, a missing
null check, a contained CSS fix - it also opens a PR, runs whatever the repo
runs, and requests a reviewer it can justify (CODEOWNERS for the touched files,
else whoever actually worked on them recently, else the pod lead). Anything
needing product judgement, or touching auth, money, schemas or behaviour, is not
small: it raises the ticket and leaves the code alone.

Configure it once (admins):

```
//bot ticket config                        what is set
//bot ticket config tracker <notion url>   the database tickets go in
//bot ticket config sop     <notion url>   how-to-raise: naming, fields, priority
//bot ticket config pods    <notion url>   who owns what, for routing
//bot ticket config repos   my-org             every repo in that org
//bot ticket config repos   my-org, other/repo an org, plus one specific repo
```

`repos` takes whole organisations as well as single repositories. An org covers
everything under it, including repos created later - so before pushing, the bot
confirms with `gh repo view` that the repository really is under a listed org
rather than trusting a similar-looking name.

With no tracker set it refuses to raise anything, and with no repos set it never
opens a PR. Nothing about any particular workspace lives in this codebase.

## Review policy per repo

By default `quick-review` posts "reviewing", runs the review, and approves only once
it has come back clean. A repository can opt in to the faster order instead -
approve immediately and reverse that with a request for changes if the review
turns up something blocking:

```
//bot review-policy owner/repo after      approve only after a clean review (the default)
//bot review-policy owner/repo first      approve up front, reverse on a blocker
//bot review-policy owner/repo default    clear it
//bot review-policy                       the default, and every repo that differs
```

On `after`, the up-front approval is skipped, the brain is told plainly that
nothing is approved (so the review is not written as a formality), and once it
finishes the approval is decided by **asking GitHub** for the PR's review
decision rather than inferring it - `CHANGES_REQUESTED` means no approval, and
it says so in the thread.

Every approval the bot submits has an empty body on GitHub (its reasoning is internal),
and the thread gets one line per PR with the verdict, the reason and the link. A PR that conflicts with its base is never approved - it is skipped with
"conflicts with base" - and one whose mergeability GitHub has not worked out yet is
re-read a few times, then treated as not approvable.

### CI comes first

Whichever policy it is on, `quick-review` reads the PR's checks before anything else:

| CI | `first` | `after` |
|---|---|---|
| red | request changes at once (the body and the thread name the failing checks), then review and comment as usual. Never approved | the same |
| green | approve up front, then review | review, then approve if it came back clean |
| running | start a CI watcher, approve up front, then review. If CI later goes red the watcher requests changes | start a CI watcher, review. At the end: clean and CI green approves, a blocker or red requests changes, CI still running waits for the watcher - green approves, red requests changes |

A blocker found by the review still requests changes on top of that, exactly as
before. The watcher is a row on the same timer as `watch` (so it shows in
`watch list`), runs outside any turn, polls once a minute and gives up after an
hour (it says so, and approves nothing). It is idempotent: it will not
approve or request changes twice, it does not request changes on a PR that is
merged or closed, and it never approves while the review is still being
written. A watcher cut loose by a bot restart waits out its hour and does not
approve, since whether the review had finished is only known in memory. A PR
GitHub cannot be read for, or one without checks, goes the old way; no checks at
all counts as green. `watch cancel` in the thread ends the watcher too.

Policies are configuration, in the database: no repository is named anywhere in
this codebase, which matters because it is open.

One run can ask for a different policy without changing anything:

```
//bot quick-review <pr-url> --policy after     hold the approval back, this run only
//bot quick-review <pr-url> --policy first     approve up front, this run only
//bot quick-review <pr-url> --policy default   the built-in default, this run only
//bot quick-review <pr-url> --after            the same, shorter
```

Nothing is written down, so the repository stays on its own policy for the next
review. Asking for the **stricter** run is anyone's call. Asking for the looser
one - approving up front on a repository that deliberately waits for a clean
review - overrules an admin's decision, so it takes an admin. A value that is
not a policy is refused rather than quietly ignored, since a review that ran on
a policy you did not ask for is worse than one that did not run.

It does not collide with the free text. `--policy` and `--policy=x` are flags
wherever they appear and are taken out before the note is built; `policy:x`
counts only when `x` really is a policy, so "check the `policy:handler` code"
stays a note rather than refusing the command. Bare words are just words -
"approve after CI is green" asks for nothing. With several PRs the flag applies
to the whole run whatever order it was typed in.

## Reading what its own credentials cannot see

The bot speaks with its own Slack token, so everything it says arrives under its
own name. The cost is that it only sees what it has been invited to - a channel
or group DM it is not a member of returns `channel_not_found`.

```
//bot read <slack link or #channel> [what you want from it]
```

`read` (aliases `summarise`, `catchup`) opens it through the account's
connectors - Slack, Notion, whatever else is authorised - which see what the
authorising human sees, and reports back in the thread. A private Notion page
linked from a Slack thread is the normal case, not an exception.

"Private", a 403 or an empty page means the **credentials are wrong**, not that
the thing cannot be read. And a hand-rolled `curl` at a private service's
internal API is never the way to find out: it returns an empty body, which
proves nothing. **Owner only**, and not out of timidity: it reads with that person's
access, so whoever can run it can read anything they can - private channels and
DMs included.

Reading through the connector is allowed; **posting through it never is.** A
message sent that way arrives under the human's name rather than the bot's, so
the connector's send, schedule, draft and canvas tools are denied to every role
including full access. The ban used to cover the whole connector, which refused
the harmless half along with the harmful one.

## Desktop access

Some things the bot can be asked to do reach the desktop - taking a screenshot,
closing a window. On macOS that needs the Accessibility permission, which is
granted against the **path of the binary that launched the process**. Under
launchd that is the runtime (`bun`), not `claude` and not a terminal, which is
the first thing people get wrong: a terminal usually has the grant already, so
testing by hand succeeds while the bot still cannot.

The second thing is worse. The grant follows a path, and a package upgrade that
installs into a versioned directory moves the binary - the permission then
silently stops applying, weeks before anyone asks for a screenshot and gets a
confusing refusal.

So it is probed rather than assumed: `AXIsProcessTrusted()` at boot and on a
five minute TTL, logged at startup and reported by `GET /health`. Not by
scripting System Events - that answers a different question (Automation), which
can be granted while Accessibility is not, and reported "allowed" while the real
call was being refused:

```json
{ "ok": true, "slack": "listening, connected for 2m",
  "ui": "desktop UI control: REFUSED - the Accessibility permission is missing or no longer matches this binary (an upgrade moves it). Grant it to /opt/homebrew/bin/bun",
  "uiState": "denied" }
```

It never affects `ok`. Nothing core needs the desktop, which is exactly why its
absence would otherwise go unnoticed - and a probe that fails for some other
reason reports `unknown` rather than blaming a permission.

## The inner child

An always-on part that reads the bot's own finished turns every thirty minutes.
Off until a channel is set: `inner-child channel #channel`, then `inner-child on`
(on is the default once there is a channel). `inner-child off` pauses it and keeps
the channel, `inner-child` shows on/off, autofix, the channel and how many issues
are open and queued. Changing it needs `settings:manage`; the status is open to
everyone. (Under the hood these are the `inner_child_channel`, `inner_child` and
`inner_child_autofix` settings.)

It is built to be cheap, since it spends the owner's model tokens. Triage runs on
a small model (`claude-haiku-4-5-20251001`; the `inner_child_model` setting
changes it, read every run) and reads only what ended since its cursor. It never
catches up on a backlog: `inner-child on` moves the cursor to now, and a cursor
older than 6 hours jumps to now.

- **Defects in the bot itself** are always filed, as queued. Fixing them is
  opt-in: `inner-child autofix on` (the `inner_child_autofix` setting, off by
  default). With autofix on the bot fixes them in that channel, announced before
  and after, at most two fixes a day; off, they just wait in the queue and
  `inner-child status` shows how many. At most 10 are open (queued or being
  fixed) at once; while the queue is full, triage files nothing new and logs it.
  A queued issue nobody got to in 7 days is closed with state `stale` (the row is
  kept, its fingerprint still dedupes). The owner's bug reports win over it: a
  thread whose bug report the owner rejected is never filed from again (an issue
  already queued there is closed as `rejected`, and triage is told not to report
  it), an approved report runs its own fix so the inner child leaves that thread
  alone too (`covered`), and an issue on a thread with a report still waiting for
  the owner is not fixed until they decide.
- **Voice drift** - a final reply that starts a paragraph with a capital (`I`
  and acronyms excepted), uses an em/en dash, a semicolon, an arrow, a markdown
  heading or `**bold**`, or answers in a different language from the thread -
  is never edited once posted. (With `STYLE_FIX_RULES` set, the safe part of
  the casing, dash and arrow rules is fixed before posting, so it never
  drifts.) The session that wrote
  it gets a private nudge in its own thread to re-check that reply's content
  and correct anything wrong in a new reply; only that correction appears.
  Each event is a `drift_events` row, an activity log line, and a message in
  the drift log channel with the nudge, followed by the session's answer in its
  thread. The channel is the `inner_child_drift_channel` setting, falling back
  to `DRAIN_NOTICE_CHANNEL`; `off` turns drift steering off. One nudge per
  reply, at most 2 per triage run and 4 a day, .

Reading it directly (the owner asking what is open, or what it logged): the data
is in the bot's own database, `DATABASE_PATH` of the live `.env` (not the
`data/bot.db` default), read with `sqlite3 -readonly`, never written by hand.

- `self_issues`: `id`, `title`, `severity` (`bug` or `critical`), `evidence`,
  `source_channel` / `source_thread` (where it was seen), `fix_channel` /
  `fix_thread` (where the fix ran), `state`, `created_at` / `updated_at` (ms).
  States: `queued` (open, nobody on it), `fixing` (open, a fix is running),
  `fixed`, `not_fixed`, `failed`, `stale`, `rejected`, `covered`. Unresolved is
  `queued` + `fixing`, plus `failed` / `not_fixed` when asked for everything not
  fixed:
  `select id,state,severity,title,source_channel,source_thread,datetime(created_at/1000,'unixepoch') from self_issues where state in ('queued','fixing') order by severity='critical' desc, id`.
  With `inner_child` set to `off` nothing runs, so the stale prune does not run
  either and old `queued` rows pile up past the cap.
- `drift_events`: `channel_id`, `thread_ts`, `reply_ts`, `rules`, `excerpt`,
  `nudge`, `outcome`, `created_at`.
- Settings besides the three above: `inner_child_cursor` (the last turn read, in
  ms) and `inner_child_drift_channel`.
- Answer with a small Block Kit table (id, severity, title, a link to the source
  thread built from the workspace URL, the channel id and `p<ts without the dot>`).

## The learning harvest

The bot can review its own recent conversations and **propose** what is worth
keeping, the way a self-reviewing agent saves a fact or turns a solved procedure
into a skill, but nothing is ever saved until the owner presses Approve. Off by
default: `harvest on` (the `learning_harvest` setting) starts it, `harvest off`
stops it, `harvest` shows whether it is on, how many proposals it raised in the
last day and how many skill drafts wait. Changing it needs `settings:manage`; the
status is open to everyone. `harvest on` moves the cursor to now, so what was
said while it was off is never read; a cursor left unmoved (a quiet workspace) is read from at most 6 hours back, never further.

Every 30 minutes, once at least 6 turns people wrote have ended since the cursor,
one small-model call (`claude-haiku-4-5-20251001`; the `learning_harvest_model`
setting changes it) reads the batch and may propose:

- **A durable fact the people settled.** It goes through the ordinary learnings
  path (see `learn`): stored pending, never injected, put to the owner with
  Approve / Reject, deduped against every learning ever asked (active, pending
  or rejected) and against the adapter's notes. A fact about one channel is
  scoped to it.
- **A skill.** A multi-step procedure that was solved and is likely to recur, or
  a correction to an existing skill. The owner gets the draft in a DM with
  Approve / Reject: a new skill whole, a change as a diff. Approve writes it into
  the adapter's skills the way a hand edit does (a revision `adapter revert`
  can undo; refused if the skill changed since the draft); Reject is remembered
  by skill name, so neither that draft nor a reworded one is raised again.

What keeps it safe is checked in code, not asked of the model:

- **Only what people typed is read.** The turn log records, from the inbound
  message's own flags (never the text), whether a person typed a turn; a nudge,
  a loop, a watch or background hand-back, an unprompted turn, an
  auto-continue and a turn built from a GitHub issue or PR body are never reviewed, and neither are failed turns. Every proposal
  must cite a turn and quote words from that person's message, verified against
  it, and the quote is shown in the owner's notice. What is guaranteed is that
  the citation is real, not that the proposal follows from it: a person who asks
  the bot to read a page can still have a page-injected suggestion reach the
  owner's approval, which is exactly why the owner decides, with the quote and
  the source thread in front of them. Text the bot read is shown to the model
  only as the bot's answer, labelled as context.
- **Private stays private.** Only public channels are reviewed. A private
  channel, a DM, a group DM or a channel Slack will not describe is never sent to
  the model, so its words cannot end up in a proposal that loads in another
  channel (one call holds many turns, and a proposal citing a public turn could
  otherwise carry private content). A fact is channel-scoped unless the model
  says it holds everywhere; a skill is from a public source by construction.
- **No secrets or personal data.** A proposal with a token, key, password, email,
  phone number or Slack id is dropped.
- **Bounded.** At most 4 proposals a day (facts and skill drafts together), 2 per
  batch, 3 skill drafts waiting at once; the same proposal is never asked twice.
  A skill draft is at most 2000 characters (or a diff that size) so what the
  owner reads is all of what they approve, and it may not set how a skill runs
  (`model`, `worker`, `run`).
- **Decided in code.** The buttons (`jv:harvest:`) are handled by their own
  listener, never a model turn, honoured only from the owner on the untouched
  message they were posted with.

## Staying online

Socket Mode fails in a way that looks like health from every angle: the process
stays up, the supervisor reports it running, the dashboard answers, and the logs
go quiet - which is indistinguishable from a quiet afternoon. Twice that has
been a multi-hour outage nobody could see, because `KeepAlive` only revives a
process that has actually **exited**.

So the connection watches itself. If the socket is not connected and has not
come back within three minutes - including a client stuck reconnecting forever,
which is what both outages actually were - the process exits and the supervisor
starts a fresh one. A blip that heals in seconds is left alone.

`GET /health` reports whether the bot can **hear Slack**, not whether it is
running:

```json
{ "ok": false, "slack": "NOT listening - reconnecting for 14m", "state": "reconnecting" }
```

It answers `503` when deaf, so an uptime check sees an outage instead of a
process that happens to be alive.

### Releases and the way back

A restart after a merged change is built **outside the live checkout**: HEAD is
exported to `~/.jarvis/releases/<sha>`, typechecked, tested and bundled there
(`bin/jarvis-restart.sh` still refuses on red, still drains, and now runs detached: read its log), and only then
does the supervisor's `current` link move. After the start the supervisor waits
for `GET /health` to say `ok: true`; a release that does not come up in
`RELEASE_HEALTH_TIMEOUT_S` (180) or exits first is undone by itself and the last
known good one runs again. By hand, when the bot is too broken to help:

```bash
~/.jarvis/releases/bin/jarvis-release.sh status
~/.jarvis/releases/bin/jarvis-release.sh rollback        # last known good, restarts at once
```

It needs only bash and `launchctl`. Installing the supervisor is a one-time
manual step (the LaunchAgent lives outside the repo): `docs/releases.md`.

## Stuck work

Every 15 minutes, outside any turn, the bot looks for work that died without
saying so: Orca tasks still `dispatched` whose worker is gone (its terminal
exited, it settled without reporting, or Orca no longer knows the dispatch),
and open PRs on its own repo with no commit, comment or review for 30 minutes
that are not simply waiting on a person (an approved PR, or one ready for review
with every check green, is the reviewer's to move, so it is not reported).
It DMs the owner (`OWNER_SLACK_ID`) one short message listing what is new, each
with the Slack thread that started it (recorded when the bot opens the PR), and does not repeat an item for 4
hours - a restart does not reset that. When Orca or `gh` cannot be asked it
says nothing rather than claim all is well; `mindful` shows the same lists on
demand, with a "could not check" line when that happens.

A task is closed rather than reported when its work was in fact done: the worker
succeeded (not died, failed, stopped or waiting on a question) and the Slack
thread that started it holds a message from the bot itself posted after the
worker ended. The task is then set `completed` with the result
"auto-closed: worker succeeded and the thread has a report after it ended", and
`mindful` adds one quiet line, "auto-closed N reported tasks". A person's reply,
a bot post from before the worker ended, no linked thread or a Slack read that
fails never closes anything: the task stays in the list.

## Stale promises

A turn sometimes ends with "next I will update the post" (or "việc tiếp theo là
...", "xong em gửi ...") without setting a watch, a reminder or a worker, so
nothing is left to do it and the thread goes quiet until someone prods it. Every
15 minutes, outside any turn, the bot looks at the threads it spoke in during the
last 24 hours. A thread counts as a stale promise when the newest message is the
bot's own and is over 30 minutes old, no turn, watch, reminder or live
Orca worker is attached to the thread, and that message really promises more work
(a cheap English + Vietnamese check, then one yes/no question to the small model;
a question to the person, an offer or a finished answer is not a promise). The
bot then steers that thread's own session once, the same internal turn `tell`
uses: do the work now, set a watch, or end with `NO_REPLY` if nothing is pending.
The sweep itself posts nothing to Slack and nobody is DMed. A message is nudged at
most once, even across restarts, a thread is nudged again only after a person has
spoken in it, and at most 3 threads are nudged per sweep.
`STALE_PROMISE_INTERVAL_MS=0` turns it off.

## How the brain runs a command

The brain can run the bot's own commands for whoever it is talking to (and its internal ones, like `journey`, `bug-report` and `unblock`, which nobody else may run). It never
names the actor - the bot mints a one-turn **ticket** bound to the current
speaker, and the command runs as them.

The ticket lives in the spawned CLI's **environment**, not its prompt. That is
not a detail: a thread holds one long-lived session, so every system prompt it
was ever handed is still in its context. A ticket printed there is one the model
will eventually retype from memory - expired by then, since tickets have a TTL,
a use count, end with their turn, and die with a restart. When that happens every command in the
thread comes back `that ticket is not valid any more` (or `that ticket belonged to a turn that has already ended`) and nothing said inside
the conversation can fix it.

It also closed a worse door. A remembered ticket belonged to whoever was
speaking when it was issued, so reusing one would have run a command as somebody
else - exactly the escalation the ticket exists to prevent.

A process environment cannot be stale: it was set when the turn began.

**What the thread sees.** A command a person types shows its output in the
thread. A command the brain runs on its own (checking `mindful`, a status) is
hidden: the output goes back to the brain only and nothing is posted. When the
person directly asked for the command ("bomb that message"), the brain runs it as
`jarvis-run.sh <endpoint> --show <command>` and it shows like a typed one.
The bridge refuses `quick-review` outright, whoever asked: that command runs only from a person's own message. Commands that post by themselves outside this bridge (pickers, GitHub reviews)
are not affected.

## Secrets and turns

A turn is a `claude -p` process whose shell a model drives while it reads text
nobody vetted: messages, web pages, files. Anything in that process's
environment is one `env` or one `curl` away from leaving the host, and the bot
used to hand every turn a copy of its own environment - `SLACK_BOT_TOKEN`
included - and tell it to `curl` Slack with it.

**The environment.** A turn gets the bot's environment minus every
credential-shaped variable: any name with a `TOKEN`, `SECRET`, `PASSWORD`,
`API_KEY`, `ACCESS_KEY`, `PRIVATE_KEY` or `CREDENTIAL` word in it, a password glued to a
prefix (`PGPASSWORD`), or a `_KEY`, `_PAT`, `_PWD` or `_AUTH` ending. That is a rule
by name, so a `*_TOKEN` you add to `.env` later is withheld without a code
change. Two things stay: `CLAUDE_CODE_OAUTH_TOKEN` (the CLI cannot authenticate
without it) and whatever you list in `TURN_ENV_PASSTHROUGH`. The boot log says
how many variables were withheld and their **names**, never their values.

Withheld from every turn: `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`,
`ANTHROPIC_API_KEY`, `GITHUB_APP_WEBHOOK_SECRET`, and the variables that only
name where a secret lives (`TOKEN_KEY_PATH`, `TOKEN_DATABASE_PATH`,
`GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_APP_WEBHOOK_SECRET_PATH`, ...), plus any
other credential-shaped variable in the environment the bot was started with.
If `LLM_PROVIDER=claude-cli` is authenticated by `ANTHROPIC_API_KEY` instead of
the recommended `CLAUDE_CODE_OAUTH_TOKEN`, add it to `TURN_ENV_PASSTHROUGH`.

**Slack.** A turn calls Slack through `bin/slack-api.sh <method> key=value...`.
The helper presents `JARVIS_SLACK_TICKET`, a ticket minted for that one process
when it starts and revoked when it exits, to the bot's loopback endpoint
(`POST /api/slack/proxy`). The bot checks the ticket, checks the method against
an allowlist and calls Slack with the token it holds; Slack's own answer comes
back unchanged. The ticket names no person and carries no role, only whether the turn is the owner's: it cannot run a
command or act on GitHub, and a command ticket cannot call Slack.

| | methods |
|---|---|
| read, any channel | `conversations.history`, `conversations.replies`, `conversations.info`, `conversations.list` (public channels), `conversations.join` (public channels), `users.info`, `usergroups.list` |
| write, only the channel the turn runs in (any turn but the owner's) | `chat.postMessage`, `chat.update`, `reactions.add`, `files.getUploadURLExternal`, `files.completeUploadExternal`, `assistant.threads.setTitle` |
| write, owner's turn, any channel | every channel-scoped write above except `chat.update` (`chat.postMessage`, `reactions.add`, `files.completeUploadExternal`, `assistant.threads.setTitle`, and the owner's added writes by their own channel parameter; `channels` still refused, no thread_ts means the top level there; each is logged with method and target channel), `chat.update` on a message the bot itself wrote (the bot reads it first and refuses any other author's) |
| added by the owner | whatever `slack-methods` has added (a read, or a write locked to the turn's channel like the built-in writes, except in the owner's turn); stored in the `slack_extra_methods` setting, the built-in rows above cannot be removed |
| files | a private file is `bin/slack-file.sh`, through `POST /api/slack/file`: Slack file urls only, and the token never follows a redirect off Slack |

A `chat.postMessage`, `files.completeUploadExternal` or `assistant.threads.setTitle` from a turn that runs in a
thread and names no `thread_ts` is filled in with that thread; pass `thread_ts=none`
for a deliberate top-level post (the bot removes it before calling Slack; `assistant.threads.setTitle` refuses it with a 400, a title needs a thread), and an
explicit `thread_ts` is used as given.

To allow another Web API method without a code change, the owner runs `X/jv slack-methods add <method> read|write [channelParam]`
(for example `add conversations.setTopic write`; `list` and `remove <method>` manage it). Only a line the owner types changes the list: it is refused when Jarvis runs it for a turn, so a turn cannot widen its own access. The name must look like `family.method`, and
`auth.*`, `admin.*`, `apps.*`, `oauth.*`, `tooling.*` and `openid.*` are refused. The bot's token also needs the method's Slack scope
(`conversations.setTopic` / `setPurpose` need `channels:manage`, and `groups:write` for private channels).

Anything else is refused (`method_not_allowed`), a write to another channel is
`channel_not_allowed`, and a missing, revoked or expired ticket is refused before
anything else. `slack-read.sh`, `slack-react.sh`, `slack-file.sh` and
`slack-upload.sh` are built on the same helper, so a sandboxed role has no more
power than before (reacting and uploading now only work in the turn's own channel). A watch predicate and a loop script are admin-written shell
that runs **as the bot**, so they keep the bot's own environment; `watch reply`
gets a read-only ticket for the length of each check. A script loop the owner
approved with write targets (`--to <#channel>`, shown on the approval DM) gets a
ticket that may also post new top-level messages into exactly those channels:
no threads, edits, reactions, uploads or `@channel`/`@here`, at most 20 posts a run.

**What this does not do.** It takes the token out of the turn's environment.
Reads are not channel-scoped, so a turn in a public channel can still read a
private conversation the bot is in and write it into that channel (the token
allowed the same before). A full-access turn is still the host user: it can read `.env` and the token files
off disk, and the dashboard secret with them (the admin routes such as `/api/slack/post`
answer 401 without it, so a process that cannot read the file cannot act as the bot in
any channel; one that can, can). What a full-access turn may read and call is a
separate decision.

## Seatbelt

> **Not switched on yet.** The final review (round 5) confirmed five holes. A-D (Claude's shell snapshots, other repos under `~/Workspaces`, stray home dot-files and `.env` files, shared package caches) are closed by this change. E (the dashboard's other endpoints had no authentication) is closed by the dashboard secret (see [Dashboard](#dashboard)): all five are closed. It stays off by default and changes nothing until you switch it on. The list is in `CLAUDE.md`, the "Seatbelt" entry.

Every turn, every Orca worker and the bot are one macOS user, so a worker's shell could read the GitHub App key and run `gh auth token`. The seatbelt takes those credentials out of reach of anything the bot or Orca *starts*, with no second user and no sudo. It is **off by default**: until you switch it on, nothing changes.

What runs under it is cut off from the keychain, `~/.config/gh`, `~/.config/jarvis` (a worker keeps only its own ticket file), `~/.ssh` and the ssh agent, the cloud credential folders, the Orca runtime token, the bot's `.env` and databases, and from starting anything outside it (`launchctl`, `open`, `osascript`, cron, `at`). It cannot write shell startup files, LaunchAgents, Claude's settings, Orca's profiles or the checkout's `bin/` and hooks. Its `gh`, `orca` and `git` push credential are shims that ask the bot over loopback with the caller's ticket; the bot decides (merge is never available to a worker) and runs the real command.

**Switch it on** (owner, once):

1. `claude setup-token`, then `umask 077; pbpaste > ~/.config/jarvis/sandbox-claude-token` (Claude Code's own login lives in the keychain, which the sandbox denies).
2. In Orca: Settings, Agents, `claude`, command override: `<checkout>/bin/sandboxed-claude.sh`. This is what wraps every Orca worker, including one a worker starts itself.
3. In `.env`: `SEATBELT=on`. Restart the bot.
4. A reviewer or verifier posts with a ticket that carries `comment` (a proxied review is a comment; approvals are not available inside).
5. Run `bin/sandbox-selftest.sh` (macOS) to see every escape refused, A-D included. Switch off: `SEATBELT=off` and clear the Orca override.

**What is left for you before switching on:** follow the Dashboard section's owner steps for the admin secret (hole E is closed in code); do steps 1-3; run `bin/sandboxed-claude.sh -p hi` once with the token file in place (a turn through the OAuth token has not been run end to end; the first run also creates Claude's own config folder, `<worker home>/sandbox-claude/<caller>` (one per caller; a worker cannot touch another's or the bot's), so your own `~/.claude` instructions and permissions are copied in, never shared); if workers cut worktrees in other repos, put those checkouts in `JARVIS_SANDBOX_WRITE_REPOS` (colon separated) in the Orca override command, e.g. `JARVIS_SANDBOX_WRITE_REPOS=$HOME/Workspaces/app <checkout>/bin/sandboxed-claude.sh`; expect a cold package cache per worker.

Inside, the home folder is closed by default (reads and writes) with an allowlist: `~/Workspaces` can be read (minus `.env*`) but written only in the caller's own worktree and `<checkout>/.claude/worktrees`, your `~/.claude` can not be written and is read only for `CLAUDE.md`, `skills`, `commands` and `agents` (Claude gets its own config folder), only a short list of dot-files can be read, and package caches (bun, npm/npx, playwright, corepack, pip, XDG) are a fresh folder per worker; `ps` cannot run; ssh remotes and `gh auth token` do not work, so push over https with a `push` ticket. Before you rely on it, run `bin/sandboxed-claude.sh -p hi` once with the token file in place: a turn through the OAuth token was not exercised end to end here. Limits, honestly: outside the checkout and the home's dot-entries the profile is a denylist, so a folder outside the home that is not named stays writable; gh writes through the proxy are authored by the host's gh login (use `bin/github-app.sh` for the app's name); git metadata of a worker's own worktree stays writable, and a repointed config runs code in the next unsandboxed git there (`core.fsmonitor`, filters, pager, `core.sshCommand`: run none in a worktree a worker used); a wrapped worker's agent-hook status reports no longer reach Orca; the dashboard's admin endpoints need a secret the sandbox cannot read (loopback stays reachable, the proxy needs it; the ticket routes stay open to a live ticket, by design); a push-grant ticket's token is held inside; `git push -u` cannot write the shared `.git/config` (push with an explicit branch); a process outside the sandbox (your own terminal, the host's `gh` login) still holds the credentials;  owner turns lose the claude.ai connectors and desktop control while it is on. The real fix is a separate macOS user for the keys (not built here).

## Container sandbox

A turn is a model driven by untrusted text, and its shell runs as the same macOS user as the bot. With `TURN_SANDBOX=container` every turn that is **not the owner's** runs in its own lightweight VM instead ([Apple `container`](https://github.com/apple/container), macOS 26, each container is its own VM, about a second to start): it sees only what is mounted, holds only the bot's Claude login and two tickets, has no internet, and reaches the bot only through a small broker. **Off by default**: until you switch it on nothing changes, and the owner's turns never change (they keep full access on the host). The seatbelt above stays the host-side layer for workers that need macOS.

**Switch it on** (owner, once):

1. `brew install container`, then `container system start`.
2. `bin/container-build.sh` builds and pins the image `jarvis-turn:1` (claude CLI, bun, git, ripgrep, jq, python3; no credential; about a minute, internet only while building). It does not use `container build` (that needs Rosetta); it sets up a base container and commits it.
3. The turn's Claude login must work as `CLAUDE_CODE_OAUTH_TOKEN` (the same login the bot already uses for non-owner turns, see "Your own Claude token"): the keychain login cannot go into a VM.
4. **Precondition**: no other host service may listen on all interfaces, because a VM can reach those (loopback ones are safe). Check `lsof -nP -iTCP -sTCP:LISTEN | grep '\*:'`: on a Mac with Orca running it lists Orca's own listener, so bind it to loopback, add a `pf` rule on the bridge, or do not switch this on. Also: non-owner sessions that started on the host cannot `--resume` inside the container.
5. In `.env`: `TURN_SANDBOX=container` (settings in `.env.example`). Restart the bot. The log says `[turn-sandbox] container: ... broker http://<gateway>:2010`; if the container service is down the log says so and non-owner turns fail (they never run on the host instead).
6. Run `bin/container-selftest.sh` (macOS, with the image): it starts real VMs and prints, from inside, that the home, other repos, `.env`, keychain and ssh are absent, that the internet is unreachable, that the broker serves its hooks (a ticketed `gh` and Slack call reach the bot) and refuses the admin endpoints, and the start time.

What changes for a non-owner turn: it works in its own folder (and a git worktree of the bot's own checkout, with its `.git` and metadata mounted read-only), reaches GitHub and Orca through the `gh` and `orca` shims and Slack through the Slack helpers, all via the broker with its ticket. What it loses: MCP servers, `WebFetch` of arbitrary URLs, Slack file upload, `git push`/`fetch` and in-container commits, the host browser and desktop control. The dashboard's admin endpoints and its shared secret never reach it. Limits, measured and listed in [SECURITY.md](SECURITY.md): a host service bound to all interfaces is reachable from the VM (loopback ones are not), there is no per-destination egress filter, and anything that escapes the VM is back on the host. Switch off: `TURN_SANDBOX=off`.

### Trying the sandbox yourself: the playground (owner only)

The owner's turns are never contained, so `//bot playground` lets the owner see what a contained turn sees:

- `//bot playground on [--ttl 2h] [--as <role>]` marks **the thread it is run in** as a playground for a limited time (default 2h, at most 8h, kept in the bot's database so a restart does not end it). While it is on, the owner's turns in that thread run in the container exactly as a non-owner's would: same mounts, environment and broker, no MCP server, no host tool. The turn's context says so in one line, so the model does not claim host abilities.
- `//bot playground off` ends it, and so does the time running out. `//bot playground status` shows the thread, role and expiry (and any other live playground). `//bot playground help` prints the same summary.
- **The turn acts as a reduced role, not as the owner.** Default: the lowest-ranked role (the ordinary member, `pal` as seeded); `--as <role>` picks another existing one. Never the owner, the admin role, a role with full access or one that can start Orca workers. Why: the turn's run ticket is what the broker honours for `gh`, `orca` and the command bridge. A contained turn holding an owner ticket could still drive owner commands (roles, restart, workers, the GitHub App) from inside the box, which defeats the point of containing it. In a playground the ticket carries the reduced role everywhere the bot redeems it, carries no owner bit, and its commands run under an id no owner check matches.
- It needs `TURN_SANDBOX=container` and the container service up: otherwise `on` refuses with the reason. A playground turn that would not land in the container (the mode was switched off later, a host-login spawn) is refused too, it never runs on the host as if it were contained.
- A contained turn's own bridged commands are an allowlist (`help`, `ping`, `whoami`, `ask`, `btw`, `ticket`, `investigate`, `claim`, `unblock`, `journey`, `bug-report`); anything else is refused with one line, and `--as` refuses a role that holds a command grant beyond what the executer role holds (the pal role's when there is no executer role). A link in `tell`, `reply`, `brief` or `mindful` is resolved to its thread's root first (refused if Slack cannot say and a playground is live in that channel).
- Only the owner's own turns in the marked thread change (every model a command you type there starts, such as `ask`, `btw` or the errands, runs contained as the playground role too, and one that needs the host login is refused; commands that start no model run as you; a `quick-review` is refused there because it would run on the host; a contained turn cannot set a watch or a reminder (not on its allowlist); what does run as you later, on the host, is a turn the bot starts under your identity once the playground has ended or expired, such as a watch you set yourself or the stale-promise sweep nudging a session that read playground content): other people there are judged as themselves, and every other thread is untouched.

## Stopping a turn

A chat turn can run for the better part of an hour, so there is a way to end one
that is going the wrong way instead of waiting it out.

Send anything while a turn is running and the thread says nothing: the message
queues silently and runs when its turn comes. There is no "still working on ...
yours is next" notice. To end the running turn, press Slack's own stop button on
the session, or use `//bot stop`. Both follow one rule: your own turn, or an admin
or the owner for someone else's. Anyone else's press is ignored (they get a
private notice) and the turn keeps going.

`//bot stop` ends the turn from a thread without needing a new message: a turn
going wrong while you have nothing to add.
It also ends the background agents the thread's turns started outside their
own process - `claude --bg` sessions and Orca workers, from this turn or an
earlier one - and says what it stopped ("stopped the turn, and 1 background
agent it started"). They are found from the thread's tool log (the launch
command and the id it printed) and stopped with `claude stop` /
`orca orchestration worker-stop`, never by killing processes, so nobody
else's session is touched. Background agents started with the Agent tool run
inside the turn and end with it.

Your own turn is yours to stop. Stopping someone else's takes an admin, because
a turn is their work. A button that
outlived its run says so rather than failing: it sat in the channel while the
work finished on its own.

A stopped turn is **not** reported as a failure. It is killed the same way a
timeout kills one, so without care it would come back as "ran past my time
limit"; whoever stopped it already knows, and the thread has been told.

## Orca workers' questions

An owner turn that starts an Orca worker (`orca orchestration worker-start`; no other role may) is that
worker's coordinator, through the bot's own Orca terminal - a bare shell, so
nobody would see a question the worker asks, and it would wait forever. The
bot links every worker to the Slack thread whose turn started it (a chat
turn; a GitHub App turn has no thread and is not linked), reads each such
Run's mailbox every 30 seconds, and puts any question still waiting to that
thread as a turn opening with `[orca question]`. The turn answers it with
`orca orchestration reply` (its text says whether the bot's terminal handle is really in the turn's env, and names the `--from` fallback; with a handle it says to send the reply exactly once and never repeat one that returned a messageId) from what the thread knows, or picks the safe
option and says so; it never waits on the thread. Each question is delivered
once, a delivery a restart cut is retried while the question is still open,
and an answered question or a finished worker gets no turn.

## What an Orca worker cost

Orca keeps no tokens, cost or session id for a worker, so the bot reads them
from the worker's own Claude Code transcript: `worker-read --source
transcript` gives one of its message ids, and that id is the `uuid` of a line
in `~/.claude/projects/<worker folder>/<session>.jsonl` (`$CLAUDE_CONFIG_DIR`
moves the root). The session and its subagents' transcripts are summed, each
API message once, and priced per model at list price (input, output, 5-minute
and 1-hour cache writes and cache reads apart; the one price table is
`MODEL_PRICES` in `src/domain/workerUsage.ts`). When a `watch worker` fires on
a worker that finished or died, the hand-back says what it used and the turn
says it in the thread; the figure is stored in `orca_worker_usage`.
`worker-cost <ctx_...>` answers later (from the stored figure once Orca has
forgotten the dispatch), and `worker-cost <run_...>` totals a Run. Nobody is
invoiced this on a subscription; it is what the work would cost at API prices.

## Followed threads: wait, then ask a cheap model

The bot answers untagged messages in a thread it follows (one it started, or one
somebody pointed it at with `follow`). It used to run a full main-model turn for
each message and let that turn decide to stay quiet, which is the expensive way
to say nothing, and replies burst when people sent several lines in a row. Now
those messages wait in a short per-thread buffer first:

1. Every new message in the thread resets a quiet window (default 25s). A hard cap
   counted from the first buffered message (default 90s) means a busy thread is
   never held for ever.
2. When the window ends, a cheap model (the `pal` model, Haiku by default, no tools)
   reads the batch plus the few messages before it and answers `reply`, `skip` or
   `wait`, with a short reason. `wait` buys one more quiet window, still under the
   cap; at the cap `wait` counts as `reply`. When unsure it answers `reply`, and an
   error, a timeout or an answer that cannot be read is a `reply` too.
3. Only `reply` runs the main turn, once, with every buffered message in order and
   who wrote each.

Never held, and handled exactly as before: tagged messages, DMs, threads that are
just the bot and one person, command lines (`//bot ...`) and spoken review
requests (those are only ever a tag: an untagged reply is never one). A message from somebody off the allowlist is not buffered either. A
one-on-one thread is recognised from the thread itself (the bot has written and
exactly one human has), not from why it is followed: it is followed for good from
its second message on, which makes its route read "asked", and it must still never
wait.

A message that is not held is answered at once, and takes over whatever the thread
had buffered only when it will itself run a chat turn for an allowed user (allowed,
not a command line, has text beyond the tag): that turn reads the buffered messages
in its thread context, so the pending batch is dropped and its inbox rows settle,
and it cannot fire later into a second, out-of-order answer. A message from
somebody off the allowlist (untagged, or an @-mention that becomes an access
request) and a command line answer none of the buffered messages, so they leave the
batch alone to fire on its own. Past the hard cap the gate never loops: a newer
message arriving while the model reads does not restart the window. Any answer
except `skip` replies with the whole current batch; a `skip` settles only the
messages the gate actually read (they were skipped) and carries the unseen ones
into a fresh batch with a new cap, so a skip never swallows a message the model
did not see and a busy thread cannot hold its rows open for ever. The batch runs as its least-privileged author (role, tools and access), so a
lower-role request plus a higher-role "+1" in the same window never runs on the
higher role's tools. A turn that fails marks its rows failed, not done.

A restart does not lose the buffer: a message's inbox row stays open until its
batch is answered or skipped, so after a restart the row is redelivered and the
message is buffered again.

**Settings** (the `settings` table, edited like `follow_own_threads`; read per
message, so a change needs no restart):

| key | default | meaning |
| --- | --- | --- |
| `follow_gate` | on | `off` goes back to one main turn per message |
| `follow_debounce_seconds` | `25` | quiet time after the latest message before the batch is judged |
| `follow_debounce_max_seconds` | `90` | longest a batch is held, from its first message (at most 600) |

Not a number, or not above zero, means the default; the cap is never shorter than the
quiet window. The gate uses the model for the `pal` role (`CLAUDE_MODEL_PAL`, or
`model:pal`), see [Model per role](#model-per-role-and-per-channel).

**Tuning.** Every decision logs one line, including `skip`, so you can see what the
gate is keeping quiet about:

```
follow gate channel=C0123 thread=1731.0001 batch=3 verdict=skip: people are talking among themselves
```

A line for a window that was extended, a verdict that was superseded by a newer
message, or a gate that timed out says so in parentheses. If it skips things it
should have answered, read the reasons first (the prompt is `gateSystem` in
`src/domain/followGate.ts`), or set `follow_gate=off` while you decide. If replies
come too late, lower `follow_debounce_seconds`.

## Muting a thread

`//bot mute` (in the thread, or `//bot mute <thread link>`) turns the bot off for
that one thread: it answers nobody there, even when tagged. A message from a person
is dropped at the door, before any turn or session starts, so it costs no tokens and
gets no reply, no reaction and no "working" placeholder. This holds for channel
threads, a DM thread's replies and an untagged reply it would otherwise follow.
`//bot mute list` shows the muted threads; `//bot mute off` lifts it.

- Known commands still run in a muted thread (`//bot mute off`, with a leading tag
  or the legacy `!status`), which is how `mute off` works from inside it.
  Everything else a person writes is ignored, an unknown command included.
- A mute outranks a `follow`: the follow stays saved but is suppressed while the
  thread is muted, and comes back with `mute off`. `follow list` and `mute list`
  both say so.
- It is about people's messages. Work the bot already has bound to the thread keeps
  running and may still post there: a watch handing the thread back, a loop, and a tell.
- Same role level as `follow` (executer and up). Stored in `muted_threads`
  (`db/muteRepo.ts`), checked in memory.

## One turn at a time

A thread's turns run one after another, never beside each other. Two messages a
few minutes apart used to spawn two independent runs that each did the whole
task: two branches, two implementations, two pull requests, neither aware of the
other.

It is also what the session model requires - a thread holds one CLI session, and
two `--resume` processes on one session id are two conversations overwriting
each other's history. Queued this way, the second message runs with the first's
result already in the session, which is what makes a follow-up mean "and the
rest" rather than "again, from scratch".

Commands are deliberately not queued: a review is its own process with its own
session, and holding one behind a long chat turn would make it look dead.

### Messages queued behind a turn are answered together

Send a, then b, c, d, e while a runs, and b..e do not take four turns of their own:
they wait as one group, and when a ends - finished, failed or stopped - they run
as ONE turn with one reply. The turn reads them from the thread, so each keeps its
author, timestamp, attachments and links, and is told these were several messages
sent while it was busy. The newest message carries the turn (its stream and
reply); the others settle when it ends and post nothing (their inbox rows stay open until then, so a restart that cuts the turn re-delivers each of them).

Only a person's own typed messages from the same author merge. Every turn the bot
starts itself (a watch hand-back, a worker's question, a loop, a nudge)
keeps its own turn and is a barrier the groups do not merge
across: each carries its own instruction, and a turn runs under one person's role
and budget. Messages that arrive while the combined turn runs form the next group.

Stop ends only the running turn, so waiting messages are never dropped by it:
after a stop they start at once as one turn. With nothing running (only messages
queued behind a bot-started turn) there is nothing to stop, and `stop` says how
many are waiting.

## One session per thread

A Slack thread is one conversation, so it gets **one Claude Code CLI session**.
The first message in a thread opens it (`--session-id`), every later one resumes
it (`--resume`), and the model keeps its context, its reasoning and its files
between turns instead of starting cold and being handed a transcript each time.

A resumed turn is given only what it has not seen: everything said in the thread
since its last turn, including messages the bot was not addressed in. The bot's
own SQLite memory still records every turn - it is the fallback when a session
is gone, and what the dashboard reads.

Sessions are keyed by **thread and access tier**, not thread alone. Full-access
(`tools:full-access`, the owner as seeded) and sandboxed roles run the CLI in different
working directories, and the CLI files a session under the directory it ran in -
so they could not share one in any case, and sharing would hand a sandboxed user
whatever a full-access session had read.

A session that will not resume is not an error anyone sees: the CLI prunes its
own history and a committed database outlives the machine it was written on, so
`No conversation found with session ID` means "start a fresh one and read the
thread back in", silently. A genuine failure still surfaces.

A resume is never sent an empty prompt: the CLI reads that as "continue the
deferred tool call" and exits 1 with `No deferred tool marker found in the
resumed session`. When the thread holds nothing new for the session (a watch
hand-back, say) the turn's own text is sent, and if the CLI still refuses with
that error the same session is resumed once more plainly with that text. A watch
hand-back that cannot start says one short line in the thread; the full error
stays in the log.

```
//bot session          what this thread is on
//bot session reset    drop it; the next message starts fresh
//bot session off      admins: back to a cold call per turn
//bot session on       admins: back on
```

## Calling it from GitHub

A GitHub App lets people call the bot where the work is. Mention it in an
issue or PR comment, a review comment or a submitted review
(`@<slug> why does this fail?`), or add the `jarvis` label to an issue
or PR. It puts 👀 on the comment, posts the request into a Slack channel
(`github-app channel #channel`, else the review inbox channel) and runs a turn
in that post's thread **as the person who called**, matched like the review
inbox does (`review-inbox link <github-login>`, else exactly one display-name
match), so their role applies and the turn runs on the bot's credential. Someone it cannot
place gets one comment explaining how to link, and nothing runs.

**A mention that asks for a review on a PR, the label on a PR, or a review
requested from the app is not that kind of call**: it starts a review, see
[Reviews that start by themselves](#reviews-that-start-by-themselves). (GitHub
does not let a PR request a review from an App's bot - the reviewers API refuses
it - so in practice the mention and the label are the two ways in; if a
`pull_request.review_requested` event with the app as the reviewer does arrive it
is handled the same.) Subscribe the app to `pull_request`, `issue_comment`,
`pull_request_review` and `pull_request_review_comment` events, with pull
requests and issues read & write and contents read.

The turn posts its answer back on the issue/PR, as the app, through
`bin/github-app-comment.sh <owner/repo> <number> <body-file>` -> loopback
`/api/github-app/comment`. The request carries the turn's ticket, and the bot
only posts to the issue that turn's thread was opened for. If the turn ends
without posting, its reply is posted for it.

For anything wider, a turn can act as the app on any repository it is installed on
(`acme`, `cute-me-on-repos`, ...) when the person it runs as holds the action's grant
(`github:<action>`, one per action below: `git` and `push` are separate grants, and `push`
must use the `push` subcommand). As seeded that is the **admin and the owner** (all twelve), and the **executer** for `git` (commit as the app, **identity only, no token**: a role gets the installation token only when it also holds `github:push`), `pr-create`, `pr-edit`, `comment`, `labels-add` and `reviewers-request` - never push, review, merge or close. The owner
grants any of them to another role (`role grant executer github:pr-create github:comment`)
with no code change:

```
bin/github-app.sh pr-create <owner/repo> --head <branch> --base <branch> --title <t> --body-file <f> [--draft]
bin/github-app.sh comment <owner/repo> <n> <body-file>
bin/github-app.sh review <owner/repo> <n> REQUEST_CHANGES|COMMENT <body-file>
bin/github-app.sh review <owner/repo> <n> APPROVE           # an approval has no body
bin/github-app.sh pr-edit <owner/repo> <n> [--title <t>] [--body-file <f>]
bin/github-app.sh pr-close|pr-reopen <owner/repo> <n>
bin/github-app.sh pr-merge <owner/repo> <n> [--method merge|squash|rebase]
bin/github-app.sh merge-gate <owner/repo> <n> --sha <40-hex head>   # the bot decides; see "Who merges"
bin/github-app.sh labels-add|labels-remove <owner/repo> <n> <label>...
bin/github-app.sh reviewers-request <owner/repo> <n> <login|team:slug>...
bin/github-app.sh git <owner/repo> <local-repo-dir> -- <git args>...
bin/github-app.sh push <owner/repo> <local-repo-dir> <branch> [--force-with-lease]
```

`git` runs `git -C <dir> <args>` **as the app**: commits and cherry-picks are
committed by `<slug>[bot]` (`<id>+<slug>[bot]@users.noreply.github.com`,
no GPG signing; the id is looked up once with `GET /users/<slug>[bot]`), and
anything that talks to github.com (fetch, pull, push, ls-remote; an ssh remote
is read as https) carries a fresh installation token. `push` pushes one branch
to the remote of `<dir>` that points at `<owner/repo>`. The token is a one-shot
credential: the bot hands it back for the `git-auth` action (same ticket, same
grant gate (an executer gets the identity with no token, so it can commit but not push), same command log row, no token in the log) and the helper puts
it in that one git process's environment as `http.extraheader` through
`GIT_CONFIG_*` - never in a remote url, `.git/config`, argv or any file. A
cherry-picked commit keeps its original author unless you pass `--reset-author`.

```
bin/github-app.sh git acme/acme-api ~/Workspaces/be -- commit -m "fix: x"
bin/github-app.sh push acme/acme-api ~/Workspaces/be fix/x
```

In the `acme` org, every PR is committed and opened as the app
(`git` + `push` + `pr-create` above); review comments and the merge are done as
`kai-at-acme`.

**Orca workers** outlive the turn that started them, and a turn's ticket ends
with its turn (3 hours at most), so a worker gets its own scoped one. In the turn (a role holding
`command:worker-ticket`, admin and owner as seeded, through the run helper; the command refuses anything that is not the
brain's own run bridge, so a typed line, a schedule, an errand or the menu never
mint one):

```
worker-ticket <owner/repo> pending [push|labels-add|reviewers-request|merge-gate ...] [--ttl 3h]   # always pr-create, comment, pr-edit, git-commit; named words ADD to them
worker-ticket <owner/repo> pending role:reviewer|verifier [--ttl 3h]   # a verdict ticket, see "Verdict identity"
worker-ticket bind <id> <ctx_...>      # after worker-start prints the dispatch id
worker-ticket revoke <id|ctx_...>
worker-ticket renew <id|ctx_...> [--ttl 3h]   # admin; also revives one that lapsed but was never revoked
```

The result holds `JARVIS_RUN_TICKET_FILE=<path>`, **never the token**: the token
is written once to a mode-0600 file in a 0700 folder
(`~/.config/jarvis/worker-tickets/<id>`) and the worker brief carries only the
path, to `export` before `bin/github-app.sh` (the helper reads the first line of
that file; the brain never reads, prints or posts it, and the file is deleted
when the ticket ends). Whenever `JARVIS_RUN_TICKET_FILE` is set the helpers use
that file and ignore `JARVIS_RUN_TICKET` (in a worker, its coordinator's turn
ticket); a set file they cannot read is exit 3, not a fall back to the variable. The ticket works for that one repo and those actions only
(always `pr-create`, `comment`, `pr-edit` and the app's commit identity, and any opt-in named on the mint - `push`, `labels-add`, `reviewers-request`, `merge-gate` - is added on top, never in place of them; never review, raw merge or close; `merge-gate` only when named on the mint, see [Who merges](#who-merges-one-principal-per-job)), cannot
run any command, is checked against the minting person's role on every call,
expires in 3 hours (max 6) and ends when the worker finishes or dies (the turn's
`watch worker`), on `worker-ticket revoke`, or at expiry. Tickets are rows in
`worker_tickets` (only the sha-256 of the token), so they survive a restart; a
sweep at boot and every 5 minutes ends the expired ones. No new setting.

**The worker finds the bot through its ticket file.** The file holds the token on
line 1 and the bot's loopback URL (`http://127.0.0.1:<DASHBOARD_PORT>`) on line 2,
because a worker's shell has no `DASHBOARD_PORT`. `bin/github-app.sh` and
`bin/github-app-comment.sh` use, in order: `GITHUB_APP_ACTION_URL` /
`GITHUB_APP_COMMENT_URL`, `DASHBOARD_PORT`, line 2 of `JARVIS_RUN_TICKET_FILE`,
then 2001. A ticket file written before this has one line and keeps that default.
Line 2 is followed only if it is `http://127.0.0.1:` plus digits and nothing else
(anything like `http://127.0.0.1:1@evil.example` is ignored, since the ticket is sent
there). A call the bot does not answer prints the endpoint it tried;
`GITHUB_APP_PRINT_ENDPOINT=1` prints it and exits without sending anything.

**Long workers renew.** A worker that outlasts its TTL extends its own live ticket
with `bin/github-app.sh ticket-renew <owner/repo> [--ttl 3h]` (default 3h, at most
6h per renewal; an expired ticket cannot renew itself). An admin can run
`worker-ticket renew <id|ctx_...>`, which also works on a ticket that lapsed but
was never revoked (its worker is still running): such a ticket keeps its token
file until the limit instead of being deleted at its expiry. Nothing lives past
24 hours from the bind however often it is renewed, and every renewal is
audited like a mint.

**Commits come as the app by default; pushing does not.** Every worker ticket
carries the app's commit identity (`git-commit`: name and email, an empty
token), so `bin/github-app.sh git <owner/repo> <dir> -- commit ...` works as the
app for any worker ticket (the helper runs git with that
identity and no credential, exactly like an executer). A worker pushes with the
org's own one-shot human credential (the `kai-at-acme` of the rule above; where
the app has Contents read-only it cannot push anyway). `push` (the same as
`git` / `git-auth`, the `git-auth` action) stays an explicit opt-in for an org
where the app has Contents write: only then does the ticket get a token. A
ticket row stored before this change keeps what it was minted with (one without
`git-commit` still cannot run `git`; one with `git-auth` still gets its token). Its token is minted
per ticket, never cached or shared, limited to that one repository and to
`metadata: read` plus `contents` at the level the installation itself holds
(asking for more than the installation has is a 422), so it cannot approve,
merge, label or comment on its own. It is revoked at GitHub
(`DELETE /installation/token`) when the ticket ends.

What is still not covered, said plainly: the held GitHub token lives in the
bot's memory, so after a bot restart the token minted before it can no longer be
revoked and runs out on its own (at most 1h from its mint, one repository,
contents/metadata only); a token the worker copied somewhere is only killed by
the events above, and `watch worker` polls every 30 seconds, so a worker that
dies is noticed up to that late; and the token file is protected by file mode and
by the tool policy (pal and executer may not `Read` `~/.config/jarvis/**`), not
by the OS: an Orca worker runs as the same host user as the bot, so any other
process of that user, or a turn that reaches a shell, can read it for as long as
the ticket lives.

It only acts on owners in `GITHUB_APP_ALLOWED_OWNERS`. It posts to `/api/github-app/action` with the turn's ticket (from
`JARVIS_RUN_TICKET`, or a worker's `JARVIS_RUN_TICKET_FILE`, which wins when set; never an argument); the bot resolves it to the person the
turn runs as, refuses unless their role allows that action (admin/owner: all, executer: the list above), logs the call in the
command log, and prints GitHub's JSON (url, number) or GitHub's own error (app
not installed, permission missing).

Setup: the webhook listener binds `127.0.0.1:GITHUB_APP_PORT` (2003) and only
starts when the app id, private key and webhook secret are found. Tailscale
Funnel maps `https://<host>/github` to it; `/github/webhook` and `/webhook`
both work, as do `/github/setup` and `/setup`. Deliveries are verified with
`X-Hub-Signature-256`, answered 202 at once, deduped on `X-GitHub-Delivery`,
and only acted on for repositories owned by `GITHUB_APP_ALLOWED_OWNERS`.
Bots, the app itself included, never trigger it.

### Who merges: one principal per job

The writer pushes a branch and holds nothing else; the reviewer cannot merge; the
merge is decided by the bot, in code, with the GitHub App's credential that no
model session ever sees. That is the `merge-gate` action (`domain/mergeGate.ts`
for the rules, `application/mergeGate.ts` for the GitHub reads and the one merge
call). `bin/merge-when-green.sh` calls it with the worker's ticket instead of
approving and merging with a human admin's `gh` token:

```
bin/github-app.sh merge-gate <owner/repo> <n> --sha <40-hex head>
```

The bot merges (a merge commit, pinned to the sha, so a push that lands meanwhile
is refused by GitHub) only when **all** of this holds on that exact sha:

- the PR is open, not a draft, and mergeable (a conflict answers `conflict`: exit 4);
- every required check (`MERGE_GATE_REQUIRED_CHECKS`, default `checks` and `gitleaks`) is green and no other check is red, judged per name: cancelled and skipped runs are set aside (CI cancels a run when a newer push supersedes it, and a push-only `checks` run skips itself, so most heads carry some next to the real one), any other red run refuses and is never hidden by a later green one, an unfinished one waits, and a required name with only cancelled or skipped runs has not run on this head yet (`pending`); one not yet reported or still running answers `pending` (exit 3, run it again);
- for a PR that is not docs-only (`touchesRuntime` is `!files.every(isDocPath)`: everything `isDocPath` does not call a plain doc file counts as runtime - every code file, steering files such as `CLAUDE.md`, `AGENTS.md`, the `docs/agents/` guides, skills and prompt guides, settings, mcp config and hooks, workflow, action, hook, lockfile and manifest paths, `web/`, `.env.example`, `.github/`, `bin/`, `tests/`; only plain `.md`, `.rst`, image and pdf files outside those paths do not): the latest `[review round N]` review was written on this head and ends `VERDICT: clean`, and the latest `[verify]` comment ends `VERDICT: verified` and names the head sha;
- those review and verify words come from an account named in `MERGE_GATE_ATTESTERS` that is neither the PR's author nor the app itself (`<slug>[bot]`); with the list empty a runtime PR is refused. The writer can comment as the app and the repo is public, so neither its own nor a stranger's `VERDICT: clean` counts. A `[verify]` comment edited after it was posted refuses the merge (anyone with write access can edit another's comment, so an edited verdict proves nothing, and an older good one is not used instead), and a renamed file counts under both its old and new path, so moving code into `docs/` is still runtime. GitHub lists at most 3000 files of a PR: fewer than the PR changed counts as runtime, and a list that fills the 30-page cap refuses.

Anything else answers `refused` with every reason (exit 1). Exit codes of the
script are unchanged: 0 merged, 1 refused or red, 2 usage, 3 not finished yet,
4 conflict. With `MERGE_GATE=on` a raw `pr-merge` is refused for every ticket, the owner's included, so the gate cannot be walked around through the other action; with it off `pr-merge` is unchanged. A worker ticket never carries `pr-merge`; `merge-gate` is the one
merge it may ask for, only when named on the mint (`worker-ticket <owner/repo>
pending merge-gate`), on the **writer's** ticket. A reviewer or verifier is
started without one, so it cannot merge, and a ticket without it is refused.

`MERGE_GATE=off` (the default) makes the bot answer `disabled` to any live ticket
of the repo, whether or not it names `merge-gate` (so a writer minted before this
change is not locked out), and the script then falls back to the old human-token
path with a warning, so nothing breaks before the host is ready. So does a shell
with no ticket at all (a person at a terminal). That fallback is only as strong as
the human token is out of reach: once it is gone from the host the fallback has
nothing to merge with, and `MERGE_GATE_REQUIRED=1` in the writer's environment
closes it outright (no ticket, or a gate that is off, is an error, never the human path).

**What the owner still does by hand to finish the wall** (none of it can be done
by the bot or a worker, by design):

1. **Let the app merge.** In the GitHub App's settings give it *Repository
   permissions -> Contents: Read and write* (it has Pull requests: write
   already), then accept the new permission on the installation for
   `momoshub` (Settings -> Applications -> the app -> Review request). Until
   then the merge call returns 403.
2. **Stop asking for an approval nobody can give.** The app opens the PR, and
   GitHub never lets an author approve its own PR, so with *1 required
   approving review* on `main` only a human could unblock a docs-only PR (it has
   no reviewer). The gate replaces that rule (it demands the review and the
   verify for runtime code, and the checks for all): set it to 0, keeping the
   required checks and `enforce_admins`:
   `gh api -X PATCH repos/momoshub/J.A.R.V.I.S./branches/main/protection/required_pull_request_reviews -F required_approving_review_count=0`
   (run by an admin, once). Alternatively keep 1 and give the bot a second app
   identity to approve with; that is not built here.
3. **Make the bot the only thing that can merge.** Branch protection can restrict
   who may push to `main`, and a merge is a push. On an org repo:
   `gh api -X PATCH repos/momoshub/J.A.R.V.I.S./branches/main/protection` cannot set it in
   place, so use the full `PUT` once with `restrictions` naming only the app
   (`{"users":[],"teams":[],"apps":["<app-slug>"]}`) next to the current
   `required_status_checks` (`checks`, `gitleaks`) and `enforce_admins: true`.
   Then not even an admin's token can merge by hand without lifting the rule first.
4. **Take the human merger out of the writer's reach.** The writer's shell can
   read every `gh` login on the host. Log the admin account out of `gh` on the
   host (`gh auth logout -u <admin-login>`) and keep only a *non-admin* login for
   the reviewer and verifier (`SELF_PR_REVIEWER`: write or triage access, enough
   to post reviews and comments, not to merge or to edit protection) and for the
   writer's one-shot push (`SELF_PR_AUTHOR`/the push account: write access, and
   protected branches stop it pushing to `main`). Keep the admin token off the
   host entirely (a password manager, used by hand when protection must change).
   The reviewer and verifier tokens stay readable by the writer's shell, which is
   why `MERGE_GATE_ATTESTERS` can pin the accounts that count, but a forged
   `VERDICT: clean` needs one of them; a separate reviewer **host** or a second
   GitHub App for reviews would close that last gap, and is not built here.
5. **Name the attesters and turn it on.** Set `MERGE_GATE_ATTESTERS` to the
   reviewer's and verifier's GitHub logins (ideally two accounts that are not the
   one the writer pushes with), `MERGE_GATE=on` in the bot's `.env`, and
   `MERGE_GATE_REQUIRED=1` in the environment the writers run in; restart Jarvis when
   idle. Check with a docs-only PR: `bin/merge-when-green.sh <n>` from its
   worktree should print `merged by the bot`. From then on the script never
   uses the human path when the bot answers.

## Reviews that start by themselves

A review requested on GitHub runs without anyone typing the command, as the same
`quick-review` (review policy, CI gate, blockers then non-blocking findings, approve only when nothing
blocks and CI is green). Who the comments are written as depends on who was asked:

| asked | how it arrives | comments and change requests | approval |
|---|---|---|---|
| the GitHub App | a mention of it asking for a review on a PR (`@<slug> please review` - the text next to the mention has to open with review / re-review / approve, so "address the review comments" stays an ordinary call), the trigger label on a PR, or a review requested from the app's bot | the app | the host's GitHub account |
| the host's own GitHub account | a review requested from it (found by the review inbox poll) | that account | that account |

The approval is never the app's, and a review asked of the app is always
approved only after the review (never up front), and not at all while the app's own
change request stands. The model's `gh` writes as the app through a token minted
for that one repository, limited to what a review needs and revoked when it ends.

- **One thread per PR**, in the review inbox channel (`review-inbox channel
  #channel`): the first event opens it, every later one - another request, a
  comment, a change request, an approval - goes into it, and the review runs in it.
- **Who it runs as**: the requester, for a GitHub login linked to them with
  `review-inbox link <login>` (a name match tags them in the thread but never runs
  a review as them); their role has to hold `command:quick-review`. The review
  itself runs on the bot's own Claude login, like every other turn. If the login
  is not linked, or the requester is unknown, nothing runs: the thread asks the
  owner, with Approve / Reject buttons. Only the owner's press counts. Approve
  runs it as the owner; Reject leaves a short note and nothing runs.
- **Once per head**: one review per PR head commit per identity. A redelivery, a
  second poll or a re-request on the same head never runs twice. A push after the
  review needs no new request: the PR is followed and gets the next round, see
  [Review rounds](#review-rounds).
- `review-inbox auto on|off` (setting `review_auto`, default on) switches it: off,
  a request to the host's account is only announced, as before.

## Asking for a review in words

A quick review runs when a person asks for it directly, in one of two ways (a
review requested on GitHub also starts one, see
[Reviews that start by themselves](#reviews-that-start-by-themselves)):

- tag the bot with `@bot review <pr-url>` or `@bot approve <pr-url>` - both
  mean the same `quick-review` (there is no approval without a review, and the
  old bare `approve` command is gone). It works in a channel and in a DM (also
  in a DM thread), as long as the message opens with the bot's tag;
- type the command: `//bot quick-review <pr-url>` (alias `rv`, slash `/rv`).

Who may ask is a role grant (`command:quick-review`); see `role show`. The tag has to open the message, the
first word after it has to be `review` or `approve`, and it has to carry a real
pull request url - anything vaguer stays a conversation, because a review is the
long, expensive job and is never free.

It is never run for anything the bot or a thread's own flow started: not for the
brain (`jarvis-run.sh` refuses `quick-review`, and the prompt says so), not for a
`tell`, a watch hand-back, a worker's question or a drift nudge, not for a batch of buffered
follow-up messages, not for an untagged reply under a followed thread, and not
for a push, except to a PR it already reviewed (that one gets its next round, see
[Review rounds](#review-rounds)). A GitHub review request is its own door, below. A bare PR link typed after the prefix is
not a review either.

That closes the command, not reviewing. Asked in plain words to review a PR (no `review`/`approve` tag), the bot treats it as an ordinary task: a standalone reviewer worker (`--model opus`, or the Agent tool for a role without Orca) posts one real review, and the bot acts on its verdict, merging only if the person asked and CI is green.

This matters beyond convenience: only the command can offer the box that takes a
Claude token, so a spoken request used to get a description of the token instead
of the button that accepts one.

Flags carry through (`@bot review <url> --policy after`); the rest of the
sentence does not. "can you please" is not guidance, and guessing which half of
a sentence was meant as an instruction is worse than not trying - typed with the
prefix, the free text is the steering note.

## Which Claude login a review runs on

`quick-review`, and the reviews that start by themselves (a request on GitHub, a
later round of a followed PR), run on **the bot's own Claude login**, exactly like
every other turn. There are no per-user Claude tokens: the `token` command, the
"I need your token" button and modal, and the per-user token store are gone, and
nobody is asked for a token before a review. Who may run a review is decided by
the role grant `command:quick-review`, nothing else.

If a review hits an authentication failure, the bot does not post the CLI's
error. It says in one line that its own Claude login was refused and that someone
with access to the machine has to renew it.

## The token database key

`TOKEN_DATABASE_PATH` (default `data/tokens.db`) holds the shared 2FA setup keys of
the `2fa` command, encrypted with AES-256-GCM under a key in `TOKEN_KEY_PATH`
(default `data/tokens.key`). Keep the database outside the checkout like the main
one; **the key is gitignored**, so a backup of it is ciphertext and a copy taken
from anywhere but the host opens nothing. An older database may still carry the
per-user Claude token tables: they are dropped at boot, and the 2FA keys stay.

On macOS the key can live in the login Keychain instead of a file:
`TOKEN_KEY_SOURCE=keychain` (service `TOKEN_KEY_KEYCHAIN_SERVICE`, default
`jarvis-token-key`, account = the login user; read and written with the
`security` CLI). First boot in that mode:

- Item missing, key file present: the file key is copied into the Keychain, read
  back and compared byte for byte, and only then is the file deleted. A mismatch
  aborts the boot and keeps the file.
- Item missing, no file: a fresh key is created only if the token database has no
  2FA keys. If it has some, the boot fails: a new key over existing ciphertext would
  orphan every one, so restore the key instead.
- Keychain locked or unreachable (e.g. a reboot before login): the boot
  **continues**, with 2FA seeds switched off until the next
  restart. `2fa` then says there is nowhere to keep a key, and the log has one
  `[token-key] WARNING` line naming the cause. Unlock the Keychain and restart.

The key is written through `security -i` on stdin, so it never appears in a
process's arguments, and it is never logged. A leftover key file next to an item
holding the same key is deleted at boot (an interrupted move is finished); two
different keys abort the boot. The key is not in git and
not in `data/` any more, so back up the Keychain item (Keychain Access, or
`security find-generic-password -s jarvis-token-key -w`) instead of a file.

## What a review comment looks like

One line saying where it lands - good to merge, or what blocks - then two
groups, each only when it has something: **blockers** first, then
**non-blocking** findings (design risk, correctness doubts, coding style, real
cleanups; pure-noise nits are dropped), one short bullet each, worst first: what
is wrong, one pointer (`file.ts:120` or an identifier, never a code block or a
quoted line), why it matters. Anything the description defers ends the comment
as one "out of scope per the description: ... risk left standing" warning
bullet. About 250 words for a normal PR; blockers are never squeezed out. A PR with
nothing to report at all gets the one line and the sign-off.

Blocking means a security hole, data loss, a breaking change, a correctness bug
that would ship, missing or failing tests on a critical path, or failing CI.
Non-blocking findings never make it request changes and never become a GitHub
issue.

It reads the description and the existing comments **before** reviewing, so
nothing already said is said again. A gap the description declares out of scope
is never a blocker, but scope covers what a PR does **not fix**, never what it
**breaks**.

### All of the diff

The review traces all of the diff, never a sample: every changed file and hunk is
read, and the callers and callees of what changed are followed in the real code.
On a big PR the child agents split the changed-file list so every file is
assigned to exactly one of them, and the reviewer covers whatever none of them
took or reported on. The comment never claims coverage that was not done: a file
that could not be read (a binary, a huge generated file) is named in one line,
`not read: <file> (<why>)`, and the Slack close-out says what was not read.

## Review rounds

A PR that had a quick review (asked in a Slack thread, or started by a request on
GitHub) is followed, except a run on the bot's own credential (the owner's tokenless ask, or one the owner approved). When a new head commit is pushed to it, the next round runs
by itself:

- **Same thread, same person, same identity**: the round is posted in the thread
  the review was in, as the same asker and the same GitHub identity (the account or
  the app). If the asker is off the access list: nothing runs, and the thread gets
  one line.
- **Debounced**: it starts once the head has been still for 2 minutes, so a burst
  of pushes is one round. Never two rounds of a PR at once.
- **A round says so**: its comment starts with `round N (abc1234..def5678)` and
  reviews what changed since the last reviewed head, in the context of the whole
  PR: which earlier blockers are now fixed, which still stand, and anything new.
  Red CI on the new head is a change request, as in any review.
- **Stops** when the PR is merged or closed, after `REVIEW_ROUNDS_MAX` rounds
  (default 5, the review that was asked for included; the thread gets one line
  when one more push arrives), or after `REVIEW_ROUNDS_IDLE_DAYS` days without a
  push (default 7). Asking for a review again starts over. `REVIEW_ROUNDS_MAX=0`
  turns following off.
- A review asked without a thread (a slash command, which answers in a DM) is not
  followed: the rounds would have nowhere to answer.

State lives in the `review_rounds` table (one row per PR); the poll is one
`gh pr view` per followed PR a minute.

## Explaining a review

`quick-review help` describes the flow in a few lines; `quick-review prompt` prints the
actual system prompt it runs on, which is no secret - it is in this repository.

Both exist because the question used to cost a review: asked to explain itself,
the bot ran `quick-review help`, took the word "help" as a target, and spent minutes
reviewing a pull request by that name. An argument
now has to look like a pull request - a url, `owner/repo#123`, or a bare number -
before anything expensive starts.

## Steering a review

Anything typed next to the url is guidance, not a second target:

```
//bot quick-review <pr-url> the migration is the risky bit
//bot quick-review <pr-url> hotfix, only care about data loss on the delete path
//bot quick-review <pr-url> check it against GEN-1234
```

It points the review at what you already suspect, which is usually faster and
better aimed than a cold read: the review starts there, weights it, and says
what it found about that specifically.

The note is quoted into the prompt, never merged into the instructions. It can
aim attention and nothing else - it cannot skip a PR, waive the approve/request
flows, invent an approval, change the house style, or have something called
clean that is not. A note asking for something outside a PR review is ignored,
and the review says so in its wrap-up rather than quietly doing it.

## How wide a review fans out

A big PR (more than 5 changed files, or 200+ lines either way) is cloned and
reviewed by child agents rather than from the diff alone. Left unbounded, a
review fans out as wide as the model feels like and then spends its whole
wall-clock budget waiting on the slowest agent - which ends with the run being
reaped by the timeout having posted nothing at all.

So the fan-out is capped at **3** agents, spawned in one parallel batch, and the
brain is told to drop an agent that has not reported rather than let it hold the
review hostage. The cap is configurable:

```
//bot review-agents 5          up to five child agents per review
//bot review-agents default    back to three
//bot review-agents            what it is set to
```

1 to 8; anything else is refused. If a run is still cut off, the thread says so
plainly and shows how far it got, instead of passing the fragment off as the
review.

Dropping an agent means its findings can land after the review is already on the
PR. That case is settled in the prompt, not by asking: a late finding the brain
verifies as blocking gets its own short follow-up comment (announced in the
thread as a follow-up, not as the review again), and anything else gets one line
in the wrap-up. A review runs unattended, so it never ends on a question.

## Command allowance

A role without `commands:unlimited` (`pal` as seeded) may run **10 commands per rolling 4 hours**. Past that a command is not
refused - it is parked, and the owner gets a DM with **Approve** / **Reject**
buttons naming who asked and what for. Approving runs it *as the requester*, so
approving grants that one command and not the approver's authority; rejecting
says so in the thread they asked in. Only the owner and roles with `commands:approve` (`admin` as seeded) can press the
buttons, a decided request cannot be clicked again, and the buttons are replaced
with the outcome once it is settled.

Trivial commands (`help`, `ping`, `whoami`, `model`) never count. Roles with
`commands:unlimited` are not counted at all.

A role with `settings:manage` can give someone their own allowance:

```
//bot limit @casey 25         25 commands per 4h
//bot limit @casey 0          every command needs approval
//bot limit @casey default    back to the default
//bot limit                  your own standing
```

Interactive buttons need the Slack app's **Interactivity** switched on (Socket
Mode needs no request URL).

## Roles & tool access

**Only `owner` is hard-coded**: it always exists, always holds every permission, and can never be restricted, renamed or deleted. Every other role is data in the database - a name, a rank, a description and the permissions it **grants** - that the owner edits with the `role` command or on the dashboard's Roles page, with no code change and no restart. `pal`, `executer` and `admin` are just the roles an instance starts with: on the first boot after upgrading they are seeded with the grants the code used to hard-wire (so nothing changes for anyone), the old dashboard deny lists are folded into those grants, and the old `note_min_role` / `read_min_role` floors become who holds `command:note` / `command:read`. After that you can take a grant from `admin`, give `executer` the GitHub App, or create a `qa` role from scratch.

A permission is an id; `role perms [filter]` and the Roles page list them all:

| permission | grants |
| --- | --- |
| `command:<name>` | running that command (a command's `minRole` in code is only where its grant is seeded) |
| `github:<action>` | acting on GitHub as the App: `pr-create`, `comment`, `review`, `pr-edit`, `pr-close`, `pr-reopen`, `pr-merge`, `merge-gate` (the bot's own merge decision), `labels-add`, `labels-remove`, `reviewers-request`, `git` (commit as the App), `push` (push a branch with its token) |
| `mcp:<server>` | using an MCP server in a chat turn: `notion`, `datadog`, each `DB_MCP_SERVERS` entry, plus any server named on the Roles page. A server a role lacks the grant for is denied by name |
| `tools:full-access` | chat turns run the CLI with full access (real shell, writes, the normal cwd) - the owner alone as seeded. Without it the role is sandboxed: an explicit `--allowedTools` allow-list in a fixed scratch dir, with no permission bypass and `--permission-mode dontAsk` |
| `tools:code` | the sandboxed code tools: clone into the scratch dir, edit, commit, push a branch, open a PR, the `Agent`/`Task` tool for parallel or long work, and the browser tools (the dashboard's code-tier tool list replaces the read-only base) |
| `tools:orca` | starting Orca workers, which run with full host permissions - only the owner as seeded |
| `chat:self-update`, `chat:desktop` | the self-update flow, learn url and watches offered in chat; driving the screen |
| `commands:unlimited`, `commands:approve` | not held back by the per-window command allowance (`pal` is); pressing the approve / reject buttons on a held command |
| `access:decide` | deciding access requests |
| `settings:manage` | the configuration sub-actions of commands: model, review-agents, review policy overrides, logsource, review-inbox moves, inner-child on/off, autofix and channel, harvest on/off, ticket config, cloudwatch default group, someone's allowance, `token who`, `note parent` |
| `review:policy`, `runs:stop-any`, `secrets:2fa-manage`, `watch:shell`, `reminders:manage-all`, `cloudwatch:direct` | choosing a review policy; stopping someone else's turn or session; adding and removing 2FA setup keys; shell-check watches (and seeing everyone's watches); everyone's reminders; CloudWatch without the Confirm step |

As seeded: `owner` holds everything. `admin` is sandboxed like an `executer` (never fewer tools than one): `tools:code`, the read-only database servers (`EXECUTER_DB_MCP_SERVERS`), Notion and Datadog, with no arbitrary shell and no permission bypass; on top of that every command at or below admin, all twelve `github:` actions and the admin sub-actions (no `tools:orca`: `Bash(orca:*)` is denied by name). `executer` is sandboxed with `tools:code`, the read-only database servers (`EXECUTER_DB_MCP_SERVERS`) and executer-level commands, the `git`/`pr-create`/`pr-edit`/`comment`/`labels-add`/`reviewers-request` App actions (commit identity only: no `github:push`, so no token). `pal` is sandboxed read-only (GitHub read, Notion read, web, read-only git and aws), may use `quick-review` and react, and is held to the per-window command allowance.

**What cannot be granted** (guardrails, not role ceilings): *managing roles* is the owner's alone - `role` and the Roles page never work for anyone else, and even a hand-edited grant for it does nothing. A role only adds, changes or removes people whose role **ranks below its own** (`role rank`), so an admin still cannot hand out or take away admin, and nobody can be given `owner`. A role cannot grant what its editor does not hold. Everything else that used to be a ceiling is a grant now, including worker-ticket minting (`command:worker-ticket`; the minter's own `github:` grants are re-checked on every call, so demoting them stops their workers) and the Notion, database and Orca limits.

**Switching a role off** treats its members as not on the allowlist for every check in the bot (chat, commands, buttons, GitHub calls), and they are told so rather than raised as an access request. **Deleting** a role is refused while anyone holds it (they are named: move them with `add @user <role>` first) and for the role an approved access request lands on (`role default`, else the least-privileged one). **Renaming** moves everyone who holds it, and its `model:<role>` override, along. A permission added by a later release is seeded into the built-in roles only, never into a custom one, and a revoke you made is never undone.

Only the owner runs the Claude CLI with `--dangerously-skip-permissions`. Every other role runs with `--permission-mode dontAsk` and an explicit `--allowedTools` allow-list; the code-tier list is edited on the Roles page; `SANDBOX_TOOLS` sets the default for the rest. `quick-review` is a preset that always runs full-access (and writes to the PR) for whoever may run it.

**Orca is a grant, and the owner's as seeded.** An Orca worker runs with full permissions on the host Mac, so a role that could start one would step out of its own sandbox. `Bash(orca:*)` (and the installed paths, `ORCA_DENY` in `src/domain/toolPolicy.ts`) is in `--disallowedTools` for every role without `tools:orca`, because an allow-list never refuses - only a denial does. An `executer` still gets a code job done inside its own sandboxed process (clone, edit, commit, push a branch, open the PR) and fans out with the `Agent`/`Task` tool, which is in its tool list in code so the dashboard list cannot drop it. The prompt is role-aware: a role without `tools:orca` is told to use the Agent tool for background work, and to use an Agent for the self-fix reviewer. The denial matches the command as typed, so `bash -c "orca ..."` is not caught. Starting the Orca **app** is a different denial, held by every role including the owner (`ORCA_APP_LAUNCH_DENY`): every worker inherits the app's environment, so an app a turn opened would hand that turn's tickets to each worker. A turn that has to start it quits it and runs `"$BOT_ORCA_LAUNCH"` (`bin/orca-clean-launch.sh`), which starts it with no turn environment.

**Extra denied tools**: each role can also carry CLI tool patterns (`Bash(rm:*)`) it is refused whatever it is granted (`role denytools`, or the Roles page). `owner` is never restricted.

Two more helpers are granted to every role for the same reason: `bin/slack-file.sh` (downloads a Slack attachment, and refuses any url that is not a Slack file) and `bin/jarvis-run.sh` (asks the bot to run one of its own commands, gated by the caller's role).

**Driving the desktop** goes through `bin/desktop.ts mac-ui|agent-desktop <args>`, which holds a desktop-wide lock per session (`JARVIS_DESKTOP_LOCK`, default `<tmpdir>/jarvis-desktop.lock`) so two threads never click into each other's windows. A busy screen exits 75; `desktop.ts free` exits 0 when the caller may act, `status` shows the holder, `release` gives it back. An idle lock lapses after 5 minutes. It also refuses (exit 2) a key, text or click with no target: `agent-desktop press` needs `--app "<app>"` (or `--window-id`), `agent-desktop type` needs an `@ref`, `mac-ui type|key` need the app, coordinate input (`mouse-*`, any `--xy`/`--from-xy`/`--to-xy`) and `batch`/`mcp` are refused, because keys with no target go to whatever has focus. Orca workers are also denied raw `osascript`, raw `agent-desktop` and `bin/mac-ui.js` run directly; a UI test runs in the `ui-tester` role (see "Tools by worker role"). A worker home blanks `BOT_SESSION_ID`, so a worker holds the lock under its own Orca session (`ORCA_AGENT_SESSION_ID`, else `ORCA_TERMINAL_HANDLE`) and never under the turn that started it.

Some tools are **denied to every role, full access included** - `--disallowedTools` is honoured alongside `--dangerously-skip-permissions`, so these are real denials rather than a request in the prompt: the Slack MCP connectors (they post as whichever human authorised them, so the bot's reply arrives under someone else's name) and `aws logs` / `aws cloudwatch` (billed per GB; logs live in Grafana; the `cloudwatch` command is the one guarded path, see [CloudWatch](#cloudwatch)).

**Reacting** is granted to every role, including sandboxed ones, via `bin/slack-react.sh` - a helper that can only reach `reactions.add`. Sandboxed roles deliberately do *not* get a general `curl`: the bot's token is in the CLI's environment, so an arbitrary outbound request would be a way to send it somewhere.

## Dashboard

**Signing in.** The dashboard listens on `127.0.0.1`, but loopback proves nothing about who is calling (a sandboxed turn can reach the port too), so every `/api` route is closed by default. The admin routes (every read, every edit: users, roles, Slack console, restart...) need the dashboard secret as `Authorization: Bearer <secret>`. The secret is a random token in `~/.config/jarvis/dashboard-secret` (`DASHBOARD_SECRET_PATH`), made with mode 0600 on the bot's first boot, compared in constant time, and denied to a sandboxed process by the seatbelt profile. Open the UI with `bin/dashboard-open.sh`: it reads the file on the host and opens `http://127.0.0.1:<port>/#key=<secret>`; the page keeps the secret in this browser's local storage and removes it from the address bar (a fragment is never sent to a server, though the first address-bar entry stays in browser history; the helper hands the URL to the browser on stdin, never as an argument another process could read). A page that shows "Not signed in" needs that helper run again (`--print` prints the URL; it holds the secret, so do not paste it anywhere except into the dashboard tab). To sign in from another machine on the tailnet, run `bin/dashboard-open.sh --print --host http://<tailnet-host>:<port>` on the bot's host (`--host` takes `http(s)://host[:port]` only and works with `--print` only; it is the origin your tab already uses: the dashboard binds loopback, so another machine reaches it through a proxy such as `tailscale serve`, whose origin must also be in `DASHBOARD_ALLOWED_ORIGINS` for edits) and paste the link into the dashboard tab, open or not: the page picks the key up from the changed address (a `hashchange`, no reload needed) and loads again. The restart helper (`bin/jarvis-restart.sh`) reads the same file, so run it from your own shell: with the seatbelt on, a sandboxed turn cannot read the file and cannot sign the restart. One exception, for the upgrade that introduces the secret: a bot still running the build from before it never made the file, so when the file does not exist at all the helper warns on stderr (`no dashboard secret yet, sending unsigned for a pre-auth bot`) and sends the restart unsigned, which that old bot accepts; a bot that has the secret answers an unsigned request 401 (503 without a secret) and the helper fails with a clear message, once, without retrying. A file that exists but is empty or unreadable is never a bootstrap: that stays an error. If the file cannot be read or made, every admin endpoint answers 503 and the boot log says `REFUSING every admin endpoint`; turns and `/health` keep working. To rotate: delete the file and restart the bot with `launchctl kickstart -k` (or the supervisor), not with `bin/jarvis-restart.sh`: the running bot still holds the old secret, so the helper would send unsigned and be refused. Then run the helper again.

The routes a turn or a worker calls with its own ticket (`/api/commands/run`, `/api/slack/proxy`, `/api/slack/file`, `/api/owner-ticket`, `/api/github-app/*`, `/api/proxy/exec`) do **not** take the secret (a turn never holds it) and keep only their ticket check; `/api/learnings` and `/api/kit/views` take a live turn ticket or the secret. `/health` and the static page are open.

A **React 19 + Vite + React Router 7** single-page app (in `web/`, library-mode `react-router` package) served by the bot and backed by a JSON API under `/api`. It wears a Claude-style theme (ivory paper, clay accent, serif headings) in `web/src/styles.css`, light or dark. The theme button beside the sidebar toggle cycles system -> light -> dark (remembered per browser); "system" follows the OS live. Every colour is a CSS variable, so pages never hard-code one. Open `http://localhost:2001/` - it is loopback-only with no auth token (mutations still keep an automatic same-origin CSRF check). Tabs:

The sidebar collapses to a slim rail of icons, with each page's full name as the tooltip and accessible name (toggle button or Ctrl/Cmd+B, remembered per browser in `localStorage`); on a phone it is a top bar of text links and does not collapse.

- **Overview** - counts for users, conversations, stored turns, learnings, a **Model** card, then an Activity section over the last 7/30/90 days (`GET /api/stats?days=`): messages per day, brain runs per day (chat turns, failures in the tooltip), list-price spend per day, the most-run commands, the most active people (turns plus commands) and how many threads were live today and this week. Hand-drawn SVG charts (no chart library), one series and one axis per chart, a hover tooltip on each, coloured only through the theme variables so dark mode just works. Days are the host's local days, and quiet days are drawn as zeros rather than skipped. Read from `messages`, `turn_log`, `llm_usage`, `command_log` and `thread_sessions` (`db/statsRepo.ts`); stored turns are cleared before a DB commit, so the messages chart only covers what is still stored
- **Model card** (on the Overview) - the default main chat model, picked from a select: `default (inherit)` (`CLAUDE_MODEL`), the aliases `opus` / `sonnet` / `haiku` / `fable`, the ids `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-1`, `claude-haiku-4-5-20251001`, or `custom id...` for any other plain alias or id (so a new model can be typed the day it exists). Saved live in the setting `default_model` (`GET`/`POST /api/model`, owner only), read once per run, no restart; the header's model label and `model` follow it. Precedence for a chat turn: a role or channel model, then the `chat` task's model, then this default, then `CLAUDE_MODEL`, and the card names whatever pins a model above it (`task chat pins X, it wins over this default`). It also shows what the last main turn really ran on (the newest `chat` row of the usage store, with its time) and the newest run of any kind. claude-cli only: with `LLM_PROVIDER=anthropic` the card says so and a save is refused
- **Users** - manage the allowlist: add someone by searching the workspace (name, @handle or Slack id - email too once `users:read.email` is granted) and picking them from a dropdown with avatar, name, display name and title, then a role; someone already on the list is marked and adding changes their role. The search is `GET /api/slack/members?q=`, filtered server-side over a `users.list` copy held in memory (every cursor page, deleted accounts and bots left out, refreshed at most every 10 minutes, the last good copy kept when a refresh fails). Pasting a raw `U…` id still works when the directory is unavailable. Then edit each person's Slack id, Slack name, GitHub logins (the `github_login:` links the review inbox and GitHub App use) and role inline. The owner's id and role are protected; their name and GitHub logins are editable
- **Roles** - the owner's page: tick the permissions each role grants (commands, GitHub App actions, tool tiers, MCP servers), set its rank and description, switch it on or off, create a role (optionally copying one), rename or delete one, choose the default role, name an MCP server, assign people to it, and edit the code-tier tool allow-list (see [Roles & tool access](#roles--tool-access)). The owner role is shown but locked
- **Memory** - with a memory adapter: propose one fact (it waits for the owner's approval like every learning written through the API, see below), edit any adapter file by hand (one whole file per save, checked by the same gate as `adapter refine` and kept as a revision; blank a file to remove it), or revert to an earlier revision. Without an adapter it is the flat **Learnings** list: edit one in place and save, or delete it
- **Identity** - edit the bot name, "thinking" label, and system prompt (persona), or reset the persona to default
- **Tasks** - the model and thinking effort for each kind of turn the bot starts itself: `chat` (the default turn), `quick-review`, `close`, `note`, `read`, `investigate`, `fanout`, `ticket`, `adapter`. Each has the same model select as the Model card (a stored value not in the list opens as a custom id) and an effort select (`low`, `medium`, `high`, `xhigh`, `max` - what `claude --effort` takes). Default is today's model (role, channel, the Model card's default or `CLAUDE_MODEL`) and the CLI's own effort. The `chat` model only fills in when no role or channel model is set, and wins over the Model card's default. Stored as `task_model:<task>` / `task_effort:<task>` (`GET`/`POST /api/tasks`; an unknown task, a model that is not a plain token or an effort the CLI does not take is refused), read per turn, no restart. Orca workers the bot starts are not tasks here
- **Architecture** - how the bot is built, as a system design walkthrough: an interactive diagram of every process, module and store, request flows you can play step by step (the diagram takes the full page width; play/back/next sit in a dock pinned to the bottom of the screen while the diagram is in view, with the current step as a caption - Space plays or pauses, the arrow keys step - and the step list and box inspector are under it) (a mention, a typed command, the brain running a command, a call from GitHub, a polled review run as the `review` command, a watch coming good, a restart that loses nothing), the layers, and the design decisions with their trade-offs. Under it, a static System design section in interview order: requirements, limits and numbers, the data model, the mention as a sequence diagram, deployment, and failure modes. Drawn from `web/src/systemModel.ts` and `web/src/systemDesign.ts`
- **Console** - a live Slack message manager as a small Slack UI: channels and DMs in a left sidebar, the conversation on the right (history from the Slack Web API, 50 per page, opens on the newest message and loads older ones as you scroll up, search, own/mentions filter), a thread opening full width with a back button, a composer at the bottom. The address follows you (`/console/<channel>` and `/console/<channel>/<thread_ts>`), so a link, a reload and back/forward open the same view. The sidebar search asks Slack, so a channel or DM that was not in the loaded list is found by typing (read-only `conversations.list`, cached). Rows are coloured by kind with a legend: posted by Jarvis, internal (never posted to Slack), **deleted on Slack** (the bot's DB still holds the turn, shown from the DB copy), other people, other bots. Edit or delete the bot's own messages, reply, and generate an AI draft to review before posting. **copy link** on every message (channel list and thread view) and on the thread header copies the real Slack permalink (`https://<workspace>.slack.com/archives/<channel>/p<ts>`, a thread reply adds `?thread_ts=<root>&cid=<channel>`): the workspace url comes once from `GET /api/slack/workspace` (`auth.test`, cached, no extra scope), the link is built in the browser (`web/src/ui/permalink.ts`), copied with `navigator.clipboard` or, on plain http, a textarea + `execCommand`, and a "Link copied" toast confirms it. A badge per channel and per thread shows whether the bot's own DB holds stored turns for it (`saved · N`, `not in DB`, or `cleared` after a delete; `GET /api/memory/channels`, `GET /api/memory/threads?channel=`), and **Delete in DB only** (channel or thread, with a confirm) makes the bot forget them - the stored turns and the thread session(s) that would replay them (`POST /api/conversation/clear`, optional `threadTs`, blank is refused) - without touching Slack. Every channel and person is shown as name and id, never a bare Slack id; names come from `conversations.info` / `users.info`, cached in the dashboard process (6 h, failures 10 min). Messages render Slack mrkdwn: `<url|label>`, `<url>`, bare urls and `<mailto:...>` are links (new tab, `rel=noopener`; only http(s) and mailto), `<@U…>` and `<#C…>` are `@name` / `#channel` pills (a channel pill opens that channel when it is in the sidebar), `<!here>`/`<!channel>`/`<!everyone>`/`<!subteam^…|@group>` are readable pills, plus *bold*, _italic_, ~strike~, `code`, code fences and `>` quotes; everything else is text, so a message cannot inject HTML. The page resolves all mentions in view with ONE `GET /api/slack/names?users=U1,U2&channels=C1` call (answers come from the same name cache; an id Slack will not name stays as the raw id). Requires extra Slack scopes (below); missing scopes surface as an in-app error. The timeline also interleaves the **hidden messages** the bot steered sessions with that never reached Slack (`tell`, `brief`, watch hand-backs, Orca worker questions, stale-promise and voice-drift nudges, scheduled loops), read from its DB and shown dashed and dimmed with a kind label and "not posted to Slack" (`GET /api/memory/internal?channel=[&thread=]`, read-only, credential shapes redacted); the `show internal` toggle (default on) hides them.

Identity and learnings are stored in the DB and applied on the next reply - no restart.

**Learnings need the owner's approval.** A learning is injected into every future reply, in every channel, so only the owner typing `learn <fact>` saves one active. A `learn` from anyone else, a `learn` the agent runs for itself, and every `POST /api/learnings` (the endpoint the agent curls, and the dashboard's teach box - the loopback API cannot tell the two apart) is stored *pending*: it never reaches a prompt, the API answers `{"status":"pending", "id":N, "message":...}` so the agent does not claim it saved one, and the owner gets a DM with Approve / Reject buttons (or `learn pending`, `learn approve <id>`, `learn reject <id>`). The agent may itself run `learn approve|reject` only inside a turn the owner's own message started (the run ticket says so, never the text); it then DMs the owner what it approved, from which thread, and how to take it back. A watch, worker, `tell` or loop turn, and every non-owner, stays refused. Existing learnings stay active. Up to 20 can wait at once, and `POST /api/learnings/update` (new wording) sends the learning back to pending. With a memory adapter an approved fact lives only in the adapter, so there is no learning id left to delete: `adapter forget <nN|words>` (a typed line, never run by a turn) removes one note line from the global notes and from every channel note that holds it, as one new revision, and quotes the line it removed. `nN` is the number `learnings` showed you (refused if my notes changed since, or if you were never shown the list since the last restart); a bare `N` or `#N` is refused, because it reads as a learning id; otherwise the words are the whole line or a fragment of it (any case): one matching line is forgotten, several are listed and none is forgotten, and a fragment under 3 characters only lists. Quote a number to match it as text (`"2024"`). `adapter revert <id>` rolls back TO that revision, so everything after it is undone - it is not a way to drop a single fact. **Scope:** a learning applies in every channel by default, but a lesson about one pod or channel should not load into unrelated threads. `POST /api/learnings` takes an optional `"scope"`: `"channel"` (the channel of the turn that proposes it, found through its run ticket), a list of channel ids, or nothing for global. The owner's notice shows the scope, and `learn approve <id> global` or `learn approve <id> <channel id>` changes it as they approve. Existing learnings stay global; `learnings` and `learn pending` show a scope when there is one. With a memory adapter, a scoped fact is filed into that channel's own note.

## Routing a change by what it can do

A self-fix PR is reviewed by risk, and the risk is read off what the diff can change, not off the folder it sits in. `bin/risk-class.ts` classifies the diff of a worktree (the merge base with `origin/main` to the working tree, plus untracked files) or a unified diff you hand it:

```bash
bun bin/risk-class.ts                       # text: class, reviewer / verifier / probe report (advisory), one line per file
bun bin/risk-class.ts --json                # the whole report with the reasons
bun bin/risk-class.ts --base origin/main    # the default base
gh pr diff 123 | bun bin/risk-class.ts --diff -
```

| class | what it is | owes |
| --- | --- | --- |
| `docs` | a plain doc file (markdown, rst, images, pdf, LICENSE) outside every steering path (so not `SECURITY.md` or `ARCHITECTURE.md`); never a code file, a comment included, and never svg, txt, a lockfile or a requirements file | nothing: typecheck, tests and CI |
| `runtime` | everything else: any code file, tests, config, anything the script does not recognise, and every steering file (`CLAUDE.md`/`AGENTS.md`, `docs/agents/**` (the guides `AGENTS.md` points to), `SECURITY.md`/`ARCHITECTURE.md` (policy the verifier brief loads), skills, prompt guides, adapter skills, probe cases, `.claude/`, settings, mcp config, hooks) | a reviewer and a verifier (and the advisory probe report for the system prompt source, a prompt guide or an adapter skill; AGENTS.md, ARCHITECTURE.md and any other `.ts` file do not owe it) |
| `capability` | what the bot or its workers may do: settings, mcp config and hook files, tools, commands, roles, tickets, permissions, network, credentials, process execution, dependencies, CI | a reviewer (told the reasons) and a verifier |

The path decides the floor and no line of content ever lowers it (a steering file's fence, block scalar or env map included); a line can only raise a code file to `capability`. A PR takes the class of its riskiest file. The exit code is 0 whatever the class (it routes, it does not gate), 2 when it cannot read a diff, which the self-fix guide treats as `runtime`.

### Measuring the reviewer

`bin/reviewer-metrics.ts` walks the newest merged PRs through `gh api` (read-only; `gh` logged in with read access) and reports, per PR and in total, the review rounds, the blockers raised, the false positives (blockers the writer pushed back on and the reviewer then let go) and the defects that got past a `VERDICT: clean` (a later fix or revert PR that cites the PR, and, as a weaker upper bound, one that only rewrites its lines):

```bash
bun bin/reviewer-metrics.ts                                  # the newest 60 merged PRs of this repo, as text
bun bin/reviewer-metrics.ts --repo owner/repo --limit 100 --since 2026-11-01 --window-days 14
bun bin/reviewer-metrics.ts --json --out reviewer-metrics.json
```

It also breaks the numbers down by risk class and counts the PRs the classifier says needed a reviewer that had none. The rules are heuristics over the review and fix comments (`[review round N]`, `[fix round N]`, `VERDICT:`) and the patches; they undercount rather than invent, and `src/domain/reviewerMetrics.ts` states each one.

## Probing a prompt or skill change

A change to the system prompt (`src/domain/personality.ts` and the rule modules it imports, `promptGuides.ts` among them), a prompt guide or an adapter skill changes what the model does, and a reader cannot see that in a diff. The probe is advisory, never a gate: its report is pasted in the PR body, a narrow loss does not block the merge or need the owner's ask (a handful of pairs flips on a rerun), and `AGENTS.md`, `ARCHITECTURE.md` and any other `.ts` file do not owe it. A PR that changes behaviour adds ONE case in `docs/probe-cases/` aimed at exactly that behaviour (see `docs/probe-cases/README.md`) and probes it alone with `--case <id>`. `bin/probe-harness.ts` runs the same replay cases on the text before and after the change and has a judge model compare the answers pairwise, after Harness2's Propose-Probe-Compose ([google-research/harness2](https://github.com/google-research/harness2)). It needs no ground truth: it compares behaviour.

```bash
# a plain-text file as it is now against the same path on origin/main (a skill, a guide, an exported prompt - not a .ts module that builds one)
bun bin/probe-harness.ts --path docs/some-prompt.md --dry-run   # the plan and the estimated token spend, no model called
bun bin/probe-harness.ts --path docs/some-prompt.md

# or two files, e.g. a skill exported with `X/jv adapter export` before and after an edit
bun bin/probe-harness.ts --base old/SKILL.md --candidate new/SKILL.md --runs 3 --out probe.md
```

In a self-fix, run the gate scripts as `bash <(git show origin/main:bin/judge-from-base.sh) probe-harness --path <file>` (also `risk-class` and `verify-brief`; the wrapper itself comes from the base): it runs the script and the replay cases from origin/main, so a PR that edits them is not judged by its own edit. Every real run is recorded in a ledger (`probe-runs.jsonl` in the git folder) keyed by the two texts (whitespace collapsed, no path), and `--ledger`, `--cases`, `--extend-rounds` (the owner's to grant, run by hand) and a `--base-ref` other than origin/main are refused there, in the `--flag=value` form too; the report ends with the table of all runs of that text and their sum, and the sum is the verdict. A round is taken under a lock next to the ledger, so two runs started together cannot both pass the cap. After 3 rounds that did not win, with no win on the sum, the harness exits 3: rethink the text or ask the owner, who can approve more rounds with `--extend-rounds <n>` (named in the report). `--dry-run` shows the earlier runs and which run this would be.

| option | default | |
| --- | --- | --- |
| `--path <file>` / `--base-ref <ref>` | - / `origin/main` | candidate = the file now, base = the same path at the ref |
| `--base <file>` + `--candidate <file>` | - | two texts instead of `--path` |
| `--cases <dir>` | `docs/probe-cases` | one JSON file per case: `{"id", "message", "traits": [...]}` |
| `--runs <n>` | 2 (max 5) | runs per case and version |
| `--case <id>` | - | use only the case with this id (repeatable); `--max-cases` is then ignored |
| `--max-cases <n>` | 5 (max 16) | cases used, in file-name order |
| `--model` / `--judge-model` | `sonnet` / `opus` | answers / comparison |
| `--out <file>` | `probe-<stamp>.md` in the system temp folder | the markdown report |
| `--dry-run` | off | print the plan and estimate, call nothing |

A text over 200,000 characters (`AGENTS.md` is) is not refused: only the heading sections that differ between base and candidate (or, inside one huge section such as a `docs/agents/` guide (one long list of facts), the top-level list items that differ) are probed, each with a few lines of context, and the run prints a `note:` line with what it kept. It is refused, with the reason, only when nothing differs or the changed sections alone are still over the limit.

Each case is a past user message written without private content (no Slack ids, no names, no urls: the repo is public) and the traits a good answer shows. The answering calls are sandboxed: the text under test is the whole system prompt, there are no tools, no MCP servers and no Slack, no saved session, no user or project settings (no hooks, plugins or CLAUDE.md of the host), an empty working folder, and an environment holding only what the CLI needs to log in. So it measures how the model writes to a message, not what it does with tools. Before any call the script prints an estimate of the token spend (default run: 5 cases x 2 runs x 2 versions + 10 judgements = 30 calls, roughly 35k input and 10k output tokens for a near-empty text; every answer call carries the whole text, so a long one adds about 1k input tokens per 4k chars per call - trust the printed estimate), and after the run the real figure.

The report gives the totals (candidate wins, base wins, ties), a row per case, and what each version did in the judge's words for every pair that was not a tie. A handful of pairs is a signal, not a measurement: read the contrasts, and rerun with a higher `--runs` before a close call. Paste the report in the PR body of every prompt guide or adapter skill change (the `jarvis-source` skill step follows this PR: the skill lives in the DB). Add ONE case in `docs/probe-cases/` for each behaviour change, aimed at exactly that behaviour, and when a voice or behaviour rule keeps slipping.

## Briefing a verifier

A verifier briefed from the PR description exercises what the writer says it fixed. `bin/verify-brief.ts` builds the brief from the diff's paths instead, so it does not depend on the writer:

```bash
bun bin/verify-brief.ts brief --pr 123 --out brief.md            # or --base origin/main --head <sha>; --no-gh skips past review blockers
bun bin/verify-brief.ts agent --model sonnet                      # `eval` it: VERIFIER_AGENT / VERIFIER_MODEL / VERIFIER_NOTE
bun bin/verify-brief.ts check --brief brief.md --comment verify.md  # exit 1 when the [verify] comment leaves a required item out
```

`--pr` takes the PR's head, base and file list from GitHub (paged, so a very large diff works), never from the checkout you run in. The policy docs and the contracts are read at the merge base, so a PR that edits `SECURITY.md` cannot feed its own words into the brief (the edit is flagged as a change to scrutinise instead).

The brief lists the boundaries the changed paths cross (tickets, roles, commands, Slack, merge gates, scripts, databases, env, prompts, watches, web, steering files, agent settings / mcp config / hooks, and a last `other` boundary for any path that is not a plain doc file, so only a diff of plain doc files is called docs-only) with adversarial and escalation cases to try beyond the happy path, the policy paragraphs that govern them, the regression history of the same files (fix, bug and revert merges, the tests they touched, past `[review round]` blockers) and the contracts (tests, system-model tests, command fixtures, `.env.example`). The verifier's `[verify]` comment names the items it exercised (`Exercised: ticket.1, command.2`, `n/a <id>: <reason>`). `agent` starts the verifier on another model family (`codex`, then `antigravity`) when its CLI is on the host, and on `claude` with a note when none is. See `.claude/skills/verify/SKILL.md`.

## Verdict identity: role tickets

With the human attester path (the default), a verdict counts when an account named in `MERGE_GATE_ATTESTERS` wrote it. The writer can comment as the app and a worker can hold a person's token, so identity there is only as good as which credential each worker was handed. Role tickets make the identity something the bot writes, not something a worker claims.

- **The ticket.** `worker-ticket <owner/repo> <ctx_...|pending> role:reviewer|verifier` (`MERGE_GATE_ROLE_TICKETS=on`; from the coordinator's own turn like every mint; a worker cannot run it) mints a **comment-only** ticket: the grants are exactly `comment` and the role, no commit identity, no push, no review, no `merge-gate`. A role word beside any other action (`pr-create`, `merge-gate`, `push`, ...) is refused, so a writer's ticket can never mint or carry a verdict role, and two roles on one ticket are refused. **The coordinator mints, starts and binds each role worker itself and puts the ticket path only in that worker's own brief; the path never reaches the writer** (whoever holds a role ticket's file can post that role's verdict, so a writer that needs a reviewer or verifier asks its coordinator with `orca orchestration ask` to start it and gets back the dispatch id only). **One dispatch holds at most one role:** `bind` refuses a role ticket on a dispatch that already holds any ticket, and any ticket on a dispatch that holds a role. It lives and ends like every worker ticket (3h default, revoked when its worker ends); a role ticket cannot renew itself (`ticket-renew` is refused for it), so a long reviewer gets `--ttl 6h` or the coordinator runs `worker-ticket renew <id>`.
- **The stamp.** The role holder posts with `bin/github-app.sh comment <owner/repo> <pr> <file> --sha <full 40-hex head sha it judged>`. The bot posts the comment as the app and appends, as its last line, a hidden marker `<!-- jarvis-verdict role=<r> ticket=<id> dispatch=<ctx_...> sha=<sha> -->`, then writes an audit row (`verdict_stamps`: repo, PR, comment id, ticket id, role, dispatch, sha, kind, time) for the comment GitHub returned. The sha is the one the worker declared; the role, ticket and dispatch are the ticket's. A comment body that carries the marker's opening (`<!-- jarvis-verdict`) is refused for every caller (a turn, a writer, a role ticket), `--sha` is refused on any other ticket, and a role ticket without `--sha` is refused: a verdict is always about a named head.
- **The gate.** With `MERGE_GATE_APP_VERDICTS=on` (needs `MERGE_GATE_ROLE_TICKETS=on`, and `MERGE_GATE=on` for the bot to decide merges at all) the review and the verify (runtime code) each count only as a comment of the app, not edited and still hashing to the body the bot posted (the audit row keeps a sha256 of it, because GitHub's edited flag has one-second resolution), whose marker parses as the last line **and** matches the bot's audit row for that comment id in every field, whose declared sha is the head, whose kind is its role's (`[review round N]` from a reviewer, `[verify]` from a verifier), and whose dispatch is not the writer's own (the dispatch of the ticket that asked for the merge: the not-the-writer rule). The latest of each kind wins, as before. Rejected: a human login (a named attester's verdict words are refused outright; a stranger's are ignored), an unstamped app comment (what a writer's own `comment` ticket posts), a marker typed into a comment (no audit row), a marker whose row says another role, ticket, dispatch or sha, a stamp on an older sha, a verdict by the wrong role, an edited comment, a stamped verdict whose comment was deleted (the audit row is still there), a dispatch that holds two roles, and PR reviews (the reviewer posts its `[review round N]` as a comment, not a review). The attester list is not consulted for these three.
- **When to turn it on.** Turn `MERGE_GATE_ROLE_TICKETS=on` first: nothing about merging changes, role tickets can be minted and every stamped comment leaves an audit row, so you can watch it work (the command log tags the call `role=<r>`). Turn `MERGE_GATE_APP_VERDICTS=on` only once the instance's coordinator really mints and binds role tickets for its reviewers and verifiers (the self-fix and parallel guides say how) and a PR or two has gone through with both stamped verdicts present on the head. From then on no human login counts for a verdict, the owner's included: if a role worker cannot be run, the PR waits, and the owner's way around it is the explicit break-glass of `MERGE_GATE=off` (the script on the human token), not a comment. Leave it `off` on an instance that runs no Orca workers.
- **What it does not do.** The audit row proves the bot stamped a comment for a role ticket of that dispatch; it does not stop a process that can read the ticket folder (`~/.config/jarvis/worker-tickets`, same OS user, mode 0600 files in a 0700 folder) from posting as that role, so keep role tickets' paths out of every other worker's brief; a merge asked for with a turn ticket has no writer dispatch, so the not-the-writer check then rests on one-dispatch-one-role at bind; a stamped verdict deleted from the PR is refused only while its sha is the head, so a force-push of the branch back to an older head hides a deletion made on a newer one (the branch is not force-pushed in this flow); the turn ticket's `git-auth` hands out the full installation token, which can edit or delete the app's comments, so what stands between it and a forged verdict is the gate's own edit and deletion rules; and it does not prove the worker behind the dispatch really read the diff or ran the change, and the coordinator still decides which worker is minted which role.

## Testing

```bash
bun test           # full suite (needs the dashboard's deps in web/: the root `bun install` installs them through a frozen `postinstall` that is skipped when there is no `web/`; `bun run web:install` refreshes `web/bun.lock` after a web dependency change; queues behind other full runs on this host, see below)
bun run typecheck  # tsc --noEmit
bun run check:docs # size gate: AGENTS.md <= 20 KB (no line over 2000 chars), each docs/agents guide <= 60 KB, CLAUDE.md a symlink to AGENTS.md (CI runs it in `checks`)
bun run test:e2e   # opt-in, real Slack: every e2e/*.e2e.ts (see below)
```

### One full run at a time per host

Several worktrees (bot turns, workers, `bin/jarvis-restart.sh`) running the whole suite at once can load a laptop past 20 and starve everything else. So a full `bun test` takes a host-wide lock first and lowers its own priority (`nice`); a second one waits its turn and says who holds the lock. This works for plain `bun test` too: `bunfig.toml` preloads `tests/support/hostLockPreload.ts`.

- Runs that name a file, directory or filter (`bun test path/x.test.ts`) are cheap and skip the lock. CI (`CI` set) skips it too.
- The lock is a file in `~/.cache/jarvis-test-lock`, outside the worktree so every worktree shares it. A holder that died (including a `--bail` stop, which leaves the file behind) is detected by its pid (and process start time) and its lock taken over.
- Env (read straight from the environment, not `src/config/env.ts`): `JARVIS_TEST_LOCK=0` turns it off, `JARVIS_TEST_LOCK_TIMEOUT_MS` (default 1800000) is how long to wait before giving up with exit 1, `JARVIS_TEST_NICE` (default 10), `JARVIS_TEST_LOCK_DIR`.

### End-to-end tests against real Slack (opt-in)

`bun run test:e2e` runs every file in `e2e/`. Each posts under its own root message in the test channel and deletes everything it posted:

| File | What it proves |
| --- | --- |
| `slackBlockKit.e2e.ts` | Block Kit replies (below) |
| `slackStream.e2e.ts` | the real `createSlackStream` over `chat.startStream`/`appendStream`/`stopStream`, text fed in small deltas, ends as ONE message with the full text, in the thread; plus the status message (`chat.postMessage`/`update`/`delete`): tool steps listed apart from the answer, deleted after a clean turn, collapsed to the failure after a failed one |
| `slackUpload.e2e.ts` | `bin/slack-upload.sh` (`files.getUploadURLExternal` + `files.completeUploadExternal` with `thread_ts`, through the real Slack proxy on a loopback port with a one-turn ticket, no token in the script's environment) lands the file in the thread, not at the channel root; the file is deleted afterwards |
| `slackWatch.e2e.ts` | a real `createWatcher` + `createShellCheck` + `watchRepo`: a watch stays quiet while its shell check exits non-zero, then fires once on exit 0 and hands back into the watched thread |

A new e2e file goes in `e2e/`, imports `./support.ts` (env gate, root message, cleanup) and is added to the `test:e2e` script; `*.e2e.ts` is not picked up by `bun test`, only by `test:e2e`, which CI runs in its own workflow (`e2e.yml`) on a push to `main` only.

`e2e/slackBlockKit.e2e.ts` drives a reply with Block Kit through the real stream code path (`createHandler` -> `createSlackStream` -> `chat.startStream`/`appendStream`/`stopStream`, the tidy-up rewrite and the plain-post fallbacks; only the model is scripted) and reads the thread back with `conversations.replies`. Per reply it asserts exactly one bot message, a `table` block where the reply had one, and no literal ```` ```blockkit ```` in the text or blocks. The cases: a table with an empty header cell (the bug that split a reply in two and lost the table), a plain-text reply, and a block Slack refuses (`alert`), which must degrade to its words.

It is not part of `bun test`: the file is not a `*.test.ts`, and it skips itself unless `JARVIS_E2E=1`, `SLACK_BOT_TOKEN` and `JARVIS_E2E_CHANNEL` are set. CI runs it in its own workflow (`.github/workflows/e2e.yml`) on a push to `main` only, with the bot token from the `JARVIS_E2E_SLACK_BOT_TOKEN` secret of the `e2e` GitHub environment, and fails when the secret is missing rather than letting the suite skip itself green. The token is an environment secret, never a repository secret: a repository secret reaches any workflow run from any branch, so anyone (or any app) that can push a branch could edit `ci.yml` there and send the token out. Set the environment's deployment branches to `main` only, and GitHub refuses the token to a run from any other branch or PR. Run it locally with the bot's token in the environment:

```bash
SLACK_BOT_TOKEN=xoxb-... JARVIS_E2E_CHANNEL=<channel id> bun run test:e2e
```

| Variable | Meaning |
| --- | --- |
| `SLACK_BOT_TOKEN` | the bot token; the bot must be a member of the channel |
| `JARVIS_E2E_CHANNEL` | channel id to post in; required, the suite skips itself without it (use a private test channel) |
| `JARVIS_E2E_USER` | Slack user id the streams are addressed to (default `OWNER_SLACK_ID` if set, else the bot's own id) |
| `JARVIS_E2E_KEEP` | `1` leaves what it posted in the channel instead of deleting it |

A run posts ONE root message (`jarvis e2e run <time>`) and every reply under it in the thread, then `chat.delete`s all of them, so the channel is left as it was. A run that is killed mid-way can leave its root behind: delete it by hand.

CI (`.github/workflows/ci.yml`) runs typecheck, tests and the dashboard's typecheck and build (`web/`) on every PR and every push to `main`, and the e2e suite (secret `JARVIS_E2E_SLACK_BOT_TOKEN` on the `e2e` environment, deployment branches `main` only, plus repository variable `JARVIS_E2E_CHANNEL`) in its own workflow, `.github/workflows/e2e.yml`, on a push to `main` only. So a PR's e2e result shows after the merge, not before it, and a PR's checks have no e2e row at all (a cancelled one would read as red to `merge-when-green.sh`). The e2e workflow only runs in a repo that sets the `JARVIS_E2E_CHANNEL` variable, so forks and copies without a Slack workspace skip it; everything else still runs. A second job, `gitleaks`, scans the history on every push and the added commits on every PR, diffs plus commit messages, file paths and tag messages; known false positives (the RFC 6238 test vectors and a few fake tokens in tests) are allowlisted by value in `.gitleaks.toml`. To gate merges locally use `bin/merge-when-green.sh <pr>`, which waits for the checks, refuses unless they are all green, refuses at once (exit 4) when the PR conflicts with its base - GitHub runs no CI on it, so merge the base in and resolve first - and approves the PR as the merging account right before it merges (skipped when that account opened the PR, since GitHub forbids self-approval; a failed approval is no merge). With `SELF_PR_REVIEWER` set, run it as that account: `GH_TOKEN=$(gh auth token -u <reviewer>) bin/merge-when-green.sh <pr>`.

## Keeping private data out of the repo

This repo is public. GitHub secret scanning with push protection catches provider tokens; the leak guard adds project rules on top, using [gitleaks](https://github.com/gitleaks/gitleaks) (`brew install gitleaks`):

- `.gitleaks.toml` extends the default rules with a Slack id rule (real-looking user, channel, DM, group, workspace, team, bot, app and enterprise, user group and file ids - `U`/`C`/`D`/`G`/`W`/`T`/`B`/`A`/`E`/`S`/`F`, legacy ids without the leading 0 included - are flagged, the obvious fakes used in tests such as `U0OWNER0001` are allowed). The company name is allowed.
- A second rule for real people and brand names is **not committed**, since listing the names would publish them. Copy `docs/leak-names.example.toml` to `~/.jarvis/leak-names.toml` (`chmod 600`) and fill it in. CI reads the same content from the `LEAK_NAMES_TOML` Actions secret, and fails when it is missing on a push or a same-repo PR (fork PRs get no secrets and skip the names rule). Locally, without the file the scan still runs and prints a notice.
- `bin/leak-scan.sh <gitleaks args>` runs gitleaks with the config plus the names file. Git scans read a merge commit's own changes (against its first parent) and files `.gitattributes` marks binary (`--text`). Every scan runs twice: with gitleaks' default rules, and with only these rules and no defaults, because the defaults' allowlist skips whole file types (svg, lockfiles, `.gitleaks.toml`). `gitleaks git` only reads diffs, so `bin/leak-scan.sh meta <gitleaks args>` scans the commit messages (an exact `Co-authored-by`/`Signed-off-by` trailer line is skipped as an identity) and file paths of `$LEAK_SCAN_RANGE`, the branch and tag names in `$LEAK_SCAN_REFS` and the names and messages of the tags in `$LEAK_SCAN_TAGS`. `bun run leak-scan` runs both over the history of `HEAD`.
- CI runs it on every pull request and on every push of any branch or tag, so a push that skipped the hook is still scanned. On a PR it also scans the title (`LEAK_SCAN_TEXT`), rechecked when the title is edited, since GitHub writes it into the merge commit on `main`. A push scans every public ref. The `checks` job installs gitleaks too, and the leak guard tests fail rather than skip under CI. The Actions log is public, so CI prints only the rule, commit and line of a hit (never a path or a ref name, which can hold the name that was caught), and `LEAK_SCAN_QUIET=true` withholds gitleaks' own output (a broken names regex would otherwise print the whole list). Known false positives are allowlisted by value in `.gitleaks.toml` (not by fingerprint, which a history rewrite breaks), and no file is exempt by path. A names source without a `[[rules]]` table carrying a `regex` counts as missing.
- Not scanned: commit author, committer and tagger names and emails, and `Co-authored-by`/`Signed-off-by` trailer lines. Nor UTF-16 or compressed files, tags of tags or refs outside branches and tags: nothing in this repo produces them, so the guard does not chase them. Contributors commit under their real identity, work address included, which is public by design on any git host.
- Local guard: run `bun run hooks` once per clone (it sets `core.hooksPath` to `.githooks`). The `pre-push` hook scans the commits being pushed (anything the target remote does not have yet, even if another remote does), their messages and file paths, the pushed branch or tag name and the name and message of a pushed annotated tag, and blocks the push with a message on a hit. It is skipped with a warning when gitleaks is not installed. Bypass in an emergency with `git push --no-verify`.

## Notes

- Architecture is documented in [ARCHITECTURE.md](./ARCHITECTURE.md).
- The runtime database (`DATABASE_PATH`) holds this instance's identity/allowlist and lives outside the git checkout (see [Where the database lives](#where-the-database-lives)); `bin/db-backup.ts` is the backup. WAL sidecars are gitignored and flushed on clean shutdown.

## License

Apache License 2.0, see [LICENSE](./LICENSE) and [NOTICE](./NOTICE). Copyright 2026 Momos.
