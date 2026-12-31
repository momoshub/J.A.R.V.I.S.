import { beforeEach, describe, expect, test } from "bun:test";
import { openDatabase, type DbClient } from "../../src/infrastructure/db/client.ts";
import { migrate } from "../../src/infrastructure/db/schema.ts";
import { createUsageRepo, type UsageEntry, type UsageRepo } from "../../src/infrastructure/db/usageRepo.ts";

const run = (over: Partial<UsageEntry> = {}): UsageEntry => ({
  slackUserId: "U1",
  kind: "chat",
  channelId: "C1",
  model: "claude-opus-5-5",
  payer: "bot",
  inputTokens: 10,
  outputTokens: 100,
  cacheRead: 1000,
  cacheWrite: 500,
  costUsd: 0.25,
  durationMs: 2000,
  ...over,
});

let db: DbClient;
let usage: UsageRepo;

beforeEach(() => {
  db = openDatabase(":memory:");
  usage = createUsageRepo(db);
});

describe("usageRepo", () => {
  test("an empty table totals to zero rather than nothing", () => {
    expect(usage.totals(0)).toEqual({
      runs: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      durationMs: 0,
    });
  });

  test("totals add up over the window, and only over the window", () => {
    usage.add(run(), 1_000);
    usage.add(run({ costUsd: 0.75 }), 2_000);
    usage.add(run({ costUsd: 9 }), 100); // before the window

    const t = usage.totals(1_000);
    expect(t.runs).toBe(2);
    expect(t.costUsd).toBeCloseTo(1, 6);
    expect(t.outputTokens).toBe(200);
  });

  test("per person, dearest first", () => {
    usage.add(run({ slackUserId: "U1", costUsd: 1 }), 10);
    usage.add(run({ slackUserId: "U2", costUsd: 3 }), 10);
    usage.add(run({ slackUserId: "U2", costUsd: 1 }), 10);

    const rows = usage.byUser(0);
    expect(rows.map((r) => r.key)).toEqual(["U2", "U1"]);
    expect(rows[0]?.runs).toBe(2);
    expect(rows[0]?.costUsd).toBeCloseTo(4, 6);
  });

  test("per command, with chat and workflow counted like any other kind", () => {
    usage.add(run({ kind: "review", costUsd: 5 }), 10);
    usage.add(run({ kind: "chat", costUsd: 2 }), 10);
    usage.add(run({ kind: "workflow", costUsd: 1 }), 10);

    expect(usage.byKind(0).map((r) => r.key)).toEqual(["review", "chat", "workflow"]);
  });

  test("a run nobody can be attributed to is still recorded", () => {
    usage.add(run({ slackUserId: "" }), 10);
    expect(usage.count()).toBe(1);
    expect(usage.byUser(0)[0]?.key).toBe("");
  });

  test("the newest run, overall or of one kind, with a same-millisecond tie going to the later insert", () => {
    expect(usage.newest()).toBeUndefined();
    expect(usage.newest("chat")).toBeUndefined();
    usage.add(run({ kind: "chat", model: "claude-opus-5-5" }), 10);
    usage.add(run({ kind: "chat", model: "claude-sonnet-5-5" }), 20);
    usage.add(run({ kind: "pal", model: "claude-haiku-4-5-20251001" }), 30);
    usage.add(run({ kind: "gate", model: "claude-haiku-4-5-20251001" }), 30);
    expect(usage.newest()).toEqual({ model: "claude-haiku-4-5-20251001", kind: "gate", at: 30 });
    expect(usage.newest("chat")).toEqual({ model: "claude-sonnet-5-5", kind: "chat", at: 20 });
    expect(usage.newest("review")).toBeUndefined();
  });

  test("breaks prompt tokens down by turn kind and context mode, leaving out rows that are not thread turns", () => {
    usage.add(run({ turnKind: "watch", contextMode: "fresh", contextTokens: 40_000, inputTokens: 0, cacheRead: 40_000, cacheWrite: 0 }), 1);
    usage.add(run({ turnKind: "watch", contextMode: "fresh", contextTokens: 60_000, inputTokens: 0, cacheRead: 60_000, cacheWrite: 0 }), 2);
    usage.add(run({ turnKind: "watch", contextMode: "resume", contextTokens: 150_000, inputTokens: 0, cacheRead: 300_000, cacheWrite: 0, escalated: true }), 3);
    usage.add(run({ kind: "gate" }), 4);
    expect(usage.byTurnKind(0)).toEqual([
      { turnKind: "watch", contextMode: "resume", runs: 1, promptTokens: 300_000, outputTokens: 100, avgContextTokens: 150_000, escalated: 1 },
      { turnKind: "watch", contextMode: "fresh", runs: 2, promptTokens: 100_000, outputTokens: 200, avgContextTokens: 50_000, escalated: 0 },
    ]);
    expect(usage.byTurnKind(5)).toEqual([]);
  });

  test("the turn routing migration is additive and reruns as a no-op", () => {
    migrate(db);
    const cols = (t: string) => db.query<{ name: string }, []>(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    expect(cols("llm_usage")).toEqual(expect.arrayContaining(["turn_kind", "context_mode", "context_tokens", "escalated"]));
    expect(cols("thread_sessions")).toContain("ctx_tokens");
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBeGreaterThanOrEqual(65);
  });
});
