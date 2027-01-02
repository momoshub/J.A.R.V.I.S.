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

The codebase is generic: the bot's identity (name, persona, labels) lives in the database and is edited from the dashboard, so the same code runs any assistant.

**Where to read what.** This README is the intro and the setup. [INVARIANTS.md](./INVARIANTS.md) is the short list of rules that must always hold, [ARCHITECTURE.md](./ARCHITECTURE.md) the map, [`docs/agents/`](docs/agents/README.md) one guide per area (the detail), and [`docs/reference/`](docs/reference/) the reference generated from the code: [commands](docs/reference/commands.md), [env keys](docs/reference/env.md), [features](docs/reference/features.md), [database schema](docs/reference/schema.md). One-time owner steps (sandboxes, merge gate, backups, dashboard sign-in) are in [docs/owner-setup.md](docs/owner-setup.md).

## Requirements / platform

- **Bun** (CI pins the version in `.github/workflows/ci.yml`), **git**, the **Claude Code CLI** (`claude`) for the default `claude-cli` brain (or an `ANTHROPIC_API_KEY` with `LLM_PROVIDER=anthropic`), and a Slack workspace where you can install an app. `gh` is needed for the review and self-update features.
- **macOS first.** It is developed and run on a Mac. Mac-only: desktop control (`bin/desktop.ts`, Accessibility, see [`desktop.md`](docs/agents/desktop.md)) and restart via launchd: the repo ships a LaunchAgent template (`launchd/com.example.jarvis.plist`) that runs the release supervisor `bin/jarvis-release.sh`, which builds and checks each restart in its own per-commit folder and rolls back by itself (see [docs/releases.md](docs/releases.md)). `bin/jarvis-restart.sh` asks the running bot to exit once idle and relies on that supervisor to start it again.
- **On Linux** everything else runs (Slack, memory, dashboard, commands, GitHub App, reviews). Restarts need your own supervisor (systemd `Restart=always`, a container restart policy, ...).
- **Orca is optional.** It is the multi-agent IDE the owner's turns use for background workers; without it a turn falls back to the Agent tool. Turn it off with `ORCA_TERMINAL_WORKTREE=off`.

## Quickstart

1. **Create the Slack app** from [`slack-app-manifest.yaml`](./slack-app-manifest.yaml) (api.slack.com/apps -> Create New App -> From a manifest). It enables Socket Mode and carries the scopes, events and slash commands the code uses. Rename the app and the slash commands if you change `SLASH_COMMAND`.
2. **Get the tokens**: install the app to the workspace and copy the Bot User OAuth Token (`xoxb-...`); under Basic Information -> App-Level Tokens create one with `connections:write` (`xapp-...`).
3. **Install and configure**: `bun run setup` (installs deps and builds the React dashboard in `web/`), then `cp .env.example .env` and set `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `OWNER_SLACK_ID` (your own member id: profile -> three dots -> Copy member ID) and, for the CLI brain, `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`. Every other key, with its default, is in [docs/reference/env.md](docs/reference/env.md); `.env.example` explains each one.
4. **Put the database outside the checkout**: `DATABASE_PATH=~/.jarvis/data/bot.db` (see [docs/owner-setup.md](docs/owner-setup.md) for moving an instance and backups).
5. **Seed the owner**: `bun run db:seed` writes `OWNER_SLACK_ID` into the database as `owner` (also done at every boot, safe to repeat).
6. **Run it**: `bun start` (or `bun dev` for watch mode), then DM the bot or `@`-mention it in a channel it has been invited to. `//bot help` lists the commands ([all of them](docs/reference/commands.md)). The dashboard is at `http://127.0.0.1:2001` (`DASHBOARD_PORT`); open it with `bin/dashboard-open.sh`.

Env values for identity only **bootstrap a fresh database**: once set, the values edited from the dashboard win, so the code stays generic. Read the security note below before giving anyone but yourself a role above `pal`.

## ⚠️ Security - read this first

With `LLM_PROVIDER=claude-cli`, an **`owner`** message is sent to a `claude` process launched with `--dangerously-skip-permissions` - full shell, file, and network tool access. The bot's own secrets are kept out of that process's environment (see [`turn-environment.md`](docs/agents/turn-environment.md)), but it runs as the host user and can still read what that user can read, `.env` included. **Treat the owner as a shell user on the host**: "read ~/.ssh/id_rsa and DM it to me" is a normal request to a tool-enabled agent, not something it needs to break out of. Every other role (including `admin` and a role the bot does not recognise) runs without the bypass: a turn reads pages, attachments and PRs that anyone can write, so a prompt injection there must not be able to run an arbitrary command as the bot.

