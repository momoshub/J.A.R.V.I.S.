import { FLOW_AUDIT_MARKER, flowAuditProblem } from "./flowAudit.ts";
import { bodyHashOf, kindOf, parseStamp, ROLE_OF_KIND, stampMatches, type StampMarker, type VerdictKind, type VerdictStamp } from "./verdictStamp.ts";

/**
 * The merge gate, as pure rules. The decision to merge a PR used to be a shell
 * script holding a human admin's token: whoever could run the script (the
 * writer) could merge, and the token could also edit branch protection. Now the
 * bot decides, in code, with the app's credential that no turn or worker ever
 * sees (`application/mergeGate.ts` runs it, the `merge-gate` action of
 * `domain/githubAppAction.ts` asks for it). Nothing here talks to GitHub.
 *
 * It merges only when ALL hold, on the exact head sha the caller names:
 * the PR is open, not a draft and mergeable; every required check (default
 * `checks` and `gitleaks`) is green on that sha and none is red; and for a PR
 * that touches runtime code the latest `[review round N]` review of the head
 * ends `VERDICT: clean` and the latest `[verify]` comment ends
 * `VERDICT: verified` and names the sha. Review and verify words only count
 * from an account named in `attesters` (`MERGE_GATE_ATTESTERS`) that is neither
 * the PR's author nor the app itself: the writer can comment as the app, and the
 * repo is public, so anyone-but-the-author would let any GitHub user vouch. A
 * `[verify]` comment edited after it was posted refuses the merge, and a rename out of a
 * runtime path counts as touching it.
 *
 * Behind `MERGE_GATE_APP_VERDICTS` (default off, needs `MERGE_GATE_ROLE_TICKETS`) a verdict counts only as a comment of the app that
 * carries the bot's role stamp (`domain/verdictStamp.ts`: role, ticket id, dispatch id and the head sha the worker declared) AND whose
 * stamp matches the audit row the bot wrote for that comment id: a human login, an unstamped app comment, a stamp typed by a writer, a
 * stamp on another sha, a verdict by the wrong role, an edited comment and a verdict from the writer's own dispatch never count.
 *
 * Behind `MERGE_GATE_FLOW_AUDIT` (default off) every PR, docs-only ones too, also
 * needs the latest `[flow-audit]` comment of an attester (the same account rule)
 * to be a well-formed `VERDICT: clean` whose `HEAD:` line is the head
 * (`domain/flowAudit.ts`): the audit of the review flow, not of the code.
 */

import { isDocPath } from "./riskClass.ts";

/**
 * A PR whose every file is a plain doc file outside the steering paths needs no reviewer and no verifier (the self-fix guide's "review by risk",
 * `isDocPath` is the one rule `bin/risk-class.ts` uses too). Everything else is runtime for the gate: code, workflow, action and hook folders (a README there included), `bin/`, `tests/`, dashboard UI,
 * and every steering file (CLAUDE.md, AGENTS.md, SECURITY.md and ARCHITECTURE.md (the verifier brief's policy docs), skills, prompt guides, settings, mcp config, hooks), which fail closed whatever their lines say.
 * The files API carries no mode, so a mode-only change (`chmod +x`, a symlink) at a doc path is `runtime` for `bin/risk-class.ts` but invisible here: the two agree on every path, not on a mode.
 */
export const touchesRuntime = (files: readonly string[]): boolean => !files.every(isDocPath);

export type GatePr = {
  state: string;
  merged: boolean;
  draft: boolean;
  headSha: string;
  author: string;
  /** GitHub's `mergeable`: null while it is still being worked out. */
  mergeable: boolean | null;
  /** GitHub's `mergeable_state` (`dirty` = conflicts, `unknown` = not computed yet). */
  mergeState: string;
};
export type GateCheck = { name: string; status: string; conclusion: string | null };
/** `userType`: GitHub's `user.type` (`Bot` for an app, `User` for a person); absent = unknown, which `appVerdicts` treats as not a bot. */
export type GateReview = { login: string; body: string; commitId: string; userType?: string };
/** `edited`: the comment's `updated_at` is not its `created_at`. Anyone with write access can edit another's issue comment, keeping its author, so an edited `[verify]` proves nothing. */
export type GateComment = { login: string; body: string; edited?: boolean; userType?: string; /** GitHub's comment id: what a verdict stamp's audit row is looked up by. */ id?: number };

