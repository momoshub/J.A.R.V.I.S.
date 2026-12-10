/**
 * What a dispatch's job looks like from its claim and PR (the coordinator's lapsed `watch worker` re-arm reads it, see
 * `rearmPlan`): the claim bound to the dispatch is released, and the PRs of the job are merged or closed. A `branch:<name>`
 * claim names the PR by its head branch in the bot's own repo, a `journey:<id>` claim by the PR links the journey carries.
 * Anything unreadable (no claim, `gh` failing) adds no fact, so it never refuses a re-arm.
 */
import { parsePrStates, type JobFacts } from "../domain/coordinator.ts";
import type { ClaimFacts } from "../domain/writerClaim.ts";
import type { CommandRunner } from "../infrastructure/llm/backgroundAgents.ts";

export type JobFactsDeps = {
  readonly claims: { readonly ofDispatch: (dispatchId: string) => readonly { claim: ClaimFacts; released: boolean }[] };
  readonly journeyPrs: (journeyId: number) => readonly string[];
  readonly gh: CommandRunner;
};

/** At most this many PRs are asked of `gh` per dispatch. */
const MAX_PR_LOOKUPS = 5;

export const createJobFacts =
  (deps: JobFactsDeps) =>
  async (dispatchId: string): Promise<JobFacts> => {
    const rows = deps.claims.ofDispatch(dispatchId);
    const claimReleased = rows.length > 0 && rows.every((r) => r.released);
    const asks: (readonly string[])[] = [];
    for (const { claim } of rows) {
      const [kind, ...rest] = claim.key.split(":");
      const name = rest.join(":");
      if (kind === "branch" && name) asks.push(["gh", "pr", "list", "--head", name, "--state", "all", "--json", "state", "--limit", "5"]);
      else if (kind === "journey" && /^\d+$/.test(name)) {
        for (const url of deps.journeyPrs(Number(name))) asks.push(["gh", "pr", "view", url, "--json", "state"]);
      }
    }
    const looked = await Promise.all(asks.slice(0, MAX_PR_LOOKUPS).map((cmd) => deps.gh(cmd)));
    // One lookup that failed leaves the PR states unknown: a merged PR beside it must not decide alone.
    const prs = looked.every((o) => o.code === 0) ? looked.flatMap((o) => parsePrStates(o.stdout)) : [];
    return { ...(prs.length > 0 ? { prs } : {}), ...(claimReleased ? { claimReleased } : {}) };
  };
