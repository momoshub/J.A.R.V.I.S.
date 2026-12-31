# AGENTS.md

Guidance for any coding agent working on this repo. `CLAUDE.md` is a symlink to this file, so Claude Code reads it too: edit `AGENTS.md`, never replace the link with a copy. Keep it accurate - update it when behavior, structure, or conventions change.

This file is the short index every session loads. The detail lives in `docs/agents/<area>.md`: read the guide of the area you touch before you change it (table below). `bin/check-docs-size.ts` (`bun run check:docs`, part of CI) keeps this file small, so move new text into a guide, not here.

## What this is

Jarvis is a harness of harnesses (Bun + TypeScript): it wraps the local **Claude Code CLI** (default) or the Anthropic API, for now, and Slack is its front end, not what it is. It has SQLite memory, an allowlist with roles, live streaming replies, a command registry, and a React admin dashboard. The code is **generic** - the running instance's identity (name, persona, prefixes, etc.) lives in the DB / env, never hardcoded.

## Commands

```bash
bun test              # full test suite (bun:test); needs web/ deps (the root `bun install` runs `postinstall` = frozen web install, skipped when there is no `web/`, since the suite boots the dashboard's real router; `bun run web:install` is the plain install that refreshes `web/bun.lock` after a web dependency change); queues behind any other full run on the host (see the "Test lock" entry in docs/agents/self-fix-and-review-flow.md)
bun run typecheck     # tsc --noEmit  (root)
bun run test:e2e      # opt-in, real Slack (block kit, stream, upload, watch): needs SLACK_BOT_TOKEN, see README "Testing"; not in bun test, CI runs it only on a push to main (e2e.yml, token from the main-only e2e environment), never on a PR
bun run build:web     # build the React dashboard (web/ -> web/dist)
bun start             # run the bot + dashboard
bun run setup         # install + build:web
```

Always run `bun run typecheck` AND `bun test` before considering a change done. The `web/` app has its own `tsconfig`/deps - typecheck it with `cd web && bunx tsc --noEmit` after touching it, and rebuild (`bun run build:web`) since the bot serves `web/dist`. CI typechecks and builds `web/` too. `web/dist` is not committed and is read per request, so after a web-only merge run `bun run build:web` in the main folder - no restart needed. (Not under the release supervisor: the bot then serves the `web/dist` of its immutable release folder, so a web-only change needs `bin/jarvis-restart.sh` to become a new release; `docs/releases.md`.) `bin/jarvis-restart.sh` rebuilds it too (after the checks, before asking for the restart; `--check-only` builds into a throwaway folder), because a restart that picks up an API change while the old bundle is still served breaks every page that reads it (the Roles page went blank on a stale bundle that read `deniedMcpServers` after roles became data).

Verifying a PR (a separate verifier, never the writer; what to run and what evidence to post): `.claude/skills/verify/SKILL.md`.

## Architecture (clean, layered - dependencies point inward)

- Two processes: `src/gateway.ts` holds the Slack socket and writes every envelope to the inbox DB, and never restarts; `src/index.ts` is the bot (`SLACK_TRANSPORT=inbox`), reads the inbox, runs one turn per thread on its own `claude --resume` session, and is the one that restarts.
- `src/domain` - pure logic, no I/O: types, access/roles/permissions (roles are data), tool policy, prompts, watch/reminder/loop/journey/coordinator rules, risk class, review rules.
- `src/application` - use cases + ports (`LlmPort`, ...): `respond`, `handleMessage`, `commands` (one registry), tickets, coordinator, thread queue, run registry, watches, reviews.
- `src/infrastructure` - adapters: `slack/*`, `inbox`, `db/*` (bun:sqlite repos + migrations), `mcp/*`, `llm/*` (Claude CLI, Anthropic API), `system/*`.
- `src/config/env.ts` - zod-validated env, fails fast. Composition roots: `src/index.ts`, `src/gateway.ts`.
- `web/` - React 19 + Vite + React Router 7 dashboard. Full docs: `README.md`, `ARCHITECTURE.md`. The full module list is in [`docs/agents/architecture.md`](docs/agents/architecture.md).

## Conventions