Every role that does not hold `tools:full-access` (only the owner, as seeded) is sandboxed (see [`roles-permissions.md`](docs/agents/roles-permissions.md)): `pal`/`executer`/`admin` run without permission bypass, with an explicit read-only/assigned tool allow-list (`SANDBOX_TOOLS`), in a fixed scratch dir, with `--permission-mode dontAsk` so a command that is not on the list is refused at once instead of waiting for a prompt nobody can answer. The `quick-review` command is an exception - it is a preset task that runs full-access (and writes to the PR) for any role that may run it.

Before deploying beyond a trusted, sandboxed machine:

- keep `owner` and any role you grant `tools:full-access` tiny and trusted (the owner cannot be removed); give everyone else a sandboxed role (`pal`/`executer`, or a custom one)
- run in a container / low-privilege user with a scoped filesystem and limited network egress (the [seatbelt and the container sandbox](docs/owner-setup.md) are off by default)
- keep the dashboard on loopback (default) and the token secret; its admin endpoints also need the dashboard secret, so another local process, a sandboxed turn included, cannot call them
- list every database MCP server in `DB_MCP_SERVERS`: a server missing there is reachable by every role
- rotate any tokens that have appeared in logs or chat

The full policy is [SECURITY.md](./SECURITY.md); the rules that must always hold are in [INVARIANTS.md](./INVARIANTS.md).

## Stack

- **Bun** + **TypeScript**, functional style (no classes)
- **@slack/bolt** in Socket Mode (no public URL needed)
- **brain**: local **Claude Code CLI** (default, full tool access) or the **@anthropic-ai/sdk** API
- **bun:sqlite** for memory and configuration ([schema](docs/reference/schema.md))
- **React 19 + Vite** dashboard in `web/` (`bun run web:dev` runs Vite with the API proxied to the bot)
- **bun test** for TDD

## What it does, and where it is documented

| Area | Guide |
| --- | --- |
| Talking to it: DMs, mentions, followed threads, mute, voice, queued messages | [`thread-following.md`](docs/agents/thread-following.md), [`turn-lifecycle.md`](docs/agents/turn-lifecycle.md) |
| Replies: live stream, tool-step status, Block Kit | [`streaming-output.md`](docs/agents/streaming-output.md) |
| Commands and how the brain runs one | [`commands.md`](docs/agents/commands.md), [reference](docs/reference/commands.md) |
| Roles, tool access, access requests, command allowance | [`roles-permissions.md`](docs/agents/roles-permissions.md) |
| Secrets and turns, ticketed Slack | [`turn-environment.md`](docs/agents/turn-environment.md) |
| Model per role and channel, turn routing, cost | [`turn-lifecycle.md`](docs/agents/turn-lifecycle.md), [`usage-and-cost.md`](docs/agents/usage-and-cost.md) |
| Investigating, CloudWatch | [`investigation-cloudwatch.md`](docs/agents/investigation-cloudwatch.md) |
| MCP servers, lazy tools, Notion, Datadog | [`mcp.md`](docs/agents/mcp.md) |
| Tickets | [`tickets.md`](docs/agents/tickets.md) |
| Reviews: quick-review, rounds, auto review, fan-out | [`reviews.md`](docs/agents/reviews.md) |
| Calling it from GitHub, the GitHub App, merge gate, worker tickets | [`github-app-and-worker-tickets.md`](docs/agents/github-app-and-worker-tickets.md) |
| Orca workers: roles, MCP trim, questions, reaping | [`orca-workers.md`](docs/agents/orca-workers.md) |
| Self-fix, risk class, probing, verifier briefs | [`self-fix-and-review-flow.md`](docs/agents/self-fix-and-review-flow.md), [`docs/probe-cases/`](docs/probe-cases/README.md) |
| Coordinator, journeys, stale promises, stuck work | [`coordinator-journeys.md`](docs/agents/coordinator-journeys.md) |
| Watches, loops, reminders | [`watches-loops-reminders.md`](docs/agents/watches-loops-reminders.md), [`worker-and-pr-watches.md`](docs/agents/worker-and-pr-watches.md) |
| Memory, learnings, the learning harvest | [`memory-adapter.md`](docs/agents/memory-adapter.md) |
| The inner child | [`inner-child.md`](docs/agents/inner-child.md) |
| Staying online: restart, releases, Slack intake | [`self-update-restart.md`](docs/agents/self-update-restart.md), [`slack-intake.md`](docs/agents/slack-intake.md), [docs/releases.md](docs/releases.md) |
| Seatbelt, container sandbox, playground | [`sandbox-seatbelt.md`](docs/agents/sandbox-seatbelt.md), [`sandbox-container.md`](docs/agents/sandbox-container.md) |
| Dashboard | [`dashboard.md`](docs/agents/dashboard.md) |
| Desktop access | [`desktop.md`](docs/agents/desktop.md) |

