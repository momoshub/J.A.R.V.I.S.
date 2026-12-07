import { describe, expect, test } from "bun:test";
import { approvabilityOf, mergeabilityFromGh, mergeabilityPending } from "../../src/domain/mergeability.ts";

describe("approvabilityOf", () => {
  test("a clean PR is approvable", () => {
    expect(approvabilityOf({ mergeable: true, state: "clean" })).toEqual({ ok: true });
    expect(approvabilityOf({ mergeable: true, state: "blocked" })).toEqual({ ok: true });
  });
  test("a conflict is never approvable, whichever field says it", () => {
    expect(approvabilityOf({ mergeable: false, state: "dirty" })).toEqual({ ok: false, reason: "conflicts with base" });
    expect(approvabilityOf({ mergeable: false, state: "unknown" })).toEqual({ ok: false, reason: "conflicts with base" });
    expect(approvabilityOf({ mergeable: null, state: "dirty" })).toEqual({ ok: false, reason: "conflicts with base" });
  });
  test("unknown is not approvable", () => {
    expect(approvabilityOf({ mergeable: null, state: "unknown" }).ok).toBe(false);
    expect(approvabilityOf({ mergeable: true, state: "unknown" }).ok).toBe(false);
  });
});

describe("mergeabilityPending", () => {
  test("only an undecided PR is worth asking again", () => {
    expect(mergeabilityPending({ mergeable: null, state: "unknown" })).toBe(true);
    expect(mergeabilityPending({ mergeable: false, state: "dirty" })).toBe(false);
    expect(mergeabilityPending({ mergeable: true, state: "clean" })).toBe(false);
  });
});

describe("mergeabilityFromGh", () => {
  test("maps gh's words", () => {
    expect(mergeabilityFromGh("MERGEABLE", "CLEAN")).toEqual({ mergeable: true, state: "clean" });
    expect(mergeabilityFromGh("CONFLICTING", "DIRTY")).toEqual({ mergeable: false, state: "dirty" });
    expect(mergeabilityFromGh("UNKNOWN", "UNKNOWN")).toEqual({ mergeable: null, state: "unknown" });
    expect(mergeabilityFromGh(undefined, undefined)).toEqual({ mergeable: null, state: "unknown" });
  });
});
