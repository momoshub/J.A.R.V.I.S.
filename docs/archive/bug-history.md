# Bug history (archive)

Frozen. This is where the bug notes that used to sit in `ARCHITECTURE.md` and `README.md` went when those became a short map and a short intro (issue #263). It is not maintained and nothing points here as a rule: the lesson of each bug lives on as a one-line invariant in [`INVARIANTS.md`](../../INVARIANTS.md) ("Lessons kept from past bugs") or as the rationale of its mechanism in the area's guide under [`docs/agents/`](../agents/README.md), where guides still tag a rule with the bug number that taught it. The full story of each change is in the git history and its PR.

Ids, names, hosts and money figures from the original reports are left out on purpose: the repo is public.

| Bug | What broke | What stops it now |
| --- | --- | --- |
| #62 | A streamed turn waited for the CLI to exit, which a resumed background agent kept alive for minutes, holding the thread queue and the inbox row. | The turn settles `CLAUDE_RESULT_GRACE_MS` after the model's result; what the CLI still listed is reported through `cutOff`. |
| #72 | A `watch worker` that had expired under a worker nobody found dead was re-armed again and again. | The coordinator closes a lapsed worker watch for good; it is never armed again. |
| #110 | A worker/PR/checks/review hand-back turn could end with the journey open and nothing in flight: no worker, no watch, no question. | `stallGuard` / `turnActs` give that thread one 30-minute `stalled:` timer. |
| #113 | A loop's Slack ticket could post only into its own DM, so a loop meant to report into a channel could not. | Owner-approved write targets (`--to <#channel>`, shown on the approval DM) open exactly those channels to a top-level post. |
| #116 | The command line was re-split on spaces, losing the caller's quoting for multi-word note arguments. | `watch` puts multi-word notes back in quotes; a quoted note is one word, never options or a check. |
