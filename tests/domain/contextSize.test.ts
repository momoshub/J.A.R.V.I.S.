import { describe, expect, test } from "bun:test";
import { contextNotice, contextTokens, DEFAULT_CONTEXT_WARN_TOKENS, overContextLimit, turnCostNote } from "../../src/domain/contextSize.ts";

const big = { inputTokens: 100, cacheReadTokens: 8_500_000, cacheWriteTokens: 20_000, costUsd: 22.4, calls: 18 };

describe("contextSize", () => {
  test("averages the prompt over the turn's calls", () => {
    expect(contextTokens(big)).toBe(Math.round(8_520_100 / 18));
    expect(contextTokens({ ...big, calls: undefined })).toBe(8_520_100);
    expect(contextTokens({ ...big, calls: 0 })).toBe(8_520_100);
  });
  test("over the limit only above it, and never with a limit of 0", () => {
    const at = { ...big, cacheReadTokens: 250_000, inputTokens: 0, cacheWriteTokens: 0, calls: 1 };
    expect(overContextLimit(at, DEFAULT_CONTEXT_WARN_TOKENS)).toBe(false);
    expect(overContextLimit({ ...at, inputTokens: 1 }, DEFAULT_CONTEXT_WARN_TOKENS)).toBe(true);
    expect(overContextLimit(big, 0)).toBe(false);
  });
  test("notice names the size, the limit and the way out", () => {
    const text = contextNotice(big, 250_000);
    expect(text).toContain("473.3k");
    expect(text).toContain("250k");
    expect(text).toContain("fresh thread");
  });
  test("journey note carries usd, context, cache read and calls", () => {
    expect(turnCostNote(big)).toBe("turn $22.40 · ctx 473.3k · cache read 8.5M · 18 calls");
    expect(turnCostNote({ ...big, calls: undefined })).toContain("1 call");
    expect(turnCostNote({ ...big, calls: undefined })).not.toContain("1 calls");
  });
});
