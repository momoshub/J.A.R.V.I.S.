import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORKER_ACTIONS,
  mayPush,
  roleGrantProblem,
  roleOf,
  VERDICT_ROLES,
  endedWorkerOf,
  HOUR_MS,
  isWorkerToken,
  parseRenewArgs,
  parseTtl,
  parseWorkerTicketArgs,
  WORKER_LIFETIME_MAX_MS,
  WORKER_TTL_DEFAULT_MS,
  WORKER_TTL_MAX_MS,
} from "../../src/domain/workerTicket.ts";
import { redactSecrets } from "../../src/domain/toolVisibility.ts";

describe("parseWorkerTicketArgs", () => {
  test("defaults: the usual actions, 3h, repo lower-cased", () => {
    const r = parseWorkerTicketArgs(["Acme/Repo", "pending"]);
    expect(r).toMatchObject({ ok: true, clamped: false, req: { repo: "acme/repo", dispatchId: "pending", actions: DEFAULT_WORKER_ACTIONS, ttlMs: WORKER_TTL_DEFAULT_MS } });
  });

  test("the default grant has the commit identity but not git-auth: workers push with the one-shot human credential", () => {
    expect(DEFAULT_WORKER_ACTIONS).toEqual(["pr-create", "comment", "pr-edit", "git-commit"]);
    expect(DEFAULT_WORKER_ACTIONS).not.toContain("git-auth");
    expect(mayPush(DEFAULT_WORKER_ACTIONS)).toBe(false);
  });

  test("git and push are the git-auth action (a push-capable token), opt-in only; duplicates collapse", () => {
    const r = parseWorkerTicketArgs(["o/r", "ctx_abc", "git", "push", "pr-create"]);
    expect(r.ok && r.req.actions).toEqual([...DEFAULT_WORKER_ACTIONS, "git-auth"]);
    expect(r.ok && mayPush(r.req.actions)).toBe(true);
  });

  test("named actions add to the defaults and never replace them (bug #36); the commit identity rides on every mint", () => {
    const r = parseWorkerTicketArgs(["o/r", "pending", "comment"]);
    expect(r.ok && r.req.actions).toEqual([...DEFAULT_WORKER_ACTIONS]);
    expect(r.ok && mayPush(r.req.actions)).toBe(false);
  });

  test("merge-gate is an explicit opt-in: never a default, grantable, and the raw merge stays out of reach", () => {
    expect(DEFAULT_WORKER_ACTIONS).not.toContain("merge-gate");
    const r = parseWorkerTicketArgs(["o/r", "pending", "merge-gate"]);
    expect(r.ok && r.req.actions).toEqual([...DEFAULT_WORKER_ACTIONS, "merge-gate"]);
    expect(r.ok && mayPush(r.req.actions)).toBe(false);
    expect(parseWorkerTicketArgs(["o/r", "pending", "pr-merge"]).ok).toBe(false);
  });

  test("every opt-in lands on top of the defaults, once, in any order", () => {
    const r = parseWorkerTicketArgs(["o/r", "pending", "labels-add", "merge-gate", "push", "git", "comment", "merge-gate", "reviewers-request"]);
    expect(r.ok && r.req.actions).toEqual([...DEFAULT_WORKER_ACTIONS, "labels-add", "merge-gate", "git-auth", "reviewers-request"]);
    const none = parseWorkerTicketArgs(["o/r", "pending"]);
    expect(none.ok && none.req.actions).toEqual([...DEFAULT_WORKER_ACTIONS]);
  });

  test("an action beyond the ceiling is refused, never dropped", () => {
    for (const a of ["pr-merge", "review", "pr-close", "labels-remove", "nope"]) {
      const r = parseWorkerTicketArgs(["o/r", "pending", "comment", a]);
      expect(r.ok).toBe(false);
    }
  });

  test("ttl is parsed and capped at 6h, and says so", () => {
    expect(parseWorkerTicketArgs(["o/r", "pending", "--ttl", "90m"])).toMatchObject({ ok: true, req: { ttlMs: 90 * 60_000 } });
    expect(parseWorkerTicketArgs(["o/r", "pending", "--ttl=2h"])).toMatchObject({ ok: true, req: { ttlMs: 2 * HOUR_MS } });
    expect(parseWorkerTicketArgs(["o/r", "pending", "--ttl", "24h"])).toMatchObject({ ok: true, clamped: true, req: { ttlMs: WORKER_TTL_MAX_MS } });
    expect(parseWorkerTicketArgs(["o/r", "pending", "--ttl", "soon"]).ok).toBe(false);
    expect(parseTtl("0h")).toBeUndefined();
  });

  test("bad repo or dispatch id", () => {
    expect(parseWorkerTicketArgs(["nope", "pending"]).ok).toBe(false);
    expect(parseWorkerTicketArgs(["o/r", "run_1"]).ok).toBe(false);
    expect(parseWorkerTicketArgs(["o/r"]).ok).toBe(false);
  });
});

