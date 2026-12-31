import { describe, expect, test } from "bun:test";
import {
  carryBlock,
  carryNote,
  DEFAULT_TURN_ROUTES,
  escalationRequest,
  freshContextBlock,
  mayEscalate,
  overSessionBudget,
  parseTurnRoutes,
  routeFor,
  ROUTING_OFF,
  turnKindOf,
  type TurnRouting,
} from "../../src/domain/turnRouting.ts";

const on = (spec = DEFAULT_TURN_ROUTES, budget = 250_000): TurnRouting => ({
  on: true,
  routes: parseTurnRoutes(spec),
  freshRecent: 6,
  sessionBudgetTokens: budget,
});

describe("turnKindOf", () => {
  test("reads the bot sender's trigger", () => {
    expect(turnKindOf({ trigger: "watch" })).toBe("watch");
    expect(turnKindOf({ trigger: "orca" })).toBe("orca");
    expect(turnKindOf({ trigger: "tell" })).toBe("tell");
    expect(turnKindOf({ trigger: "nudge" })).toBe("nudge");
    expect(turnKindOf({ trigger: "loop" })).toBe("loop");
  });

  test("an explicit kind wins: the background-cut hand-back names itself", () => {
    expect(turnKindOf({ turnKind: "background" })).toBe("background");
  });

  test("unprompted alone is a person's turn: the coordinator chat and a bug-report approval are never routed", () => {
    expect(turnKindOf({})).toBe("person");
    expect(turnKindOf({ trigger: "brief" })).toBe("person");
    // what `coordinator.ts` and `commands/bugReport.ts` send: unprompted, no trigger, no kind
    const coordinatorChat: { trigger?: string; unprompted: boolean } = { unprompted: true };
    expect(turnKindOf(coordinatorChat)).toBe("person");
  });
});

describe("parseTurnRoutes", () => {
  test("the default routes watch and background hand-backs to sonnet on a fresh context", () => {
    expect(parseTurnRoutes(DEFAULT_TURN_ROUTES)).toEqual({
      watch: { model: "sonnet", context: "fresh" },
      background: { model: "sonnet", context: "fresh" },
    });
  });

  test("model may be empty, context defaults to resume, a fresh route may carry its own window", () => {
    expect(parseTurnRoutes("orca=:resume, tell=haiku, nudge=sonnet:fresh:3")).toEqual({
      orca: { context: "resume" },
      tell: { model: "haiku", context: "resume" },
      nudge: { model: "sonnet", context: "fresh", recent: 3 },
    });
    expect(parseTurnRoutes("")).toEqual({});
  });

  test("throws on what it cannot read, so a typo fails the boot", () => {
    expect(() => parseTurnRoutes("person=sonnet:fresh")).toThrow("cannot be routed");
    expect(() => parseTurnRoutes("loop=sonnet")).toThrow("cannot be routed");
    expect(() => parseTurnRoutes("watch")).toThrow("kind=model:context");
    expect(() => parseTurnRoutes("watch=sonnet:cold")).toThrow("resume or fresh");
    expect(() => parseTurnRoutes("watch=sonnet:resume:4")).toThrow("fresh route");
    expect(() => parseTurnRoutes("watch=sonnet:fresh:0")).toThrow("1 to 50");
    expect(() => parseTurnRoutes("watch=sonnet:fresh:4:x")).toThrow("too many fields");
    expect(() => parseTurnRoutes("watch=son net:fresh")).toThrow("space");
  });
});

describe("routeFor and overSessionBudget", () => {
  test("off: every kind resumes on its own model, and nothing is rotated", () => {
    expect(routeFor(ROUTING_OFF, "watch")).toEqual({ context: "resume" });
    expect(routeFor({ ...on(), on: false }, "watch")).toEqual({ context: "resume" });
    expect(overSessionBudget({ ...on(), on: false }, 10_000_000)).toBe(false);
  });

  test("on: a routed kind takes its route, others resume", () => {
    expect(routeFor(on(), "watch")).toEqual({ model: "sonnet", context: "fresh" });
    expect(routeFor(on(), "orca")).toEqual({ context: "resume" });
    expect(routeFor(on(), "person")).toEqual({ context: "resume" });
  });

  test("rotates only past a non-zero budget", () => {
    expect(overSessionBudget(on(), 250_001)).toBe(true);
    expect(overSessionBudget(on(), 250_000)).toBe(false);
    expect(overSessionBudget(on(), undefined)).toBe(false);
    expect(overSessionBudget(on(DEFAULT_TURN_ROUTES, 0), 10_000_000)).toBe(false);
  });
});

describe("escalation", () => {
  test("only a first line of ESCALATE asks for the full session", () => {
    expect(escalationRequest("ESCALATE: need the earlier plan")).toBe("need the earlier plan");
    expect(escalationRequest("  ESCALATE\n")).toBe("");
    expect(escalationRequest("ESCALATE - missing context")).toBe("missing context");
    expect(escalationRequest("Done. I did not ESCALATE this.")).toBeUndefined();
    expect(escalationRequest("PR merged.\nESCALATE: x")).toBeUndefined();
    expect(escalationRequest("ESCALATED")).toBeUndefined();
  });

  test("is honoured only for a run seen to the end that made no tool call", () => {
    expect(mayEscalate({ observed: true, toolCalls: 0 })).toBe(true);
    expect(mayEscalate({ observed: true, toolCalls: 1 })).toBe(false);
    expect(mayEscalate({ observed: false, toolCalls: 0 })).toBe(false);
  });
});

describe("freshContextBlock", () => {
  const journeys = [{ id: 7, title: "Ship the fix", status: "doing", now: "PR open", next: "merge", prs: ["owner/repo#12"] }];

  test("a fresh turn sees its window, the open journeys and how to escalate", () => {
    const block = freshContextBlock({ journeys, mode: "fresh", shown: 6, prefix: "//bot" });
    expect(block).toContain("[small context]");
    expect(block).toContain("last 6 messages");
    expect(block).toContain("#7 [doing] Ship the fix | now: PR open | next: merge prs: owner/repo#12");
    expect(block).toContain("ESCALATE: <why>");
    expect(block).toContain("BEFORE any tool call");
  });

  test("a rotated turn is told its session is new, and is not offered escalation", () => {
    const block = freshContextBlock({ journeys: [], mode: "rotated", shown: 10, prefix: "//bot" });
    expect(block).toContain("[new session]");
    expect(block).toContain("No open journey");
    expect(block).not.toContain("ESCALATE");
  });
});

describe("carry", () => {
  test("a note holds the hand-back and the answer; the block is empty without one", () => {
    const note = carryNote({ kind: "watch", handBack: "  REPORT: merged  ", reply: "Relayed. " });
    expect(note).toBe("[watch hand-back, run on a small context outside this session]\n<hand-back>\nREPORT: merged\n</hand-back>\nAnswered in the thread: Relayed.");
    expect(carryBlock(undefined)).toBe("");
    expect(carryBlock("")).toBe("");
    expect(carryBlock(note)).toContain("[missed by this session]");
    expect(carryBlock(note)).toEndWith(note);
  });
});
