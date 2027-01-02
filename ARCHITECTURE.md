# Architecture

A short map. The rules that must never break are in [`INVARIANTS.md`](INVARIANTS.md); how each mechanism works is in its guide under [`docs/agents/`](docs/agents/README.md); the module list is [`docs/agents/architecture.md`](docs/agents/architecture.md); commands, env keys, the feature list and the database schema are generated from the code into [`docs/reference/`](docs/reference/) (`bun run gen:reference`, checked by CI). This file changes only when the shape below changes.

The bot runs as two processes on one host, a Slack gateway and the bot itself, joined by a SQLite inbox. Inside the bot the code is layered: dependencies point inward, and every layer is functional (factories and pure functions, no classes).

## Runtime

```
      Slack (Socket Mode)                          GitHub
            |   ^                                    ^ |
  envelopes |   | replies (Web API, chat.startStream)| | review requests (polled),
            v   |                                    | | App webhook (loopback port)
  +-----------------+                                |
  | src/gateway.ts  |  holds the socket, never restarts
  +-----------------+                                |
            |                                        |
            v                                        |
     INBOX_DATABASE_PATH (SQLite queue)              |
            |                                        |
  +---------v------------------------------------------------------------+
  | src/index.ts - the bot (SLACK_TRANSPORT=inbox)                        |
  |                                                                       |
  |  inboxReceiver -> Bolt app.ts -> respond -+-> commands (role gate,    |
  |                                           |     allowance, audit log) |
  |                                           +-> handleMessage (chat)    |
  |                                                    |                  |
  |       threadQueue (1 turn per thread) + runRegistry (stop)            |
  |                                                    |                  |
  |       LlmPort: claude CLI, one --resume session per thread,           |
  |       tool policy per role, stream.ts -> live Slack reply             |
  |                                                                       |
  |  timers, outside every turn: watcher (+ jobEngine), reminders, loops, |
  |    reviewInbox,                                                       |
  |    orcaQuestions, offlineAlarm, stuckSweeper, idleReaper,             |
  |    stalePromiseSweep, coordinator                                     |
  |                                                                       |
  |  dashboard + JSON API (Bun.serve, loopback): admin routes (secret),   |
  |    /api/commands/run, /api/slack/proxy, /api/slack/file,              |
  |    /api/github-app/* (ticketed: the only doors from a turn)           |
  +-----------------------------------------------------------------------+
            |                                   |
            v                                   v
   DATABASE_PATH (outside the checkout)   bin/ helpers the brain calls
   data/adapter-mirror/ (from the DB)     (slack-api, slack-read, jarvis-run, ...)
   data/prompt-guides/ (from code)
```

- **Gateway / bot split.** The gateway only holds the Slack socket and writes every envelope to the inbox; the bot reads it through a Bolt receiver, so restarting the bot never drops Slack. With `SLACK_TRANSPORT=socket` the bot holds the socket itself. Guide: [`slack-intake.md`](docs/agents/slack-intake.md).
- **A turn** is one `claude` CLI run on the thread's resumed session, with a role's tool policy and no secret in its environment; it reaches Slack, commands and the GitHub App only through ticketed loopback routes. Guides: [`turn-lifecycle.md`](docs/agents/turn-lifecycle.md), [`turn-environment.md`](docs/agents/turn-environment.md), [`streaming-output.md`](docs/agents/streaming-output.md).
- **Commands** come from one registry ([`docs/reference/commands.md`](docs/reference/commands.md)), reached by slash, message prefix, the brain's run bridge or the dashboard, all through `dispatchCommand` and its role gate. Guide: [`commands.md`](docs/agents/commands.md).
- **Timers** do the waiting (watches, reminders, loops, sweeps) without a model; a ready watch hands its thread a fresh turn. With `JOB_ENGINE=on` the durable job engine (`application/jobEngine.ts`, tables `jobs`/`job_events`) owns `watch worker` rows: one look per dispatch, events deduped by key, a hand-on followed (issue #261 step 1). Guides: [`worker-and-pr-watches.md`](docs/agents/worker-and-pr-watches.md), [`watches-loops-reminders.md`](docs/agents/watches-loops-reminders.md), [`coordinator-journeys.md`](docs/agents/coordinator-journeys.md).
- **Workers.** Long work (writing a PR, reviewing, verifying) is handed to Orca workers with their own role home and scoped ticket. Guides: [`orca-workers.md`](docs/agents/orca-workers.md), [`github-app-and-worker-tickets.md`](docs/agents/github-app-and-worker-tickets.md), [`self-fix-and-review-flow.md`](docs/agents/self-fix-and-review-flow.md).
- **State.** The databases live outside the checkout ([`docs/reference/schema.md`](docs/reference/schema.md)); the bot runs from an exported release, so code is released and state is not. Guides: [`running-instance-ops.md`](docs/agents/running-instance-ops.md), [`self-update-restart.md`](docs/agents/self-update-restart.md).

## Layers

```
                 index.ts / gateway.ts  (composition roots)
                          |
   +---------+-----------+-----------+---------+--------+
   |         |           |           |         |        |
 slack   dashboard      llm         db      github   system   <- infrastructure
   \         |           |           |         |        /
    +--------+----- application (use cases) ---+-------+
                          |
                     domain (pure)
```

- `src/domain` - pure business rules: data shapes and functions of their inputs, no I/O. Fully unit tested, no mocks.
- `src/application` - use cases; they depend on ports (`LlmPort`, `Clock`, `SlackAdminPort`, ...), never on concrete adapters (the imports that predate the rule are a baseline that only shrinks, see [`INVARIANTS.md`](INVARIANTS.md)).
- `src/infrastructure` - adapters: Slack, inbox, `bun:sqlite` repos and migrations, MCP, the Claude CLI and Anthropic API, system probes.
- `src/config/env.ts` - the zod-validated environment, fails fast at boot ([`docs/reference/env.md`](docs/reference/env.md)).
- `web/` - the React dashboard, served from `web/dist` by the bot. Its Architecture page (`web/src/systemModel.ts`) draws this runtime as boxes, wires and request flows; `tests/web/systemModel.test.ts` keeps it in step with the source.

### Composition roots

- `src/index.ts` builds the graph and starts the Slack listener, the timers and the dashboard. Its wiring is split into `buildLlm` / `buildRepos` (infrastructure) and the `*Wiring`, `restartDrain` and `timers` modules in `src/application/`, called only from `index.ts`.
- `src/gateway.ts` reads only `SLACK_APP_TOKEN` and the inbox path, on purpose, so a new bot setting can never stop the gateway from starting.

## Testing strategy

TDD, bottom-up: domain (pure) -> repos (`:memory:`) -> use cases (fakes) -> dashboard (through its exported `handle`) -> the Slack handler (through `createHandler`, with fake clients and streamers). Full `bun test` runs queue on a host-wide lock (`tests/support/hostLock.ts`) so several worktrees testing at once do not overload the host; CI, single-file runs and `JARVIS_TEST_LOCK=0` skip it. The real-Slack e2e suite runs only on a push to main (`.github/workflows/e2e.yml`).