describe("worker tokens", () => {
  test("recognised by prefix; redacted from anything user-visible", () => {
    expect(isWorkerToken("jvwk_abc")).toBe(true);
    expect(isWorkerToken("0123abcd")).toBe(false);
    const token = `jvwk_${"a1".repeat(16)}`;
    expect(redactSecrets(`export JARVIS_RUN_TICKET=${token} now`)).not.toContain(token);
  });

  test("only finished or died ends a worker, not waiting", () => {
    expect(endedWorkerOf("orca worker ctx_a1 finished: done")).toBe("ctx_a1");
    expect(endedWorkerOf("x\norca worker ctx_a1 died: gone")).toBe("ctx_a1");
    expect(endedWorkerOf("orca worker ctx_a1 waiting: input")).toBeUndefined();
    expect(endedWorkerOf("nothing")).toBeUndefined();
  });
});

describe("parseRenewArgs", () => {
  test("an id or a dispatch id, ttl defaulting to the mint default", () => {
    expect(parseRenewArgs(["6a547ded"])).toEqual({ ok: true, target: "6a547ded", ttlMs: WORKER_TTL_DEFAULT_MS });
    expect(parseRenewArgs(["ctx_w1", "--ttl", "90m"])).toEqual({ ok: true, target: "ctx_w1", ttlMs: 90 * 60_000 });
    expect(parseRenewArgs(["--ttl=2h", "ctx_w1"])).toEqual({ ok: true, target: "ctx_w1", ttlMs: 2 * HOUR_MS });
  });

  test("a ttl over the cap is passed through: the store clamps and says so", () => {
    expect(parseRenewArgs(["ctx_w1", "--ttl", "20h"])).toMatchObject({ ok: true, ttlMs: 20 * HOUR_MS });
  });

  test("nothing, junk, two targets or a bad ttl are refused", () => {
    for (const args of [[], ["nope"], ["ctx_a", "ctx_b"], ["ctx_a", "--ttl", "soon"], ["ctx_a", "--ttl"], ["12345"]]) {
      expect(parseRenewArgs(args).ok).toBe(false);
    }
  });

  test("the absolute lifetime is longer than any one renewal", () => {
    expect(WORKER_LIFETIME_MAX_MS).toBeGreaterThan(WORKER_TTL_MAX_MS);
  });
});

describe("role tickets", () => {
  test("role:<r> is comment-only: exactly `comment` and the role, no commit identity, no default grants", () => {
    for (const role of VERDICT_ROLES) {
      const r = parseWorkerTicketArgs(["o/r", "ctx_abc", `role:${role}`]);
      expect(r).toMatchObject({ ok: true, req: { repo: "o/r", dispatchId: "ctx_abc", actions: ["comment", `role:${role}`], role } });
    }
    expect(parseWorkerTicketArgs(["o/r", "pending", "role:reviewer", "--ttl", "90m"])).toMatchObject({ ok: true, req: { ttlMs: 90 * 60_000 } });
  });

  test("a writer's ticket can never carry a verdict role: any other action beside role:<r> is refused", () => {
    for (const other of ["pr-create", "merge-gate", "push", "git", "pr-edit", "labels-add", "reviewers-request", "comment pr-create"]) {
      const r = parseWorkerTicketArgs(["o/r", "ctx_abc", "role:reviewer", ...other.split(" ")]);
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining("comment-only") });
    }
  });

  test("one role only, and only the three known ones", () => {
    expect(parseWorkerTicketArgs(["o/r", "ctx_abc", "role:reviewer", "role:verifier"])).toMatchObject({ ok: false, error: expect.stringContaining("one role at most") });
    expect(parseWorkerTicketArgs(["o/r", "ctx_abc", "role:writer"])).toMatchObject({ ok: false, error: expect.stringContaining("unknown role") });
    expect(parseWorkerTicketArgs(["o/r", "ctx_abc", "role:"])).toMatchObject({ ok: false });
  });

  test("a plain mint has no role, and role grants are not in the ceiling", () => {
    expect(parseWorkerTicketArgs(["o/r", "ctx_abc", "comment"])).toMatchObject({ ok: true });
    expect("role" in (parseWorkerTicketArgs(["o/r", "ctx_abc", "comment"]) as { req: object }).req).toBe(false);
  });

  test("roleOf / roleGrantProblem read a stored grant list", () => {
    expect(roleOf(["comment", "role:verifier"])).toBe("verifier");
    expect(roleOf(["pr-create", "comment"])).toBeUndefined();
    expect(roleGrantProblem(["comment", "role:flow-auditor"])).toBeUndefined();
    expect(roleGrantProblem(["pr-create", "comment"])).toBeUndefined();
    expect(roleGrantProblem(["comment", "role:reviewer", "merge-gate"])).toContain("comment-only");
    expect(roleGrantProblem(["comment", "role:reviewer", "git-commit"])).toContain("comment-only");
    expect(roleGrantProblem(["comment", "role:nope"])).toContain("unknown role");
  });
});
