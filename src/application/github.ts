/**
 * GitHub port - the PR actions the bot takes itself, without going through the
 * brain.
 *
 * The `quick-review` command approves up front as a fixed, unconditional step: it is
 * not a judgement call, so it must not wait on a model that first spends half a
 * minute reading the PR. The concrete implementation shells out to `gh`.
 */

import type { CiStatus, PrState } from "../domain/ciGate.ts";
import type { Reviewer } from "../domain/types.ts";
import type { Mergeability } from "../domain/mergeability.ts";

export type ApproveResult =
  /** The approval was submitted. */
  | { ok: true }
  /** GitHub (or `gh`) refused - e.g. approving your own PR. `error` is reportable. */
  | { ok: false; error: string };

export type { Reviewer } from "../domain/types.ts";

/** What `quick-review` needs to know about a PR to gate it on CI. */
export type PrSnapshot = {
  readonly state: PrState;
  readonly ci: CiStatus;
  /** GitHub's own verdict (`CHANGES_REQUESTED`, `APPROVED`, ...); undefined when none. */
  readonly decision?: string;
  /** The state of the latest review by the authenticated account, if it has one. */
  readonly mine?: string;
  /**
   * The state of the latest review by the account that APPROVES, when that is
   * not the account `mine` speaks for (a review whose comments go out as the
   * app and whose approval as the human). Absent: `mine` is both.
   */
  readonly mineApproval?: string;
};

export type GitHubPort = {
  /** Submit an approving review whose body is `body` (the reason - never empty) on a PR url. Never throws. */
  approve: (prUrl: string, body: string) => Promise<ApproveResult>;
  /**
   * Whether the PR merges cleanly into its base, or undefined when it cannot be read. Never throws.
   * Absent: approvals are not gated on conflicts.
   */
  mergeability?: (prUrl: string) => Promise<Mergeability | undefined>;
  /**
   * GitHub's own verdict on a PR - `CHANGES_REQUESTED`, `APPROVED`, and so on.
   * Undefined when it cannot be read. Asked before approving after a review, so
   * the decision rests on what is actually recorded rather than on what we
   * think the review said.
   */
  reviewDecision: (prUrl: string) => Promise<string | undefined>;
  /**
   * The PR author's login, or undefined when it cannot be read. Never throws.
   * Asked before approving up front, because some authors (a coding agent) are
   * held for a review whatever their repository is on.
   */
  author?: (prUrl: string) => Promise<string | undefined>;
  /**
   * Submit a request-changes review with this body. Never throws. Optional so a
   * port without it keeps the review exactly as it was (no CI gate).
   */
  requestChanges?: (prUrl: string, body: string) => Promise<ApproveResult>;
  /**
   * State, CI and our own latest review of a PR, or undefined when it cannot be
   * read. Never throws. Absent: `quick-review` has no CI gate.
   */
  snapshot?: (prUrl: string) => Promise<PrSnapshot | undefined>;
  /**
   * The commit the PR's head is at, or undefined when it cannot be read. Never
   * throws. What a review that starts by itself is deduped on: one per head.
   */
  headSha?: (prUrl: string) => Promise<string | undefined>;
  /**
   * The PR's state and head commit, or undefined when it cannot be read. Never throws. What the
   * review rounds poll: a head nobody reviewed yet is a push.
   */
  prHead?: (prUrl: string) => Promise<{ state: "OPEN" | "MERGED" | "CLOSED"; headSha: string } | undefined>;
  /** The authenticated account, or undefined if it cannot be resolved. Never throws. */
  whoami: () => Promise<Reviewer | undefined>;
};
