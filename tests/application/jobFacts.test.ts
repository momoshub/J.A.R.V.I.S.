import { describe, expect, test } from "bun:test";
import { createJobFacts } from "../../src/application/jobFacts.ts";
import { RELEASE_WHY, type ClaimFacts } from "../../src/domain/writerClaim.ts";

const T = Date.UTC(2026, 11, 1);
const AFTER = new Date(T + 3_600_000).toISOString();
const BEFORE = new Date(T - 3_600_000).toISOString();
const claim = (key: string): ClaimFacts => ({ id: 1, key, dispatchId: "ctx_w1", channelId: "C1", threadTs: "1.1", actor: "a", createdAt: T });
const row = (key: string, released = false, releasedWhy = "") => ({ claim: claim(key), released, releasedWhy });
const prs = (...s: [string, string][]) => JSON.stringify(s.map(([state, createdAt]) => ({ state, createdAt })));

const mk = (
  rows: ReturnType<typeof row>[],
  gh: Record<string, { code: number; stdout: string }>,
  journeyPrs: readonly string[] = [],
  more: Partial<Parameters<typeof createJobFacts>[0]> = {},
) => {
  const asked: string[][] = [];
  const facts = createJobFacts({
    claims: { ofDispatch: () => rows },
    journeyPrs: () => journeyPrs,
    ...more,
    gh: async (cmd) => {
      asked.push([...cmd]);
      return { ...(gh[cmd.slice(0, 3).join(" ")] ?? { code: 1, stdout: "" }), stderr: "" };
    },
  });
  return { facts, asked };
};