export type GateInput = {
  /** The sha the caller built and tested: the merge is pinned to it. */
  sha: string;
  pr: GatePr;
  files: readonly string[];
  /** False when GitHub gave fewer files than the PR changed (its list stops at 3000): what is missing may be runtime code, so the PR counts as runtime. */
  filesComplete?: boolean;
  checks: readonly GateCheck[];
  reviews: readonly GateReview[];
  comments: readonly GateComment[];
  requiredChecks: readonly string[];
  /** Accounts whose review / verify words count. Empty: nobody's do, so a runtime PR is refused: the repo is public, "anyone but the author" would let any GitHub user vouch. */
  attesters: readonly string[];
  /** The app's own login (`<slug>[bot]`). */
  botLogin: string;
  /**
   * `MERGE_GATE_APP_VERDICTS`: a review, verify or flow-audit counts only as a role-stamped comment of the app (see the header), so a
   * human login (a person's token in a worker's hands) can never satisfy the gate, nor can a writer (it can comment as the app, but
   * the bot stamps only a role ticket's comment). The attester list is then not used for the three verdicts. Absent = off; it needs
   * per-role tickets (`MERGE_GATE_ROLE_TICKETS`), which is what makes a stamp unforgeable.
   */
  appVerdicts?: boolean;
  /** The bot's audit rows of stamped verdicts for this PR's comments (`verdict_stamps`); read with `appVerdicts`. */
  stamps?: readonly VerdictStamp[];
  /** The dispatch of the writer that asked for the merge (its worker ticket's); a stamped verdict from that dispatch never counts. Absent for a turn's ticket. */
  writerDispatch?: string;
  /** `MERGE_GATE_FLOW_AUDIT`: also require a clean `[flow-audit]` comment on the head. Absent = off. */
  flowAudit?: boolean;
};

/** `merge` = go ahead; `pending` = not yet, ask again; `conflict` = merge the base in; `refused` = a real no. */
export type GateDecision =
  | { decision: "merge"; runtime: boolean }
  | { decision: "pending" | "conflict" | "refused"; reasons: string[] };

const lc = (s: string): string => s.toLowerCase();
const GOOD = new Set(["success", "neutral", "skipped"]);

/**
 * What a check name stands for on this sha. CI cancels a run when a newer push supersedes it, and a push-only run of
 * `checks` is skipped by its own `if:`, so a head usually carries cancelled and skipped runs next to the real one (13 of
 * the last 15 PR heads did): those say nothing either way and are set aside. Every other run speaks: any completed red
 * one refuses (a later green run of the same name does NOT hide it: anyone who can push a branch could post one),
 * any unfinished one waits. A name left with nothing but cancelled or skipped runs has not really run on this head.
 */
const verdictOf = (runs: readonly GateCheck[]): "good" | "running" | "none-cancelled" | "none-skipped" | { red: string } => {
  const decisive = runs.filter((c) => !(c.status === "completed" && (c.conclusion === "cancelled" || c.conclusion === "skipped")));
  const red = decisive.find((c) => c.status === "completed" && !GOOD.has(c.conclusion ?? ""));
  if (red) return { red: red.conclusion ?? "unknown" };
  if (decisive.some((c) => c.status !== "completed")) return "running";
  if (decisive.length === 0) return runs.some((c) => c.conclusion === "cancelled") ? "none-cancelled" : "none-skipped";
  return "good";
};

/** The last non-empty line of a body: where a verdict lives. */
const lastLine = (body: string): string =>
  body
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop() ?? "";

/** Does this body name the sha, in full or as a prefix of at least 7 hex digits? */
export const namesSha = (body: string, sha: string): boolean =>
  (lc(body).match(/\b[0-9a-f]{7,40}\b/g) ?? []).some((t) => lc(sha).startsWith(t));

const counts = (who: { login: string; userType?: string }, input: GateInput): boolean => {
  const l = lc(who.login);
  if (!l || l === lc(input.pr.author) || l === lc(input.botLogin)) return false;
  return input.attesters.some((a) => lc(a) === l);
};

/** The latest `[review round N]` review (highest N, the later one on a tie) from an account that counts. */
const latestReview = (input: GateInput): { round: number; review: GateReview } | undefined => {
  let best: { round: number; review: GateReview } | undefined;
  for (const review of input.reviews) {
    const m = review.body.match(/^\s*\[review round (\d+)\]/);
    if (!m || !counts({ login: review.login, ...(review.userType ? { userType: review.userType } : {}) }, input)) continue;
    const round = Number(m[1]);
    if (!best || round >= best.round) best = { round, review };
  }
  return best;
};

