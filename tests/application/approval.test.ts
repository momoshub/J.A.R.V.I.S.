import { describe, expect, test } from "bun:test";
import { approvalLine, approveGuarded } from "../../src/application/approval.ts";
import type { GitHubPort } from "../../src/application/github.ts";
import type { Mergeability } from "../../src/domain/mergeability.ts";

const URL = "https://github.com/o/r/pull/1";
const noWait = async () => {};

const port = (answers: (Mergeability | undefined)[], bodies: string[] = []): GitHubPort & { asked: () => number } => {
  let i = 0;
  return {
    whoami: async () => undefined,
    reviewDecision: async () => undefined,
    approve: async (_url, body) => {
      bodies.push(body);
      return { ok: true };
    },
    mergeability: async () => answers[Math.min(i++, answers.length - 1)],
    asked: () => i,
  };
};

describe("approveGuarded", () => {
  test("approves a clean PR with the reason as the review body", async () => {
    const bodies: string[] = [];
    const out = await approveGuarded(port([{ mergeable: true, state: "clean" }], bodies), URL, "no blockers", noWait);
    expect(out).toEqual({ kind: "approved" });
    expect(bodies).toEqual(["no blockers"]);
  });

  test("skips a PR that conflicts with its base and never calls approve", async () => {
    const bodies: string[] = [];
    const out = await approveGuarded(port([{ mergeable: false, state: "dirty" }], bodies), URL, "no blockers", noWait);
    expect(out).toEqual({ kind: "skipped", reason: "conflicts with base" });
    expect(bodies).toEqual([]);
  });

  test("a mergeability still computing is asked again, then decides", async () => {
    const p = port([{ mergeable: null, state: "unknown" }, { mergeable: true, state: "clean" }]);
    expect((await approveGuarded(p, URL, "ok", noWait)).kind).toBe("approved");
    expect(p.asked()).toBe(2);
  });

  test("still unknown after the re-fetches is not approvable", async () => {
    const p = port([{ mergeable: null, state: "unknown" }]);
    const out = await approveGuarded(p, URL, "ok", noWait);
    expect(out).toEqual({ kind: "skipped", reason: "could not tell whether it conflicts with base" });
    expect(p.asked()).toBe(4);
  });

  test("unreadable is unknown, so not approvable", async () => {
    expect((await approveGuarded(port([undefined]), URL, "ok", noWait)).kind).toBe("skipped");
  });

  test("a port without a mergeability read approves as before, still with a body", async () => {
    const bodies: string[] = [];
    const p: GitHubPort = { whoami: async () => undefined, reviewDecision: async () => undefined, approve: async (_u, b) => (bodies.push(b), { ok: true }) };
    expect(await approveGuarded(p, URL, "why", noWait)).toEqual({ kind: "approved" });
    expect(bodies).toEqual(["why"]);
  });

  test("a refusal from GitHub is a failure with its error", async () => {
    const p: GitHubPort = { whoami: async () => undefined, reviewDecision: async () => undefined, approve: async () => ({ ok: false, error: "own PR" }) };
    expect(await approveGuarded(p, URL, "why", noWait)).toEqual({ kind: "failed", error: "own PR" });
  });
});

describe("approvalLine", () => {
  test("says the verdict, the reason and the link", () => {
    expect(approvalLine(URL, { kind: "approved" }, "clean")).toBe(`✅ approved ${URL} - clean`);
    expect(approvalLine(URL, { kind: "skipped", reason: "conflicts with base" }, "clean")).toBe(`⏭️ not approving ${URL} - conflicts with base`);
    expect(approvalLine(URL, { kind: "failed", error: "nope" }, "clean")).toBe(`⚠️ could not approve ${URL} - nope`);
  });
});