describe("createJobFacts", () => {
  test("a claimed journey that is done or dropped is a finished job, an open one is not", async () => {
    for (const status of ["dropped", "done"] as const) {
      expect(await mk([row("journey:208")], {}, [], { journeyStatus: () => status }).facts("ctx_w1")).toEqual({ journeyEnded: true });
    }
    for (const status of ["planned", "doing", "blocked", undefined] as const) {
      expect(await mk([row("journey:208")], {}, [], { journeyStatus: () => status }).facts("ctx_w1")).toEqual({});
    }
    // asked of the claim's own journey id, and a bug or branch claim never reads one
    const ids: number[] = [];
    await mk([row("journey:208"), row("bug:73")], {}, [], { journeyStatus: (id) => (ids.push(id), "doing") }).facts("ctx_w1");
    expect(ids).toEqual([208]);
  });
  test("a branch claim whose lease ran out still sees the PR closed in another repo of the owner", async () => {
    const cmds = { "gh search prs": { code: 0, stdout: prs(["CLOSED", AFTER]) } };
    const { facts, asked } = mk([row("branch:hotfix-x", true, RELEASE_WHY.boundRanOut)], { ...cmds, "gh pr list": { code: 0, stdout: "[]" } }, [], { owners: ["acme"] });
    expect(await facts("ctx_w1")).toEqual({ prs: ["closed"] });
    const search = asked.find((c) => c[1] === "search");
    expect(search).toEqual(["gh", "search", "prs", "--owner", "acme", "--head", "hotfix-x", "--json", "state,createdAt", "--limit", "30"]);
  });
  test("an open PR in the other repo keeps a merged one here from reading as done; a failed search leaves the states unknown", async () => {
    const own = { code: 0, stdout: prs(["MERGED", AFTER]) };
    const open = mk([row("branch:fix/x")], { "gh pr list": own, "gh search prs": { code: 0, stdout: prs(["OPEN", AFTER]) } }, [], { owners: ["acme"] });
    expect(await open.facts("ctx_w1")).toEqual({ prs: ["merged", "open"] });
    const down = mk([row("branch:fix/x")], { "gh pr list": own, "gh search prs": { code: 1, stdout: "" } }, [], { owners: ["acme"] });
    expect(await down.facts("ctx_w1")).toEqual({});
  });
  test("no owners configured: only the bot's own repo is asked, as before", async () => {
    const { facts, asked } = mk([row("branch:fix/x")], { "gh pr list": { code: 0, stdout: prs(["OPEN", AFTER]) } });
    await facts("ctx_w1");
    expect(asked.map((c) => c[1])).toEqual(["pr"]);
  });
  test("a repeated or empty owner is asked once, or not at all", async () => {
    const { facts, asked } = mk([row("branch:fix/x")], { "gh pr list": { code: 0, stdout: "[]" }, "gh search prs": { code: 0, stdout: "[]" } }, [], { owners: ["acme", "acme", ""] });
    await facts("ctx_w1");
    expect(asked.map((c) => c[1])).toEqual(["pr", "search"]);
  });
  test("a branch claim asks for the PR by its head branch; merged and a release by the worker's end both show", async () => {
    const { facts, asked } = mk([row("branch:fix/x", true, "its worker ended")], { "gh pr list": { code: 0, stdout: prs(["MERGED", AFTER]) } });
    expect(await facts("ctx_w1")).toEqual({ prs: ["merged"], claimReleased: true });
    expect(asked[0]).toContain("fix/x");
  });
  test("a journey claim asks for each PR link the journey carries", async () => {
    const { facts } = mk([row("journey:7")], { "gh pr view": { code: 0, stdout: JSON.stringify({ state: "CLOSED", createdAt: AFTER }) } }, ["https://github.com/o/r/pull/1"]);
    expect(await facts("ctx_w1")).toEqual({ prs: ["closed"] });
  });
  test("a live claim with an open PR says nothing that refuses", async () => {
    const { facts } = mk([row("branch:fix/x")], { "gh pr list": { code: 0, stdout: prs(["OPEN", AFTER]) } });
    expect(await facts("ctx_w1")).toEqual({ prs: ["open"] });
  });
  test("a PR that predates the claim is not this job's: an older merged journey PR or branch-name reuse adds no fact", async () => {
    const view = { "gh pr view": { code: 0, stdout: JSON.stringify({ state: "MERGED", createdAt: BEFORE }) } };
    expect(await mk([row("journey:7")], view, ["https://github.com/o/r/pull/1"]).facts("ctx_w1")).toEqual({});
    expect(await mk([row("branch:fix/x")], { "gh pr list": { code: 0, stdout: prs(["MERGED", BEFORE]) } }).facts("ctx_w1")).toEqual({});
    // the old one beside the job's own open one: only the open one counts
    expect(await mk([row("branch:fix/x")], { "gh pr list": { code: 0, stdout: prs(["MERGED", BEFORE], ["OPEN", AFTER]) } }).facts("ctx_w1")).toEqual({ prs: ["open"] });
  });
  test("a claim released by a clock (24h bound, PR guard, never bound) is not a finished job; one released by the holder or the worker's end is", async () => {
    for (const why of [RELEASE_WHY.boundRanOut, RELEASE_WHY.prGuardRanOut, RELEASE_WHY.neverBound]) {
      expect(await mk([row("bug:71", true, why)], {}).facts("ctx_w1")).toEqual({});
    }
    for (const why of ["its worker ended", "released by its thread", "released by the owner", RELEASE_WHY.workerGone]) {
      expect(await mk([row("bug:71", true, why)], {}).facts("ctx_w1")).toEqual({ claimReleased: true });
    }
    // one claim still live: not released
    expect(await mk([row("bug:71", true, "its worker ended"), row("branch:fix/x")], {}).facts("ctx_w1")).toEqual({});
  });
  test("no claim, a bug claim or a failing gh adds no fact", async () => {
    expect(await mk([row("bug:71")], {}).facts("ctx_w1")).toEqual({});
    expect(await mk([], {}).facts("ctx_w1")).toEqual({});
    expect(await mk([row("branch:fix/x")], {}).facts("ctx_w1")).toEqual({});
  });
  test("a journey with more PRs than are looked up has unknown states: 5 merged and a 6th open must not read as done", async () => {
    const links = Array.from({ length: 21 }, (_, i) => `https://github.com/o/r/pull/${i + 1}`);
    const { facts, asked } = mk([row("journey:7")], { "gh pr view": { code: 0, stdout: JSON.stringify({ state: "MERGED", createdAt: AFTER }) } }, links);
    expect(await facts("ctx_w1")).toEqual({});
    expect(asked).toEqual([]);
    // all of them looked up, however many: six PRs, five merged and the open one seen
    const six = links.slice(0, 6);
    const open = mk([row("journey:7")], {}, six);
    const f = createJobFacts({
      claims: { ofDispatch: () => [row("journey:7")] },
      journeyPrs: () => six,
      gh: async (cmd) => ({ code: 0, stdout: JSON.stringify({ state: cmd[3]?.endsWith("/6") ? "OPEN" : "MERGED", createdAt: AFTER }), stderr: "" }),
    });
    expect(open).toBeDefined();
    expect(await f("ctx_w1")).toEqual({ prs: ["merged", "merged", "merged", "merged", "merged", "open"] });
  });
  test("a branch listing cut off at its limit has unknown states", async () => {
    const full = prs(...Array.from({ length: 30 }, () => ["MERGED", AFTER] as [string, string]));
    expect(await mk([row("branch:fix/x")], { "gh pr list": { code: 0, stdout: full } }).facts("ctx_w1")).toEqual({});
  });
  test("one failed lookup leaves the PR states unknown", async () => {
    const bad = createJobFacts({
      claims: { ofDispatch: () => [row("journey:7")] },
      journeyPrs: () => ["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"],
      gh: async (cmd) => (cmd[3]?.endsWith("/2") ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: JSON.stringify({ state: "MERGED", createdAt: AFTER }), stderr: "" }),
    });
    expect(await bad("ctx_w1")).toEqual({});
  });
});
