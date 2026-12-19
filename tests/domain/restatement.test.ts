import { describe, expect, test } from "bun:test";
import { restates } from "../../src/domain/restatement.ts";

describe("restates", () => {
  const a = "The deploy is green, the migration ran on both regions and the dashboard shows the new build since this morning.";
  const b = "Deploy is green: the migration ran on both regions, and the dashboard now shows the new build since this morning.";

  test("the same answer in slightly different words is a restatement", () => {
    expect(restates(a, b)).toBe(true);
    expect(restates(b, a)).toBe(true);
  });

  test("a short meta line is never a restatement", () => {
    expect(restates(a, "reacted.")).toBe(false);
    expect(restates("reacted.", a)).toBe(false);
    expect(restates("The deploy is green and the migration ran fine.", "Reacted, the deploy is green and fine.")).toBe(false);
  });

  test("a long answer is kept when the closing text is a short summary reusing its words", () => {
    const prs =
      "Here is the list of open PRs in the repo: #12 fix login, #14 add export, #15 bump deps, #19 docs for the release, and #21 the new billing page which still waits for a review.";
    expect(restates(prs, "Reacted. There are five open PRs in the repo and one still waits for a review.")).toBe(false);
    const deploy =
      "Deploy report: us-east finished in 4 minutes and sg in 6, the migration ran on both regions, 2 alerts fired and cleared, ticket #431 tracks the slow query, next step is to rerun the backfill tomorrow.";
    expect(restates(deploy, "In short: the deploy is green and the migration ran on both regions.")).toBe(false);
    const triage =
      "Three jobs fail. The redis host is unreachable, so restart the tunnel. The migration locks the orders table, so run it off peak. The cache key schema changed, so bump the version. I did none of these yet.";
    expect(restates(triage, "The failing jobs: redis host unreachable, migration locks the orders table, cache key schema changed. Want me to fix them?")).toBe(false);
  });

  test("a negated sentence is not a restatement", () => {
    expect(restates(a, "The deploy is NOT green, the migration did not run on both regions and the dashboard shows the new build since this morning.")).toBe(false);
  });

  test("a different answer of similar length is not", () => {
    expect(restates(a, "I could not reach the billing service, so the invoice export is still pending until someone restarts it.")).toBe(false);
  });
});
