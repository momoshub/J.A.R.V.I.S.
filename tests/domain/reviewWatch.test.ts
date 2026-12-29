import { describe, expect, test } from "bun:test";
import {
  firedReviewSince,
  isBotLogin,
  parsePrUrl,
  parseReviewSnapshot,
  reRequestTargets,
  reviewChange,
  reviewFiredOutput,
  type ReviewSnapshot,
} from "../../src/domain/reviewWatch.ts";

const T = (min: number): string => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
const ms = (min: number): number => Date.parse(T(min));
const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);

const pr = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    state: "OPEN",
    author: { login: "app/writer-app", is_bot: true },
    headRefOid: HEAD,
    commits: [
      { oid: OLD, committedDate: T(0) },
      { oid: HEAD, committedDate: T(5) },
    ],
    reviews: [],
    reviewRequests: [],
    ...over,
  });
const line = (e: Record<string, unknown>): string => JSON.stringify(e);
const snap = (prJson: string, events: Record<string, unknown>[] = []): ReviewSnapshot => {
  const s = parseReviewSnapshot(prJson, events.map(line).join("\n"));
  if (!s) throw new Error("no snapshot");
  return s;
};

describe("parseReviewSnapshot", () => {
  test("reads the PR, its head commit time and every timeline line, whatever page it came from", () => {
    // `gh api --paginate --jq` prints one object per line across pages: 130 events, the decision on the last page
    const events = [
      ...Array.from({ length: 129 }, (_, i) => ({ event: "commented", created_at: T(1), user: `bot${i}[bot]` })),
      { event: "reviewed", submitted_at: T(20), state: "approved", user: "alice" },
    ];
    const s = snap(pr(), events);
    expect(s).toMatchObject({ state: "OPEN", author: "app/writer-app", head: HEAD, headAt: ms(5) });
    expect(s.timeline).toHaveLength(130);
    expect(reviewChange(s, ms(10)).changes).toEqual(["approved by @alice"]);
  });
  test("a bad answer or a garbled line is skipped, never thrown", () => {
    expect(parseReviewSnapshot("nope", "")).toBeUndefined();
    expect(parseReviewSnapshot("{}", "")).toBeUndefined();
    expect(snap(pr(), []).timeline).toEqual([]);
    expect(parseReviewSnapshot(pr(), "garbage\n{\"event\":\"commented\",\"created_at\":\"" + T(1) + "\",\"user\":\"bob\"}")?.timeline).toHaveLength(1);
  });
});

describe("reviewChange", () => {
  const SINCE = ms(10);

  test("nothing after since is nothing to fire on", () => {
    const s = snap(pr(), [{ event: "reviewed", submitted_at: T(8), state: "approved", user: "alice" }]);
    expect(reviewChange(s, SINCE)).toMatchObject({ changes: [], reRequest: [], newest: SINCE });
  });

  test("a decision, a comment-only review and an issue comment each fire, oldest first", () => {
    const s = snap(pr(), [
      { event: "commented", created_at: T(14), user: "carol" },
      { event: "reviewed", submitted_at: T(12), state: "changes_requested", user: "bob" },
      { event: "reviewed", submitted_at: T(13), state: "commented", user: "alice" },
    ]);
    const c = reviewChange(s, SINCE);
    expect(c.changes).toEqual(["changes requested by @bob", "review comments by @alice", "a comment by @carol"]);
    expect(c.newest).toBe(ms(14));
  });

  test("the author and bots never count: the writer's own fix comments do not wake it", () => {
    const s = snap(pr(), [
      { event: "commented", created_at: T(14), user: "writer-app[bot]" },
      { event: "reviewed", submitted_at: T(15), state: "commented", user: "some-ci[bot]" },
    ]);
    expect(reviewChange(s, SINCE).changes).toEqual([]);
  });

  test("a dismissed review and a force-push fire; a new head commit fires once", () => {
    const s = snap(pr({ commits: [{ oid: HEAD, committedDate: T(11) }] }), [{ event: "review_dismissed", created_at: T(12), actor: "writer-app[bot]" }]);
    expect(reviewChange(s, SINCE).changes).toEqual([`a new head ${HEAD.slice(0, 9)}`, "a review was dismissed by @writer-app[bot]"]);
    const pushed = snap(pr({ commits: [{ oid: HEAD, committedDate: T(11) }] }), [{ event: "head_ref_force_pushed", created_at: T(11), actor: "owner" }]);
    expect(reviewChange(pushed, SINCE).changes).toEqual(["the head was force-pushed"]);
  });

  test("a merged or closed PR fires whatever the time, and asks nobody again", () => {
    const merged = snap(pr({ state: "MERGED", reviews: [{ author: { login: "alice" }, state: "APPROVED", submittedAt: T(1), commit: { oid: OLD } }] }), [
      { event: "merged", created_at: T(30), actor: "owner" },
    ]);
    expect(reviewChange(merged, SINCE)).toMatchObject({ changes: ["the PR was merged"], reRequest: [], newest: ms(30) });
    expect(reviewChange(snap(pr({ state: "CLOSED" })), SINCE).changes).toEqual(["the PR was closed"]);
  });

  test("a review given between a fire and the re-arm is not lost: the re-arm starts from the fire's newest event", () => {
    const fired = reviewChange(snap(pr(), [{ event: "reviewed", submitted_at: T(12), state: "approved", user: "alice" }]), SINCE);
    // the turn runs; bob approves at minute 13, before the turn sets the next watch at minute 16
    const later = snap(pr(), [
      { event: "reviewed", submitted_at: T(12), state: "approved", user: "alice" },
      { event: "reviewed", submitted_at: T(13), state: "approved", user: "bob" },
    ]);
    const next = reviewChange(later, firedReviewSince(reviewFiredOutput("u", fired, []))?.since ?? 0);
    expect(next.changes).toEqual(["approved by @bob"]);
  });

  test("a decision on an older commit with nobody asked again fires on its own, once per head", () => {
    const stale = pr({ reviews: [{ author: { login: "alice" }, state: "APPROVED", submittedAt: T(2), commit: { oid: OLD } }] });
    // armed after the push (head committed at 5, watch armed at 10): no event after since, but the approval is stale
    const c = reviewChange(snap(stale), SINCE);
    expect(c.reRequest).toEqual(["alice"]);
    expect(c.changes).toEqual(["a decision by @alice is on an older commit than the head"]);
    // the next watch carries --seen <head>: the same stale state, even with the re-request refused, neither fires nor asks again
    expect(reviewChange(snap(stale), c.newest, HEAD)).toMatchObject({ changes: [], reRequest: [] });
    // a new head is a new chance
    expect(reviewChange(snap(stale), c.newest, OLD).reRequest).toEqual(["alice"]);
  });
});

