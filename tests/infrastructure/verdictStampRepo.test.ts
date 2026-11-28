import { describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createVerdictStampRepo } from "../../src/infrastructure/db/verdictStampRepo.ts";
import type { VerdictStamp } from "../../src/domain/verdictStamp.ts";

const stamp: VerdictStamp = { repo: "Acme/Repo", number: 7, commentId: 42, ticketId: "a1b2c3d4", role: "verifier", dispatchId: "ctx_v1", sha: "A".repeat(40), kind: "verify", createdAt: 5, bodyHash: "f".repeat(64) };

describe("verdict stamp repo", () => {
  test("one audit row per stamped comment, found by repo (case-insensitive) and comment id", () => {
    const db = openDatabase(":memory:");
    const repo = createVerdictStampRepo(db);
    repo.add(stamp);
    expect(repo.byComment("acme/repo", 42)).toEqual({ ...stamp, repo: "acme/repo", sha: "a".repeat(40) });
    expect(repo.byComment("acme/repo", 43)).toBeUndefined();
    expect(repo.byComment("other/repo", 42)).toBeUndefined();
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBeGreaterThanOrEqual(56);
  });

  test("the first row of a comment stays: a repeated add never rewrites an audit row", () => {
    const repo = createVerdictStampRepo(openDatabase(":memory:"));
    repo.add(stamp);
    repo.add({ ...stamp, role: "reviewer", dispatchId: "ctx_other" });
    expect(repo.byComment("acme/repo", 42)).toMatchObject({ role: "verifier", dispatchId: "ctx_v1" });
  });

  test("a PR's stamps, oldest first", () => {
    const repo = createVerdictStampRepo(openDatabase(":memory:"));
    repo.add({ ...stamp, commentId: 2, createdAt: 9 });
    repo.add({ ...stamp, commentId: 1, createdAt: 3 });
    repo.add({ ...stamp, commentId: 3, number: 8 });
    expect(repo.ofPr("acme/repo", 7).map((s) => s.commentId)).toEqual([1, 2]);
  });
});
