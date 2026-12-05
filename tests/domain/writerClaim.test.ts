import { describe, expect, test } from "bun:test";
import {
  CLAIM_MAX_MS,
  PR_CLAIM_MS,
  PENDING_CLAIM_MS,
  claimFindings,
  claimsCoveringTicket,
  findingLine,
  parseClaimKey,
  prClaimRef,
  refusalText,
  takeVerdict,
  ticketFixKey,
  ticketJobKeys,
  type ClaimFacts,
} from "../../src/domain/writerClaim.ts";

const claim = (over: Partial<ClaimFacts> = {}): ClaimFacts => ({
  id: 1, key: "bug:23", dispatchId: "ctx_a", channelId: "C1", threadTs: "1.1", actor: "U1", createdAt: 0, ...over,
});

describe("parseClaimKey", () => {
  test("bug, journey and branch keys, one spelling", () => {
    expect(parseClaimKey("bug:23")).toBe("bug:23");
    expect(parseClaimKey("BUG:#023")).toBe("bug:23");
    expect(parseClaimKey("journey:7")).toBe("journey:7");
    expect(parseClaimKey("branch:fix/jueki-digest-vi-usage")).toBe("branch:fix/jueki-digest-vi-usage");
  });

  test("anything else is no key", () => {
    for (const k of ["", "bug:", "bug:x", "pr:3", "branch:", "branch:-rf", "branch:a..b", "bug:1 2"]) expect(parseClaimKey(k)).toBeUndefined();
  });
});

describe("takeVerdict", () => {
  const me = { channelId: "C1", threadTs: "1.1" };
  test("a free key is taken", () => {
    expect(takeVerdict([], me)).toEqual({ ok: true, refresh: false });
  });

  test("a second claimant is refused with the holder", () => {
    const held = claim();
    expect(takeVerdict([held], { channelId: "C2", threadTs: "9.9" })).toEqual({ ok: false, holder: held });
  });

  test("the same thread asking again before its writer started only refreshes its claim", () => {
    expect(takeVerdict([claim({ dispatchId: "" })], me)).toEqual({ ok: true, refresh: true });
  });

  test("the same thread is refused once its writer is bound: one writer, not two from one thread", () => {
    expect(takeVerdict([claim()], me).ok).toBe(false);
  });

  test("the refusal names the dispatch id and the thread", () => {
    const t = refusalText("bug:23", claim(), 5 * 60_000);
    expect(t).toContain("bug:23 is held by worker ctx_a");
    expect(t).toContain("thread C1 1.1");
    expect(t).toContain("5m ago");
  });
});

describe("claimFindings", () => {
  test("a claim whose worker is dead is found, one whose worker is not is left", () => {
    const f = claimFindings([claim(), claim({ id: 2, key: "bug:24", dispatchId: "ctx_b" })], new Set(["ctx_a"]), 1000);
    expect(f).toEqual([{ kind: "dead", claim: claim() }]);
  });

  test("a claim never bound is stale only after the pending window", () => {
    const c = claim({ dispatchId: "" });
    expect(claimFindings([c], new Set(), PENDING_CLAIM_MS - 1)).toEqual([]);
    expect(claimFindings([c], new Set(), PENDING_CLAIM_MS)).toEqual([{ kind: "stale", claim: c }]);
  });

  test("two live claims on one key are two writers on one job", () => {
    const a = claim();
    const b = claim({ id: 2, dispatchId: "ctx_b", threadTs: "2.2" });
    const f = claimFindings([a, b], new Set(), 1000);
    expect(f).toEqual([{ kind: "duplicate", key: "bug:23", claims: [a, b] }]);
    expect(findingLine(f[0]!, 1000)).toContain("two writers on bug:23");
    expect(findingLine(f[0]!, 1000)).toContain("ctx_b");
  });

  test("a claim older than any worker's life is released even with no verdict on its worker", () => {
    expect(claimFindings([claim()], new Set(), CLAIM_MAX_MS)).toEqual([{ kind: "dead", claim: claim() }]);
  });
});

describe("a ticket fix's claim bound to its PR", () => {
  const pr = (over: Partial<ClaimFacts> = {}) => claim({ key: "branch:ticket-fix/C1-1.1", dispatchId: prClaimRef("https://github.com/a/b/pull/9"), ...over });

  test("it is never stale, never dead and never past a worker's life: only its own bound ends it", () => {
    expect(prClaimRef(undefined)).toBe("pr:unknown");
    expect(claimFindings([pr()], new Set(), PR_CLAIM_MS - 1)).toEqual([]);
    expect(claimFindings([pr()], new Set(["pr:https://github.com/a/b/pull/9"]), PR_CLAIM_MS - 1)).toEqual([]);
    expect(PR_CLAIM_MS).toBeGreaterThan(PENDING_CLAIM_MS);
    const f = claimFindings([pr()], new Set(), PR_CLAIM_MS);
    expect(f).toEqual([{ kind: "pr-expired", claim: pr() }]);
    expect(findingLine(f[0]!, PR_CLAIM_MS)).toContain("pull/9");
  });

  test("it still covers the thread, and the holder is worded as a PR, not a worker", () => {
    expect(claimsCoveringTicket([pr()], { channelId: "C1", threadTs: "1.1" }, [])).toEqual([pr()]);
    expect(refusalText("branch:ticket-fix/C1-1.1", pr(), 60_000)).toContain("a ticket fix that opened https://github.com/a/b/pull/9");
    expect(takeVerdict([pr()], { channelId: "C1", threadTs: "1.1" }).ok).toBe(false);
  });
});

describe("ticket job keys and covering claims", () => {
  test("keys named in a report, one spelling each", () => {
    expect(ticketJobKeys("bug #29 and bug:29, also journey #7 on branch:fix/x")).toEqual(["bug:29", "branch:fix/x", "journey:7"]);
    expect(ticketJobKeys("the inbox will not load")).toEqual([]);
    // prose is not a key: a bare "bug 2" needs its #, and a trailing dot is not part of a branch
    expect(ticketJobKeys("it broke bug 2 days ago")).toEqual([]);
    expect(ticketJobKeys("see branch:fix/x.")).toEqual(["branch:fix/x"]);
  });

  test("a claim covers a ticket by its thread or by a named key; an unthreaded ticket matches on keys only", () => {
    const mine = claim({ id: 1, key: "bug:5", channelId: "C1", threadTs: "1.1" });
    const named = claim({ id: 2, key: "bug:29", channelId: "C2", threadTs: "9.9" });
    const unrelated = claim({ id: 3, key: "bug:30", channelId: "C3", threadTs: "3.3" });
    const live = [mine, named, unrelated];
    expect(claimsCoveringTicket(live, { channelId: "C1", threadTs: "1.1" }, ["bug:29"])).toEqual([mine, named]);
    expect(claimsCoveringTicket(live, { channelId: "C1", threadTs: "1.1" }, [])).toEqual([mine]);
    expect(claimsCoveringTicket([claim({ threadTs: "" })], { channelId: "C1", threadTs: "" }, [])).toEqual([]);
  });

  test("the ticket fix key is a valid claim key, one per thread", () => {
    const k = ticketFixKey({ channelId: "C1", threadTs: "1.1" }, 5);
    expect(k).toBe("branch:ticket-fix/C1-1.1");
    expect(parseClaimKey(k)).toBe(k);
    expect(ticketFixKey({ channelId: "C1", threadTs: "" }, 5)).toBe("branch:ticket-fix/C1-5");
  });
});
