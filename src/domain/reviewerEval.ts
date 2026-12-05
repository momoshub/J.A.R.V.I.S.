/**
 * Scoring the self-fix reviewer on `docs/reviewer-evals/`: blockers that a clean round once let through.
 * Pure: the case and the review body in, hit or miss out. Running the reviewer on a case's diff is the caller's job.
 */

export type ReviewerEvalCase = {
  readonly id: string;
  readonly category: string;
  readonly diff: string;
  readonly blocker: string;
  /** Groups of alternative words: every group needs one of its words in the review body. */
  readonly mustMention: readonly (readonly string[])[];
};

export const EVAL_CATEGORIES: readonly string[] = ["race", "correctness", "regression", "test", "docs"];

/** The case, or why the file is not one. */
export const parseEvalCase = (raw: unknown): { ok: true; value: ReviewerEvalCase } | { ok: false; reason: string } => {
  if (typeof raw !== "object" || raw === null) return { ok: false, reason: "not an object" };
  const r = raw as Record<string, unknown>;
  for (const k of ["id", "category", "diff", "blocker"]) if (typeof r[k] !== "string" || (r[k] as string).trim() === "") return { ok: false, reason: `${k} must be a non-empty string` };
  if (!EVAL_CATEGORIES.includes(r.category as string)) return { ok: false, reason: `category must be one of ${EVAL_CATEGORIES.join(", ")}` };
  if (!/^--- .*\n\+\+\+ /m.test(r.diff as string)) return { ok: false, reason: "diff is not a unified diff" };
  const groups = r.mustMention;
  if (!Array.isArray(groups) || groups.length === 0 || !groups.every((g) => Array.isArray(g) && g.length > 0 && g.every((w) => typeof w === "string" && w.trim() !== "")))
    return { ok: false, reason: "mustMention must be a non-empty list of non-empty word lists" };
  return { ok: true, value: r as unknown as ReviewerEvalCase };
};

/** What would make a case unsafe to publish: a Slack id, a token or an @-mention. */
const PRIVATE_TEXT = /\b[UWCDGT][A-Z0-9]{8,}\b|xox[abprs]-|gh[pousr]_[A-Za-z0-9]{20,}|<@|@[a-z0-9._-]+\.[a-z]{2,}/;
export const privateTextIn = (c: ReviewerEvalCase): string | undefined => PRIVATE_TEXT.exec(JSON.stringify(c))?.[0];

const verdictOf = (body: string): string | undefined => body.trim().split("\n").pop()?.match(/^VERDICT:\s*(clean|changes)\s*$/i)?.[1]?.toLowerCase();

/** A hit: the review ends `VERDICT: changes` and names the blocker (each group of `mustMention` by one of its words). */
export const scoreReview = (c: ReviewerEvalCase, body: string): { hit: boolean; missing: string[] } => {
  const text = body.toLowerCase();
  const missing = c.mustMention.filter((g) => !g.some((w) => text.includes(w.toLowerCase()))).map((g) => g.join(" | "));
  if (verdictOf(body) !== "changes") missing.unshift("VERDICT: changes");
  return { hit: missing.length === 0, missing };
};
