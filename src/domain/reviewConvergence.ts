/**
 * How the self-fix review flow is kept finite.
 *
 * PR #154 went through six review rounds, seven fix rounds, six flow audits and
 * four verifies over five days and still did not merge: the cap was fifteen, the
 * audit re-ran on every head and blocked on wording, and a check-then-take race
 * that two clean rounds missed was found in round four. These are the numbers
 * and the checklist the self-fix guide, the reviewer's brief and the flow audit
 * share, so none of them can drift from the others.
 */

/** The most review rounds a PR gets without the owner approving an extension (self-fix guide). */
export const REVIEW_ROUND_CAP = 3;

/** What round 1 must answer, line by line, whatever the diff is. */
export const RACE_CHECKLIST: readonly string[] = [
  "check-then-act: a read that decides and a later write that acts on it, with an await, a process boundary or another writer between them",
  "TOCTOU: a path, row, file, ticket or claim tested and then used, where the thing can change in between",
  "claim and lock races: two callers both seeing the claim free and both taking it (take must be one atomic step that refuses the loser)",
  "concurrent writers: two turns, workers, timers or processes writing the same row, file or setting (last write wins, lost update, double insert)",
];

/** The checklist as the one clause the reviewer's brief carries. */
export const RACE_CHECKLIST_CLAUSE: string = RACE_CHECKLIST.map((c, i) => `(${i + 1}) ${c}`).join("; ");
