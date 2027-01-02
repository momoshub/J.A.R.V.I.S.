# Invariants

The rules that must never break. Each one is enforced by code or a test where it can be; the pointer says where. A PR that changes one of these rules, or the code that enforces it, updates this file in the same PR. Everything else (how a mechanism works) lives in its guide under `docs/agents/`, and reference material (commands, env keys, features, schema) is generated into `docs/reference/` (`bun run gen:reference`, checked by CI).

## Security

- **A turn holds no secret.** The CLI is spawned with the bot's environment minus every credential-shaped variable (`domain/turnEnv.ts`); only `TURN_ENV_PASSTHROUGH` adds one back. A turn reaches Slack only through the ticketed local proxy (`/api/slack/proxy`, `domain/slackProxy.ts`), which holds the token and applies the method allowlist.
- **A spawn holds only the tickets it was given** (`TURN_TICKET_ENV`, `clearedTicketEnv`). A worker never inherits a turn's ticket: its ticket file wins over `JARVIS_RUN_TICKET`, and its role home blanks the turn variables (`WORKER_BLANKED_ENV`).
- **The brain never names the actor.** A command it runs carries a one-turn ticket bound to the person being answered (`commandTickets`), revoked when the turn ends.
- **Only the owner's turn is unsandboxed.** Every other role runs on an allow-list with a fixed cwd and no permission bypass; `tools:full-access` is the only way out, and only the owner holds it as seeded.
- **A new sandbox image is used only after its selftest passed** (`application/turnImage.ts`): a skipped or failed one keeps the old image, and a contained turn never falls back to the host.
- **MCP discovery is not exposure.** A newly seen MCP tool is off until the owner approves it; a role is denied every MCP server it holds no grant for.
- **Every dashboard `/api` route is closed by default** (`SECURITY.md`): admin routes need the bearer secret (fail closed without it), ticket routes need a live ticket, `/health` and the static page carry no data. Loopback is not an identity.
- **A worker cannot merge by hand.** Merges go through `bin/merge-when-green.sh`, which asks the bot; the bot holds the merge credential and merges only the exact head that is green (and, for runtime code, reviewed clean and verified).
- **Nobody stops a process by its name** (`NO_KILL_BY_NAME` in every worker role): `pkill`/`killall` hit other sessions' test runs and the restart helper's.

## Access

- **The owner can never be locked out.** `decideAccess` grants the owner even with an empty or broken database.
- **Roles are data, only `owner` is code.** Every check asks `can(book, role, permission)`; a command's `minRole` is only the seed. Managing roles is the owner's alone, and a role manages only people ranked below it.
- **Every command passes its role gate** in `dispatchCommand` before it touches a repo or the brain, whichever door it came through (slash, message, brain run bridge, dashboard).
- **Learnings and memory changes need the owner's approval**; a learning cannot be written by a turn directly.
- **A write into another thread or channel is the owner's, or granted.** Outside the owner's own turn a turn writes only into its own thread; a watch or loop writes elsewhere only into the targets its approval named.

## Money

- **Every model call is recorded** (`llm_usage`, `orca_worker_usage`) with tokens and list-price cost, and every place the figure is shown says it is list price.
- **Waiting costs nothing.** Watches, reminders, loops and polls run on timers outside every turn: no model, no session, no queue slot until something is ready.
- **A costly path is bounded.** A CloudWatch scan shows its estimate and asks before it runs; a review's fan-out is capped (`review-agents`, 1 to 8); commands past a role's allowance are held for approval (`commandLimits.ts`); a probe run is advisory and stops after 3 rounds without the owner's approval.

## Data

- **The live databases live outside git** (`DATABASE_PATH`, `INBOX_DATABASE_PATH`): a git operation that replaces an open SQLite file crashes the bot. No test, script or worker writes them; tests use `:memory:` or a temp file, and the generated schema reference is built the same way.
- **Migrations are idempotent and only move forward.** `migrate` runs on every boot and is a no-op on a current database; `PRAGMA user_version` records the last step (see `docs/reference/schema.md`). One step per file under `src/infrastructure/db/migrations/`, run in the order of its `registry.ts`; a shipped step is never edited, reordered or renumbered (every step's file hash is frozen in the test's `HISTORY`, which a new step joins in the PR that adds it), and upgrades of older databases match frozen goldens (`tests/infrastructure/db/migrations.test.ts`). A moved database is adopted with a snapshot, never overwritten (`adoptDatabase`).
- **SQL is parameterized**, never concatenated; a read-then-write transaction runs `.immediate()`.
- **Code is released, state is not.** The bot runs from an exported commit; `.env`, the databases, `data/` and `logs/` stay in the source checkout, so a rollback moves no data.
- **One turn per thread, one session per thread.** Threads never share a session; what one needs another to know crosses as a brief, read as untrusted background.

