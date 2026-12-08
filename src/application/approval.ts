/**
 * The one way the bot approves a PR: never on a PR that conflicts with its base, and never with an empty
 * body - the review carries the reason, so the approval says why on GitHub itself and the thread post
 * built from the outcome says the same thing.
 */
import { approvabilityOf, mergeabilityPending, UNKNOWN_MERGEABILITY_REASON } from "../domain/mergeability.ts";
import type { GitHubPort } from "./github.ts";

export type ApproveOutcome =
  | { readonly kind: "approved" }
  /** Not approved on purpose; `reason` is reportable ("conflicts with base"). */
  | { readonly kind: "skipped"; readonly reason: string }
  /** GitHub (or `gh`) refused. */
  | { readonly kind: "failed"; readonly error: string };

/** How often, and how far apart, a mergeability GitHub is still computing is asked again. */
export const MERGEABILITY_REFETCHES = 3;
export const MERGEABILITY_REFETCH_MS = 1500;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const approveGuarded = async (
  github: GitHubPort,
  url: string,
  reason: string,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<ApproveOutcome> => {
  if (github.mergeability) {
    let m = await github.mergeability(url);
    for (let i = 0; m && mergeabilityPending(m) && i < MERGEABILITY_REFETCHES; i++) {
      await wait(MERGEABILITY_REFETCH_MS);
      m = await github.mergeability(url);
    }
    // Unreadable is unknown, and unknown is not approvable.
    const verdict = m ? approvabilityOf(m) : { ok: false as const, reason: UNKNOWN_MERGEABILITY_REASON };
    if (!verdict.ok) return { kind: "skipped", reason: verdict.reason };
  }
  const res = await github.approve(url, reason);
  return res.ok ? { kind: "approved" } : { kind: "failed", error: res.error };
};

/** The thread line for an outcome: the verdict, the reason and the link. */
export const approvalLine = (url: string, out: ApproveOutcome, reason: string): string =>
  out.kind === "approved"
    ? `✅ approved ${url} - ${reason}`
    : out.kind === "skipped"
      ? `⏭️ not approving ${url} - ${out.reason}`
      : `⚠️ could not approve ${url} - ${out.error}`;