- **TypeScript, functional style. No classes** - repos/adapters are factory functions returning a bag of functions. Do not introduce OOP.
- **Never use `any`.** Use precise types; `unknown` + narrowing at boundaries.
- **Big files carry `TODO(split)` markers** (`src/index.ts`): split the section you touch into the module its marker names, rather than refactoring the whole file at once.
- Local imports use explicit `.ts` extensions (Bun style).
- Use `bun:sqlite`, opened through `openSqlite` (`db/connection.ts`: busy timeout, WAL); a read-then-write transaction runs `.immediate()`. SQL is parameterized (named/positional binds), never string-concatenated.
- Depend on ports (`LlmPort`, `SlackAdminPort`, injected clocks/deps), not concrete adapters, so use cases stay testable with fakes + `:memory:` sqlite.
- **No silent catches.** A `.catch(() => undefined)` / empty `catch {}` leaves no trace. Use `logAndIgnore("what failed")` (warn) from `src/application/ignoredError.ts`, or `ignoreQuietly("what failed")` (debug, printed with `JARVIS_DEBUG=1`) when the failure is expected and harmless (best-effort cleanup, a missing file). Both take an optional fallback value; neither throws.
- Keep changes small and focused; add/adjust tests with any behavior change (TDD).

## Hard rules (never / always, even if you read nothing else)