## Change and merge

- **Tests move with the code.** A behaviour change adds or adjusts a `*.test.ts` next to it; a removed behaviour removes its test.
- **Docs that must move in the same PR:** this file when an invariant or its enforcing code changes; the generated reference (`bun run gen:reference`, CI fails when stale); the existing entry of a changed mechanism in its `docs/agents/` guide (a new non-obvious mechanism gets a new entry there); `.env.example` and command help text when a key or a command changes. README and ARCHITECTURE are a short intro and a map: they change only when the shape changes. Any line the change makes false is fixed in the same PR, wherever it is: a policy doc (`AGENTS.md`/`CLAUDE.md`, `SECURITY.md`, `INVARIANTS.md`), `README.md` and `ARCHITECTURE.md` included.
- **Application code depends on ports, not adapters.** No new import from `src/application` into `src/infrastructure`, type-only ones included; the imports that predate the rule are listed one per file, module and name in `tests/application/portsBaseline.json`, which only shrinks. `tests/application/portsRule.test.ts` fails on an import the baseline does not list and on a listed line that is gone; a line ADDED to the baseline is not caught by the test, so review rejects any diff that grows it.
- **Never edit the main checkout in place.** Work in a worktree off `origin/main`, push a branch, open a PR.
- **Routing is by path and diff, never by reading.** `bin/risk-class.ts` (run from the base through `bin/judge-from-base.sh`) decides the class; a steering file (this file, `AGENTS.md`, `SECURITY.md`, `ARCHITECTURE.md`, `docs/agents/**`, prompt guides, skills, settings, mcp config, hooks) is at least `runtime` and fails closed.
- **`bun run typecheck` and `bun test` are green before every push**, and nothing merges on red CI. Runtime and capability PRs also need a clean review and a verifier run on the current head.
- **The self-fix procedure is code, not memory** (`selfUpdateRules`, `domain/selfUpdate.ts`): memory may add instance facts, never replace a step.
- **No attribution** in commits or PR text, no co-author trailer.

## Open source

- **The repo is public.** No real Slack ids, private names, hostnames, tokens, money figures from real spend or private text in code, docs, tests, probe cases, commit messages, PR bodies or comments. Use fakes shaped like `U0OWNER0001`.
- **The leak guard runs in CI and before push** (`bin/leak-scan.sh`, `.gitleaks.toml`); the private names list lives outside git (`~/.jarvis/leak-names.toml`, the `LEAK_NAMES_TOML` secret) and is never printed.
- **Identity is data, not code.** Bot name, persona, prefixes and owner come from the database and env; the code ships neutral defaults (`Assistant`, `//bot`, `data/bot.db`).

## Lessons kept from past bugs

One line each; the full stories are in `docs/archive/bug-history.md` and the git history.

- A turn settles when the model ends it, not when the CLI exits (`CLAUDE_RESULT_GRACE_MS`).
- A resumed session is never sent an empty prompt (the CLI takes it for a deferred-tool resume and exits).
- A watch's check exit code is a contract: a check that cannot run is a failure the thread hears about, never silence.
- A watch stopped on purpose never posts a death or starts a redo turn: the watcher re-reads the row after its check.
- A reply watch reads only what is newer than its anchor.
- A quoted note is one word, never options or a check.
- `NO_REPLY` never closes a turn that owes an answer.
- A closing reply never streams live once the turn has posted into its own thread, and dropping it never drops the footer.
- Keys, text and clicks on the desktop must name a target.
- A worker inherits the Orca app's environment, so Orca is never started from a turn.
- A test run killed by a signal is not a red build.
- A writer that must outlive its turn runs detached, with its pid on disk.