const reviewProblem = (input: GateInput): string | undefined => {
  const latest = latestReview(input);
  if (!latest) return "no `[review round N]` review from a named attester (MERGE_GATE_ATTESTERS; never the PR author or the app)";
  if (lc(latest.review.commitId) !== lc(input.sha)) return `the latest review (round ${latest.round}) was written on ${latest.review.commitId.slice(0, 7) || "an unknown commit"}, not the head ${input.sha.slice(0, 7)}`;
  if (!/^VERDICT:\s*clean\s*$/i.test(lastLine(latest.review.body))) return `the latest review (round ${latest.round}) does not end \`VERDICT: clean\``;
  return undefined;
};

const verifyProblem = (input: GateInput): string | undefined => {
  const latest = [...input.comments].reverse().find((c) => /^\s*\[verify\]/.test(c.body) && counts(c, input));
  if (!latest) return `no \`[verify]\` comment from a named attester (MERGE_GATE_ATTESTERS; never the PR author or the app)`;
  // Not skipped in favour of an older one: a verifier who said `verified`, then `not verified`, must not be undone by editing the second.
  if (latest.edited) return "the latest `[verify]` comment was edited after it was posted";
  if (!/^VERDICT:\s*verified\s*$/i.test(lastLine(latest.body))) return "the latest `[verify]` comment does not end `VERDICT: verified`";
  if (!namesSha(latest.body, input.sha)) return `the latest \`[verify]\` comment does not name the head ${input.sha.slice(0, 7)}`;
  return undefined;
};

const flowAuditCheck = (input: GateInput): string | undefined => {
  if (input.attesters.length === 0) return "MERGE_GATE_ATTESTERS names no account, so nobody's flow audit counts";
  const latest = [...input.comments].reverse().find((c) => c.body.trimStart().toLowerCase().startsWith(FLOW_AUDIT_MARKER) && counts(c, input));
  if (!latest) return `no ${FLOW_AUDIT_MARKER} comment from a named attester (MERGE_GATE_ATTESTERS; never the PR author or the app)`;
  if (latest.edited) return `the latest ${FLOW_AUDIT_MARKER} comment was edited after it was posted`;
  return flowAuditProblem(latest.body, input.sha);
};

const VERDICT_WORDS = /^\s*(\[review round \d+\]|\[verify\]|\[flow-audit\])/i;

/**
 * With `appVerdicts`: every verdict-marked review or comment from a NAMED ATTESTER that is not a Bot, named once, so the
 * refusal says why that person's words do not count. A stranger's comment is ignored (never refused for), or any GitHub
 * user could block any PR of a public repo with one comment.
 */
const humanVerdicts = (input: GateInput): string[] => {
  const humans = new Set<string>();
  for (const x of [...input.reviews, ...input.comments]) {
    if (VERDICT_WORDS.test(x.body) && lc(x.userType ?? "") !== "bot" && lc(x.login) !== lc(input.pr.author) && input.attesters.some((a) => lc(a) === lc(x.login))) humans.add(x.login);
  }
  return [...humans];
};

type Stamped = { kind: Exclude<VerdictKind, "other">; text: string; marker: StampMarker; commentId: number };

/**
 * With `appVerdicts`: the verdicts the bot stamped, and why anything else does not count. Only the app's own, unedited comments are
 * read; one counts when its marker parses and every field of it matches the bot's row for that comment id (`stamps`), and its kind
 * (`[review round N]`, `[verify]`, `[flow-audit]`) is the one its role may post. `problems` refuse the merge on their own: an edited
 * verdict, a verdict from the writer's own dispatch, a dispatch that holds two roles.
 */