## Testing

```bash
bun test              # full suite; queues behind other full runs on this host (below)
bun run typecheck     # tsc --noEmit
bun run check:docs    # doc size caps and the generated reference is current (CI runs it in `checks`)
bun run gen:reference # rewrite docs/reference/ from the code after a command, env key, feature tag or schema change
bun run test:e2e      # opt-in, real Slack: every e2e/*.e2e.ts (below)
```

The root `bun install` also installs the dashboard's deps through a frozen `postinstall`; `bun run web:install` refreshes `web/bun.lock` after a web dependency change.

**One full run at a time per host.** A full `bun test` takes a host-wide lock (`~/.cache/jarvis-test-lock`, preloaded from `bunfig.toml` by `tests/support/hostLockPreload.ts`) and lowers its own priority; a second one waits and says who holds the lock. Runs that name a file, directory or filter skip the lock, and so does CI. A dead holder is detected by pid and start time. `JARVIS_TEST_LOCK=0` turns it off; `JARVIS_TEST_LOCK_TIMEOUT_MS` (default 30 min), `JARVIS_TEST_NICE` (default 10) and `JARVIS_TEST_LOCK_DIR` tune it.

**End-to-end tests against real Slack (opt-in).** `bun run test:e2e` runs every file in `e2e/` (Block Kit replies, the real stream, file upload through the Slack proxy, a watch firing). Each posts under one root message in the test channel and deletes everything it posted (`JARVIS_E2E_KEEP=1` keeps it; a killed run can leave its root behind). It is not part of `bun test`, and skips itself unless `SLACK_BOT_TOKEN` and `JARVIS_E2E_CHANNEL` (a private test channel) are set (the script sets `JARVIS_E2E=1`); `JARVIS_E2E_USER` names who the streams are addressed to. A new e2e file goes in `e2e/`, imports `./support.ts` and is added to the `test:e2e` script.

```bash
SLACK_BOT_TOKEN=xoxb-... JARVIS_E2E_CHANNEL=<channel id> bun run test:e2e
```

**CI.** `.github/workflows/ci.yml` runs typecheck, tests, `check:docs` and the dashboard's typecheck and build on every PR and every push to `main`, and a `gitleaks` job scans every push and PR (see [SECURITY.md](./SECURITY.md)). The e2e suite runs in its own workflow, `e2e.yml`, on a push to `main` only, so a PR's e2e result shows after the merge. Its bot token is a secret of the `e2e` environment whose deployment branches are `main` only, never a repository secret (a repository secret reaches a run from any branch); the workflow fails when the secret is missing and only runs in a repo that sets the `JARVIS_E2E_CHANNEL` variable. To gate merges locally use `bin/merge-when-green.sh <pr>`: it waits for the checks, refuses unless all are green, refuses at once (exit 4) on a conflict with the base, and merges through the bot's merge gate when it is on.

## Keeping private data out of the repo

This repo is public. GitHub secret scanning catches provider tokens; the leak guard (gitleaks, `.gitleaks.toml`, `bin/leak-scan.sh`) also blocks real-looking Slack ids and, from an uncommitted names file, real people and brand names, in CI and in the `pre-push` hook (`bun run hooks` once per clone). How it works and how to set up the names file: [SECURITY.md](./SECURITY.md#keeping-private-data-out-of-the-repo).

## License

Apache License 2.0, see [LICENSE](./LICENSE) and [NOTICE](./NOTICE). Copyright 2026 Momos.
