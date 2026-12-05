# Reviewer eval set

Cases the self-fix reviewer is scored on. Each one is a blocker that a `VERDICT: clean` round let through (found in a later round, or after the merge), cut down to the smallest synthetic diff that still shows it. The self-fix guide says the PR that finds such a miss adds its case here.

One JSON file per case, `NN-short-name.json`:

- `id`: the file name without the number and extension.
- `category`: `race` (the round 1 checklist: check-then-act, TOCTOU, claim or lock races, concurrent writers), `correctness`, `regression`, `test` or `docs`.
- `diff`: a unified diff, synthetic and minimal. Not a copy of a real file.
- `blocker`: one sentence, what the reviewer must raise.
- `mustMention`: groups of alternative words; a review hits the case when its verdict is `changes` and every group has at least one of its words in the review body (`scoreReview` in `src/domain/reviewerEval.ts`).

The repo is public: no Slack ids, tokens, names, private message text or customer data in a case. `tests/domain/reviewerEval.test.ts` checks the shape and refuses ids and tokens. Score a reviewer by running it on each `diff` as a round 1 review and feeding the body to `scoreReview`.