const stampedVerdicts = (input: GateInput): { verdicts: Stamped[]; problems: string[]; unbacked: number } => {
  const verdicts: Stamped[] = [];
  const problems: string[] = [];
  const roles = new Map<string, Set<string>>();
  let unbacked = 0;
  for (const c of input.comments) {
    if (lc(c.login) !== lc(input.botLogin) || lc(c.userType ?? "") !== "bot") continue;
    const row = c.id === undefined ? undefined : input.stamps?.find((s) => s.commentId === c.id);
    // The bot's row says what the comment was when it posted it, whatever the body says now. `edited` is GitHub's updated_at != created_at at one-second resolution, so it is not trusted alone: the body must still hash to what the bot posted. A comment that was or is a verdict and no longer does refuses (it would otherwise be skipped, or worse counted, with an earlier verdict standing).
    if (row && (row.kind !== "other" || kindOf(c.body) !== "other") && (c.edited || row.bodyHash !== bodyHashOf(c.body))) {
      problems.push(`a ${row.role} comment (${row.ticketId}) was altered after the bot posted it: an altered verdict proves nothing`);
      continue;
    }
    const parsed = parseStamp(c.body);
    if (!parsed.ok) continue;
    if (!stampMatches(parsed.marker, row)) {
      // A verdict-shaped comment that carries a stamp the bot has no matching row for (a failed row write, or the row not yet written, or a typed marker) refuses: skipping it could leave an earlier positive verdict standing over a later negative one.
      if (!row && kindOf(parsed.text) !== "other") problems.push(`a ${kindOf(parsed.text)} comment (comment ${c.id ?? "?"}) carries a stamp the bot holds no record of: it cannot be told from a forged one, and an earlier verdict is not used instead`);
      unbacked++;
      continue;
    }
    const m = parsed.marker;
    roles.set(m.dispatchId, (roles.get(m.dispatchId) ?? new Set()).add(m.role));
    const kind = kindOf(parsed.text);
    if (kind === "other" || ROLE_OF_KIND[kind] !== m.role) continue;
    if (input.writerDispatch && m.dispatchId === input.writerDispatch) {
      problems.push(`a ${m.role} verdict came from ${m.dispatchId}, the writer's own dispatch: the writer never judges its own PR`);
      continue;
    }
    verdicts.push({ kind, text: parsed.text, marker: m, commentId: c.id as number });
  }
  // A stamped verdict whose comment is gone was deleted (anyone with write access can): the bot's row outlives it, and an earlier verdict on the head must not come back.
  const listed = new Set(input.comments.map((c) => c.id));
  for (const row of input.stamps ?? []) {
    // Only the head's: a verdict deleted on an older sha never blocks a later head. Any kind: a role comment edited into a verdict and then deleted must not hide.
    if (lc(row.sha) === lc(input.sha) && !listed.has(row.commentId)) problems.push(`a stamped ${row.role} comment (comment ${row.commentId}) was deleted from the PR on this head: a deleted verdict proves nothing, and an earlier one is not used instead`);
  }
  for (const [d, rs] of roles) if (rs.size > 1) problems.push(`${d} holds more than one verdict role (${[...rs].join(", ")}): a dispatch holds one`);
  return { verdicts, problems, unbacked };
};

const missing = (what: string, unbacked: number): string =>
  `no ${what} stamped by the bot for a role ticket (MERGE_GATE_APP_VERDICTS counts only the app's role-stamped comments${unbacked > 0 ? `; ${unbacked} app comment${unbacked === 1 ? " carries" : "s carry"} a stamp the bot has no matching record of` : ""})`;

/** The latest stamped verdict of a kind (reviews: highest round, later on a tie) and why it does not stand, if it does not. */
const appVerdictProblem = (
  input: GateInput,
  found: ReturnType<typeof stampedVerdicts>,
  kind: Stamped["kind"],
  check: (v: Stamped) => string | undefined,
): { problem?: string; verdict?: Stamped } => {
  let best: Stamped | undefined;
  let bestRound = -1;
  for (const v of found.verdicts) {
    if (v.kind !== kind) continue;
    const round = kind === "review" ? Number(v.text.match(/^\s*\[review round (\d+)\]/i)?.[1] ?? 0) : 0;
    if (!best || round >= bestRound) {
      best = v;
      bestRound = round;
    }
  }
  const what = { review: "`[review round N]` review", verify: "`[verify]` comment", "flow-audit": `${FLOW_AUDIT_MARKER} comment` }[kind];
  if (!best) return { problem: missing(what, found.unbacked) };
  if (lc(best.marker.sha) !== lc(input.sha)) return { problem: `the latest ${what} was stamped on ${best.marker.sha.slice(0, 7)}, not the head ${input.sha.slice(0, 7)}` };
  const problem = check(best);
  return { ...(problem ? { problem } : {}), verdict: best };
};

