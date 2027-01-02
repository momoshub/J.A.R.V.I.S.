# Agent guides

On-demand detail for `AGENTS.md`. The index (`AGENTS.md`) stays short and is loaded by every session; each guide here holds the non-obvious facts of one area, moved verbatim from the old single file. Read the guide of the area you touch before you change it. Each guide opens with a two-line "when to read this".

Keep every guide under the cap in `bin/check-docs-size.ts` (`bun run check:docs`); a new non-obvious mechanism gets its entry in the guide of its area, or a new guide plus a row here and in `AGENTS.md`.

What must always hold is in [`INVARIANTS.md`](../../INVARIANTS.md). The command list, env keys, feature list and DB schema are generated into [`docs/reference/`](../reference/) by `bin/gen-reference.ts`: a guide links there instead of restating them. One-time owner steps are in [`docs/owner-setup.md`](../owner-setup.md); bug history that is no longer a rule is in [`docs/archive/bug-history.md`](../archive/bug-history.md).

| Guide | Summary |
| --- | --- |
| [`architecture.md`](architecture.md) | full module map of domain, application, infrastructure, config, composition roots and web |
| [`commands.md`](commands.md) | command registry, help menu, read/note/fanout/investigate, sys, quiet commands |
| [`coordinator-journeys.md`](coordinator-journeys.md) | coordinator sweep, journeys, writer claims, stale promises, mindful, stuck work |
| [`dashboard.md`](dashboard.md) | dashboard, Console, admin endpoints, names never shown as bare ids |
| [`desktop.md`](desktop.md) | driving Mac apps via Accessibility, UI access probe, JXA quirks |
| [`github-app-and-worker-tickets.md`](github-app-and-worker-tickets.md) | GitHub App, acting as the app, one principal per job, worker tickets |
| [`inner-child.md`](inner-child.md) | inner child, internal bug path |
| [`investigation-cloudwatch.md`](investigation-cloudwatch.md) | investigate command, CloudWatch guarded path, investigation |
| [`mcp.md`](mcp.md) | lazy proxy, approvals, mcp CLI, claude.ai connectors, Datadog, Notion |
| [`memory-adapter.md`](memory-adapter.md) | Hermit adapter, learnings approval, one store, budget, revisions, harvest |
| [`model-catalog.md`](model-catalog.md) | what an alias means today: source, probe, rollback, prices, `MODEL_CATALOG` |
| [`orca-workers.md`](orca-workers.md) | worker roles and reports, MCP trim, idle reaping, questions back to the thread, Agent-call rule |
| [`prompt-and-guides.md`](prompt-and-guides.md) | prompt layering, fingerprint, guides read on demand, rule placement |
| [`reviews.md`](reviews.md) | quick-review, review inbox, policies, rounds, auto review, fan-out |
| [`roles-permissions.md`](roles-permissions.md) | roles are data, ALWAYS_DISALLOW, access requests, snub list |
| [`running-instance-ops.md`](running-instance-ops.md) | live DB outside git, CLI auth, session growth, commit rules for the instance |
| [`sandbox-container.md`](sandbox-container.md) | Apple container sandbox, playground |
| [`sandbox-seatbelt.md`](sandbox-seatbelt.md) | seatbelt profile, wrappers, holes and limits, prefix matching |
| [`self-fix-and-review-flow.md`](self-fix-and-review-flow.md) | self-fix, risk-class routing, reviewer measurement, verifier, probe gate, test lock |
| [`self-update-restart.md`](self-update-restart.md) | self-update, restart helper, drain, launchd jobs |
| [`slack-intake.md`](slack-intake.md) | gateway + inbox, watchdog, offline alarm, slash copy, Slack method allowlist, reactions |
| [`streaming-output.md`](streaming-output.md) | reply stream, Block Kit, slack format, tool-step status, collapsed steps |
| [`thread-following.md`](thread-following.md) | follow gate, mute, voice, accepted bots, tell / brief / post, linked threads |
| [`tickets.md`](tickets.md) | ticket prompt, dedup, close command, preset tasks |
| [`turn-environment.md`](turn-environment.md) | no secret in the turn env, ticketed Slack, credential gap, tool-use tests |
| [`turn-lifecycle.md`](turn-lifecycle.md) | turn timeouts, stop, thread queue, sessions, detached writers, background work |
| [`usage-and-cost.md`](usage-and-cost.md) | llm_usage recording and Orca worker cost |
| [`watches-loops-reminders.md`](watches-loops-reminders.md) | watch, critical watch, named waits, reminders, loops |
| [`worker-and-pr-watches.md`](worker-and-pr-watches.md) | worker watch, review watch, pr watch (every change until merged or closed) |