describe("reRequestTargets", () => {
  const review = (login: string, state: string, at: number, commit = OLD) => ({ author: { login }, state, submittedAt: T(at), commit: { oid: commit } });

  test("each reviewer's latest decision on an older commit: approved, changes requested, or dismissed by GitHub", () => {
    const s = snap(pr({ reviews: [review("alice", "APPROVED", 1), review("bob", "CHANGES_REQUESTED", 2), review("carol", "DISMISSED", 3), review("dave", "COMMENTED", 4)] }));
    expect(reRequestTargets(s).sort()).toEqual(["alice", "bob", "carol"]);
  });

  test("a decision on the head, the author, a bot or someone already asked is left alone", () => {
    const s = snap(
      pr({
        reviews: [review("alice", "APPROVED", 6, HEAD), review("writer-app", "APPROVED", 1), review("lint[bot]", "APPROVED", 1), review("bob", "APPROVED", 1)],
        reviewRequests: [{ login: "bob" }],
      }),
    );
    expect(reRequestTargets(s)).toEqual([]);
  });

  test("a later review by the same person wins: an approval on the head after an old one needs nothing", () => {
    expect(reRequestTargets(snap(pr({ reviews: [review("alice", "APPROVED", 1), review("alice", "APPROVED", 7, HEAD)] })))).toEqual([]);
  });

  test("once asked again after their review, never asked twice: GitHub's review_requested event is the record", () => {
    const s = snap(pr({ reviews: [review("alice", "APPROVED", 1)] }), [{ event: "review_requested", created_at: T(6), actor: "owner", requested_reviewer: "alice" }]);
    expect(reRequestTargets(s)).toEqual([]);
    const before = snap(pr({ reviews: [review("alice", "APPROVED", 3)] }), [{ event: "review_requested", created_at: T(1), actor: "owner", requested_reviewer: "alice" }]);
    expect(reRequestTargets(before)).toEqual(["alice"]);
  });
});

describe("the fired output", () => {
  test("names the changes, each re-request and its failure, and the next --since and --seen", () => {
    const out = reviewFiredOutput("https://github.com/o/r/pull/1", { changes: ["a new head b", "a review was dismissed"], reRequest: ["alice", "bob"], newest: 1_800_000_000_000, head: HEAD }, [
      { login: "alice" },
      { login: "bob", error: "Reviews may only be requested from collaborators" },
    ]);
    expect(out).toBe(
      [
        "pr review https://github.com/o/r/pull/1 changed: a new head b; a review was dismissed",
        "re-requested a review from @alice",
        "re-request @bob failed: Reviews may only be requested from collaborators",
        `pr review since=1800000000000 seen=${HEAD}`,
      ].join("\n"),
    );
    expect(firedReviewSince(out)).toEqual({ since: 1_800_000_000_000, seen: HEAD });
    expect(firedReviewSince("ts=1.2 hello")).toBeUndefined();
  });
});

describe("small readers", () => {
  test("a PR url", () => {
    expect(parsePrUrl("https://github.com/o/r.x/pull/12")).toEqual({ repo: "o/r.x", number: 12 });
    expect(parsePrUrl("https://github.com/o/r/pull/12/files")).toEqual({ repo: "o/r", number: 12 });
    expect(parsePrUrl("https://github.com/o/r/issues/12")).toBeUndefined();
  });
  test("bots and apps", () => {
    expect(isBotLogin("x[bot]")).toBe(true);
    expect(isBotLogin("app/x")).toBe(true);
    expect(isBotLogin("alice")).toBe(false);
  });
});