- No classes, no `any`, local imports carry `.ts`, SQL is parameterized, no silent catches (above).
- Tests and docs move with the code, in the same PR: a behaviour change adds or adjusts a `*.test.ts`; a changed mechanism updates its entry in the matching `docs/agents/` guide, `README.md` and `ARCHITECTURE.md`.
- Never edit the main checkout in place (other sessions share it): cut a worktree from `origin/main` (`git worktree add .claude/worktrees/<name> -b <branch> origin/main`), push the branch, open a PR.
- Merge only through `bin/merge-when-green.sh <pr>` (the bot holds the merge credential); never a bare `gh pr merge`. Never merge on red CI; runtime and capability PRs also need a clean review and a verifier.
- `bun run typecheck` and `bun test` green before every push. A PR carries no attribution: no "Generated with" line, no co-author trailer.
- A steering file (`AGENTS.md`, `CLAUDE.md`, `docs/agents/**`, prompt guides, skills, settings, mcp config, hooks) is routed by its path, never by its lines: reviewer and verifier apply, plus the advisory probe report when the system prompt source, a prompt guide or an adapter skill changed (`bun bin/probe-harness.ts --path <file> --base-ref origin/main`; the verifier's advisory probe item is `steering.2` for a guide or skill and `prompt.3` for the system prompt source; a loss never blocks the merge).
- Leak guard: the repo is public. No real Slack ids, names, tokens, hosts or private text in code, docs, tests, probe cases or commits; use fakes (`U0OWNER0001`).
- Identity is data, not code: nothing about the running instance is hardcoded.
- Never restart while a turn is in flight and never restart "to see if it fixed it"; only the coordinator restarts, after a code change (docs-only: no restart).
- Only the owner's turn is unsandboxed; a turn's environment holds no secret; MCP discovery is not exposure (a new tool is off until the owner approves).
- Learnings and memory changes need the owner's approval; a prompt, guide or skill change is probed (advisory, never a gate), not only read.
- Commit or push only when asked. Do not commit secrets (`.env` is gitignored).

- **Leak guard for the public repo.** `.gitleaks.toml` (default rules + real-looking Slack ids; the company name is allowed) is run by `bin/leak-scan.sh` from CI and from `.githooks/pre-push` (enable with `bun run hooks`; bypass `git push --no-verify`). The real people/brand names rule is NOT in git (it would publish them): it lives in `~/.jarvis/leak-names.toml` locally and the `LEAK_NAMES_TOML` Actions secret in CI. Use fake ids shaped like `U0OWNER0001` (a role word the allowlist knows - OWNER, PAL, TEST, USER... - plus a counter) in tests, never copy a real id or a real person's name into the repo; false positives are allowlisted by value in `.gitleaks.toml` (a new fake id word goes in the Slack id allowlist there).
- **Identity is data, not code.** Bot name/persona/labels live in the DB `settings` table (seeded, editable from the dashboard). Command triggers (`COMMAND_PREFIX`, `SLASH_COMMAND`), model, cwd, owner id, etc. come from env. Do NOT hardcode instance-specific strings (bot name, command prefix, db filename) in `src/` - the code defaults are neutral (`Assistant`, `//bot`, `data/bot.db`) and each instance overrides via env + DB.

## Where to read more

| Guide | Read it when |
| --- | --- |
| [`docs/agents/architecture.md`](docs/agents/architecture.md) | before adding or moving a module, or when you need to know which file owns a piece of behaviour. |
| [`docs/agents/commands.md`](docs/agents/commands.md) | when you add or change a command, its help menu, or a prompt the brain runs for itself. |
| [`docs/agents/coordinator-journeys.md`](docs/agents/coordinator-journeys.md) | when you touch the coordinator tick, journeys, the one-writer-per-job claim table or the sweeps of stuck work. |
| [`docs/agents/dashboard.md`](docs/agents/dashboard.md) | when you touch the React admin dashboard, its endpoints or how it shows Slack names and hidden messages. |
| [`docs/agents/desktop.md`](docs/agents/desktop.md) | when you touch `bin/desktop.ts`, the UI access probe or anything that drives a Mac app. |
| [`docs/agents/github-app-and-worker-tickets.md`](docs/agents/github-app-and-worker-tickets.md) | when you touch the GitHub App, a ticket given to an Orca worker, the merge gate's principals or role-scoped tickets. |
| [`docs/agents/inner-child.md`](docs/agents/inner-child.md) | when you touch the inner child, or the path by which a bug the bot finds in itself reaches the owner. |
| [`docs/agents/investigation-cloudwatch.md`](docs/agents/investigation-cloudwatch.md) | when you touch the `investigate` command, Datadog-style log lookups or the guarded CloudWatch Logs path. |
| [`docs/agents/mcp.md`](docs/agents/mcp.md) | when you touch which MCP servers a turn loads, the lazy proxy, tool approvals, the `mcp` CLI or Datadog / Notion wiring. |
| [`docs/agents/memory-adapter.md`](docs/agents/memory-adapter.md) | when you touch the memory adapter, what the bot learns, its always-on budget or its revisions. |
| [`docs/agents/orca-workers.md`](docs/agents/orca-workers.md) | when you touch how the bot starts, supervises, costs or reaps Orca workers, or how a worker's question comes back to its thread. |
| [`docs/agents/prompt-and-guides.md`](docs/agents/prompt-and-guides.md) | when you edit the system prompt, a prompt guide or the session fingerprint. |
| [`docs/agents/reviews.md`](docs/agents/reviews.md) | when you touch `quick-review`, the review inbox, review policy, review rounds or the reviews that start by themselves. |
| [`docs/agents/roles-permissions.md`](docs/agents/roles-permissions.md) | when you touch who may do what: roles, the allowlist, tool policy, access requests or the snub list. |
| [`docs/agents/running-instance-ops.md`](docs/agents/running-instance-ops.md) | when you need to know where the live DB, auth, session limits and host-level state live. |
| [`docs/agents/sandbox-container.md`](docs/agents/sandbox-container.md) | when you touch the Apple `container` sandbox a non-owner turn runs in, or the owner's `playground` trial. |
| [`docs/agents/sandbox-seatbelt.md`](docs/agents/sandbox-seatbelt.md) | when you touch the macOS seatbelt profile, its wrappers or what a sandboxed worker or turn can read and write. |
| [`docs/agents/self-fix-and-review-flow.md`](docs/agents/self-fix-and-review-flow.md) | when you change the framework's own code or touch how a self-fix is reviewed, verified and merged. |
| [`docs/agents/self-update-restart.md`](docs/agents/self-update-restart.md) | when you touch self-update, `bin/jarvis-restart.sh`, draining for a restart or the launchd jobs. |
| [`docs/agents/slack-intake.md`](docs/agents/slack-intake.md) | when you touch how Slack events reach the bot: the gateway process, the inbox, offline alarm, slash commands, allowed Slack methods. |
| [`docs/agents/streaming-output.md`](docs/agents/streaming-output.md) | when you touch the live reply: stream budget, Block Kit, tool-step messages, collapsed steps, quiet streams. |
| [`docs/agents/thread-following.md`](docs/agents/thread-following.md) | when you touch how the bot joins a thread it did not start, stays quiet, hears a voice message, or writes into another thread. |
| [`docs/agents/tickets.md`](docs/agents/tickets.md) | when you touch ticket prompts, the `close` command, ticket dedup or the chat trigger that files a ticket. |
| [`docs/agents/turn-environment.md`](docs/agents/turn-environment.md) | when you touch what a chat turn can see in its environment: tokens, Slack reads for sandboxed roles, names, the credential-gap rule. |
| [`docs/agents/turn-lifecycle.md`](docs/agents/turn-lifecycle.md) | when you touch how a chat turn starts, ends, is stopped, queued or resumed. |
| [`docs/agents/usage-and-cost.md`](docs/agents/usage-and-cost.md) | when you touch cost recording (`llm_usage`) or the cost of an Orca worker read from its transcript. |
| [`docs/agents/watches-loops-reminders.md`](docs/agents/watches-loops-reminders.md) | when you touch `watch`, `remind` or `loop`, a watch hand-back, a critical watch or a watch's write targets (`--to`, `write-target`). |
| [`docs/agents/worker-and-pr-watches.md`](docs/agents/worker-and-pr-watches.md) | when you touch `watch worker`, `watch review` or `watch pr`: the helpers that poll an Orca worker or a GitHub PR, and their hand-backs. |

The list of every guide with a one-line summary is `docs/agents/README.md`.