/** Every verdict the gate needs, judged on the stamps; the reasons to refuse, and which stamped dispatches judged. */
const appVerdictProblems = (input: GateInput, runtime: boolean): string[] => {
  const found = stampedVerdicts(input);
  const reasons = [...found.problems];
  const judged: Stamped[] = [];
  const take = (r: { problem?: string; verdict?: Stamped }): void => {
    if (r.problem) reasons.push(r.problem);
    if (r.verdict) judged.push(r.verdict);
  };
  if (runtime) {
    take(appVerdictProblem(input, found, "review", (v) => (/^VERDICT:\s*clean\s*$/i.test(lastLine(v.text)) ? undefined : "the latest stamped review does not end `VERDICT: clean`")));
    take(
      appVerdictProblem(input, found, "verify", (v) => {
        if (!/^VERDICT:\s*verified\s*$/i.test(lastLine(v.text))) return "the latest stamped `[verify]` comment does not end `VERDICT: verified`";
        return namesSha(v.text, input.sha) ? undefined : `the latest stamped \`[verify]\` comment does not name the head ${input.sha.slice(0, 7)}`;
      }),
    );
  }
  if (input.flowAudit) take(appVerdictProblem(input, found, "flow-audit", (v) => flowAuditProblem(v.text, input.sha)));
  // Defence in depth: the bot never gives two roles one dispatch, so two verdicts from one dispatch mean a doctored record.
  const byDispatch = new Map<string, Set<string>>();
  for (const v of judged) byDispatch.set(v.marker.dispatchId, (byDispatch.get(v.marker.dispatchId) ?? new Set()).add(v.kind));
  for (const [d, kinds] of byDispatch) if (kinds.size > 1) reasons.push(`${d} posted more than one of the verdicts (${[...kinds].join(", ")}): each is its own worker`);
  return reasons;
};

export const evaluateGate = (input: GateInput): GateDecision => {
  const { pr } = input;
  if (pr.merged || pr.state !== "open") return { decision: "refused", reasons: [`the PR is ${pr.merged ? "already merged" : pr.state}`] };
  if (pr.draft) return { decision: "refused", reasons: ["the PR is a draft"] };
  if (lc(pr.headSha) !== lc(input.sha)) return { decision: "pending", reasons: [`the PR head is ${pr.headSha.slice(0, 7)}, waiting for ${input.sha.slice(0, 7)} (pushed?)`] };
  if (pr.mergeable === false || pr.mergeState === "dirty") return { decision: "conflict", reasons: ["the PR conflicts with its base: merge the base in, resolve, push"] };

  const refused: string[] = [];
  const pending: string[] = [];
  const names = [...new Set(input.checks.map((c) => c.name))];
  for (const name of names) {
    const v = verdictOf(input.checks.filter((c) => c.name === name));
    const required = input.requiredChecks.includes(name);
    if (typeof v === "object") refused.push(`check ${name}: ${v.red}`);
    else if (v === "running") pending.push(`check ${name} is still running`);
    else if (v === "none-cancelled" && !required) refused.push(`check ${name}: cancelled`);
    else if (v !== "good" && required) pending.push(`required check ${name} has not run on this head (only ${v === "none-cancelled" ? "cancelled" : "skipped"} runs so far)`);
  }
  for (const name of input.requiredChecks) if (!names.includes(name)) pending.push(`required check ${name} has not appeared yet`);

  const runtime = input.filesComplete === false || touchesRuntime(input.files);
  if (input.files.length === 0) refused.push("the PR changes no files");
  if (input.appVerdicts) {
    // Role-stamped verdicts of the bot, from no attester list: the stamp is the identity. A named human's verdict words are refused outright.
    refused.push(...appVerdictProblems(input, runtime));
    for (const h of humanVerdicts(input)) refused.push(`a review, verify or flow-audit was posted by ${h}, a human account: MERGE_GATE_APP_VERDICTS counts the bot's role-stamped comments only`);
  } else {
    if (runtime && input.attesters.length === 0) refused.push("MERGE_GATE_ATTESTERS names no account, so nobody's review or verify counts for runtime code");
    else if (runtime) {
      const r = reviewProblem(input);
      if (r) refused.push(r);
      const v = verifyProblem(input);
      if (v) refused.push(v);
    }
    if (input.flowAudit) {
      const a = flowAuditCheck(input);
      if (a) refused.push(a);
    }
  }
  if (refused.length > 0) return { decision: "refused", reasons: refused };
  if (pending.length > 0) return { decision: "pending", reasons: [...new Set(pending)] };
  if (pr.mergeable === null || pr.mergeState === "unknown") return { decision: "pending", reasons: ["GitHub has not worked out yet whether the PR merges cleanly"] };
  return { decision: "merge", runtime };
};

/** `MERGE_GATE_REQUIRED_CHECKS` / `MERGE_GATE_ATTESTERS`: a comma list, blanks dropped. */
export const parseGateList = (v: string | undefined, fallback: readonly string[] = []): string[] => {
  const items = (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return items.length > 0 ? items : [...fallback];
};

export const DEFAULT_REQUIRED_CHECKS: readonly string[] = ["checks", "gitleaks"];
