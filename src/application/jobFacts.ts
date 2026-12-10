/**
 * What a dispatch's job looks like from its claim and PR (the coordinator's lapsed `watch worker` re-arm reads it, see
 * `rearmPlan`): the claim bound to the dispatch is released, and the PRs of the job are merged or closed. A `branch:<name>`
 * claim names the PR by its head branch in the bot's own repo, a `journey:<id>` claim by the PR links the journey carries.
 * Only a PR created after the claim was taken counts, so an earlier PR of the same journey or branch name is not this job's. A `branch:` claim is looked up in the bot's own repo only.
 * Anything unreadable (no claim, `gh` failing) adds no fact, so it never refuses a re-arm.
 */
import { parsePrStates, type JobFacts } from "../domain/coordinator.ts";
import { isTimeoutRelease, type ClaimFacts } from "../domain/writerClaim.ts";
import type { CommandRunner } from "../infrastructure/llm/backgroundAgents.ts";

export type JobFactsDeps = {
  readonly claims: { readonly ofDispatch: (dispatchId: string) => readonly { claim: ClaimFacts; released: boolean; releasedWhy: string }[] };
  readonly journeyPrs: (journeyId: number) => readonly string[];
  readonly gh: CommandRunner;
};

/** At most this many PRs are asked of `gh` per dispatch; a job with more has unknown PR states (never "done"). */
const MAX_PR_LOOKUPS = 20;
/** A branch listing that comes back this full may have been cut off: unknown too. */
const BRANCH_LIST_LIMIT = 30;

const cutOff = (stdout: string): boolean => {
  try {
    const v: unknown = JSON.parse(stdout);
    return Array.isArray(v) && v.length >= BRANCH_LIST_LIMIT;
  } catch {
    return false;
  }
};

export const createJobFacts =
  (deps: JobFactsDeps) =>
  async (dispatchId: string): Promise<JobFacts> => {
    const rows = deps.claims.ofDispatch(dispatchId);
    // A release by a clock (24h bound, PR guard, never bound) says nothing about the work, so it is not "handed in".
    const claimReleased = rows.length > 0 && rows.every((r) => r.released && !isTimeoutRelease(r.releasedWhy));
    const asks: { readonly cmd: readonly string[]; readonly since: number }[] = [];
    for (const { claim } of rows) {
      const [kind, ...rest] = claim.key.split(":");
      const name = rest.join(":");
      if (kind === "branch" && name) asks.push({ cmd: ["gh", "pr", "list", "--head", name, "--state", "all", "--json", "state,createdAt", "--limit", String(BRANCH_LIST_LIMIT)], since: claim.createdAt });
      else if (kind === "journey" && /^\d+$/.test(name)) {
        for (const url of deps.journeyPrs(Number(name))) asks.push({ cmd: ["gh", "pr", "view", url, "--json", "state,createdAt"], since: claim.createdAt });
      }
    }
    // PRs left unasked, a lookup that failed or a listing cut off leave the states unknown: the PRs seen must not decide alone.
    const looked = asks.length > MAX_PR_LOOKUPS ? [] : await Promise.all(asks.map(async (a) => ({ ...(await deps.gh(a.cmd)), since: a.since })));
    const complete = asks.length <= MAX_PR_LOOKUPS && looked.every((o) => o.code === 0 && !cutOff(o.stdout));
    const prs = complete ? looked.flatMap((o) => parsePrStates(o.stdout, o.since)) : [];
    return { ...(prs.length > 0 ? { prs } : {}), ...(claimReleased ? { claimReleased } : {}) };
  };
