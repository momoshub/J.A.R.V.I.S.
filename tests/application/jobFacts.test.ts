import { describe, expect, test } from "bun:test";
import { createJobFacts } from "../../src/application/jobFacts.ts";
import type { ClaimFacts } from "../../src/domain/writerClaim.ts";

const claim = (key: string): ClaimFacts => ({ id: 1, key, dispatchId: "ctx_w1", channelId: "C1", threadTs: "1.1", actor: "a", createdAt: 0 });

const mk = (rows: { claim: ClaimFacts; released: boolean }[], gh: Record<string, { code: number; stdout: string }>, prs: readonly string[] = []) => {
  const asked: string[][] = [];
  const facts = createJobFacts({
    claims: { ofDispatch: () => rows },
    journeyPrs: () => prs,
    gh: async (cmd) => {
      asked.push([...cmd]);
      const r = gh[cmd.slice(0, 3).join(" ")] ?? { code: 1, stdout: "" };
      return { ...r, stderr: "" };
    },
  });
  return { facts, asked };
};

describe("createJobFacts", () => {
  test("a branch claim asks for the PR by its head branch; merged and released both show", async () => {
    const { facts, asked } = mk([{ claim: claim("branch:fix/x"), released: true }], { "gh pr list": { code: 0, stdout: '[{"state":"MERGED"}]' } });
    expect(await facts("ctx_w1")).toEqual({ prs: ["merged"], claimReleased: true });
    expect(asked[0]).toContain("fix/x");
  });
  test("a journey claim asks for each PR link the journey carries", async () => {
    const { facts } = mk([{ claim: claim("journey:7"), released: false }], { "gh pr view": { code: 0, stdout: '{"state":"CLOSED"}' } }, ["https://github.com/o/r/pull/1"]);
    expect(await facts("ctx_w1")).toEqual({ prs: ["closed"] });
  });
  test("a live claim with an open PR says nothing that refuses", async () => {
    const { facts } = mk([{ claim: claim("branch:fix/x"), released: false }], { "gh pr list": { code: 0, stdout: '[{"state":"OPEN"}]' } });
    expect(await facts("ctx_w1")).toEqual({ prs: ["open"] });
  });
  test("a bug claim, no claim, or a failing gh adds no fact", async () => {
    expect(await mk([{ claim: claim("bug:71"), released: false }], {}).facts("ctx_w1")).toEqual({});
    expect(await mk([], {}).facts("ctx_w1")).toEqual({});
    expect(await mk([{ claim: claim("branch:fix/x"), released: false }], {}).facts("ctx_w1")).toEqual({});
  });
  test("one failed lookup leaves the PR states unknown", async () => {
    const { facts } = mk(
      [{ claim: claim("journey:7"), released: false }],
      { "gh pr view": { code: 0, stdout: '{"state":"MERGED"}' } },
      ["https://github.com/o/r/pull/1"],
    );
    const bad = createJobFacts({
      claims: { ofDispatch: () => [{ claim: claim("journey:7"), released: false }] },
      journeyPrs: () => ["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"],
      gh: async (cmd) => (cmd[3]?.endsWith("/2") ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: '{"state":"MERGED"}', stderr: "" }),
    });
    expect(await facts("ctx_w1")).toEqual({ prs: ["merged"] });
    expect(await bad("ctx_w1")).toEqual({});
  });
});
