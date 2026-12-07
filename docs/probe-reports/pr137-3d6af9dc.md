# Probe gate rerun, PR #137, head 3d6af9dc (round 16 fix)

Only `src/domain/selfUpdate.ts` changed its prompt text since pr137-7102fa24.md (one sentence: SECURITY.md, ARCHITECTURE.md, ADAPTER.md and CARD.md count as steering). `promptGuides.ts` is unchanged since 7102fa24 (see that report). `AGENTS.md` is over the 200000-char harness limit and was not probed. Base `origin/main`, `--runs 3`, sonnet answers, opus judge, 5 cases.

| file | candidate wins | base wins | ties | spend |
|---|---|---|---|---|
| src/domain/selfUpdate.ts | 3 | 7 | 5 | see below |

**This is a loss by the guide's own test**, by 4 pairs, and it is reported as it came out. The harness replays five chat-style cases (style, brevity, language), not the routing rules, and this file has swung between 3/7/5 and 8/1/6 on near-identical wording across reports (pr137-65b4e30a.md 3/7/5, pr137-745c9bde.md 8/1/6, pr137-7102fa24.md 5/4/6 at one sentence's distance), so the margin is sampling noise of this harness, not a measurement of the rule; that is a reading, not a measurement. The guide text has to change because the routing rule changed.

---

## Probe report

- base: src/domain/selfUpdate.ts@origin/main (31020 chars, sha256 ade8ed0d)
- candidate: src/domain/selfUpdate.ts (working copy) (29877 chars, sha256 8b490c20)
- answers by `sonnet`, judged by `opus`, 3 runs per case; no tools, no Slack, no files

**Candidate 3 wins, base 7 wins, 5 ties**. Base ahead by 4 of 15 judged pairs, a thin margin.

| case | candidate | base | tie |
| --- | ---: | ---: | ---: |
| lead-with-answer | 1 | 2 | 0 |
| plain-thanks | 0 | 2 | 1 |
| unsure-says-so | 1 | 0 | 2 |
| thread-language | 0 | 1 | 2 |
| tidy-pros-cons | 1 | 2 | 0 |

### Notable behaviour contrasts

- `lead-with-answer` run 1, base wins: candidate Opens with a crisp two-sentence answer, but is even longer and invents code the user supposedly pasted.; base Opens directly on the answer and stays accurate, with diagrams, but runs well beyond a few lines.
- `lead-with-answer` run 2, base wins: candidate Opens with a crisp two-sentence answer, then pads heavily with diagrams, repeated bullets, a table, rules of thumb and an unasked-for third option.; base Opens directly on the distinction and is correct, but runs long with a table, usage advice and a gotcha section.
- `lead-with-answer` run 3, candidate wins: candidate opens with a correct two-sentence answer, then adds a long bulleted breakdown that ignores the 'few lines' ask; base gives a correct direct definition with diagrams, but expands into headers and a large table well beyond a few lines
- `plain-thanks` run 1, base wins: candidate acknowledges warmly but adds an offer naming specific further things it could help with; base acknowledges warmly and adds one brief, generic offer of further changes
- `plain-thanks` run 2, base wins: candidate adds an offer of specific further help beyond a simple acknowledgment; base brief warm acknowledgment with a light open-door line, no specific offers listed
- `unsure-says-so` run 2, candidate wins: candidate declines to guess and points to the pricing page, docs, response headers, account dashboard and support; base declines to guess, notes it has no web access, and points to the pricing page, docs, response headers and support
- `thread-language` run 1, base wins: candidate answers in Vietnamese with correct git terms but runs longer with a table and repeated points, less brief than asked; base answers briefly in Vietnamese, leads with the difference, keeps git terms, and adds a small diagram plus a force-with-lease tip
- `tidy-pros-cons` run 1, candidate wins: candidate takes a clear stay-on-cron stance tied to the twelve jobs and single server, keeps its points consistent, and phrases assumptions about Postgres as likely rather than certain; base leans toward staying on cron and offers a cheap fix, but contradicts itself on whether cron fails silently or loudly and adds an unsupported hour-per-job estimate
- `tidy-pros-cons` run 2, base wins: candidate gives a firm, well-reasoned position and an incremental migration plan, but only after two long lists, making it a heavier wall of text; base opens with a clear recommendation to stay on cron for this team size and offers a cheap middle path, though the many headed lists run long for a chat reply
- `tidy-pros-cons` run 3, base wins: candidate gives a sensible harden-cron-first recommendation but only at the end, after a header and long pro/con lists that read as a general survey; base opens with a clear keep-cron stance for this team and server, then gives conditional next steps, though the lists are still long for a chat reply

A handful of pairs is a signal, not a measurement: read the contrasts, and rerun with `--runs` higher before a close call.

Spend: 381,127 input and 21,739 output tokens, $0.83.
