import { describe, expect, test } from "bun:test";
import { bearerOf, routeAuth, secretMatches } from "../../src/domain/dashboardAuth.ts";

describe("routeAuth", () => {
  test("only the liveness probe and the static bundle are public", () => {
    expect(routeAuth("GET", "/health")).toBe("public");
    expect(routeAuth("GET", "/")).toBe("public");
    expect(routeAuth("GET", "/assets/app.js")).toBe("public");
    expect(routeAuth("GET", "/api/overview")).toBe("secret");
    expect(routeAuth("GET", "/api")).toBe("secret");
  });

  test("the ticketed POST routes carry their own credential", () => {
    for (const path of ["/api/commands/run", "/api/slack/proxy", "/api/slack/file", "/api/owner-ticket", "/api/github-app/comment", "/api/github-app/action", "/api/proxy/exec"]) {
      expect([path, routeAuth("POST", path)]).toEqual([path, "ticket"]);
    }
  });

  test("a turn's own learning and modal calls take a live ticket or the secret", () => {
    expect(routeAuth("POST", "/api/learnings")).toBe("ticket-or-secret");
    expect(routeAuth("POST", "/api/kit/views")).toBe("ticket-or-secret");
    expect(routeAuth("GET", "/api/learnings")).toBe("secret");
  });

  test("every admin mutation, and anything unnamed, is secret-only", () => {
    for (const path of ["/api/users", "/api/users/update", "/api/roles/save", "/api/model", "/api/tasks", "/api/slack/post", "/api/restart", "/api/learnings/update", "/api/not-a-route"]) {
      expect([path, routeAuth("POST", path)]).toEqual([path, "secret"]);
    }
  });

  test("the Model card's route is owner-only both ways: reading it shows pins and spend, writing it changes every turn", () => {
    expect(routeAuth("GET", "/api/model")).toBe("secret");
    expect(routeAuth("POST", "/api/model")).toBe("secret");
  });

  test("a ticket route is a ticket route for POST only: its other methods are closed", () => {
    expect(routeAuth("GET", "/api/commands/run")).toBe("secret");
    expect(routeAuth("PUT", "/api/proxy/exec")).toBe("secret");
  });

  test("a path that merely starts like an api path is not one", () => {
    expect(routeAuth("GET", "/apiary")).toBe("public");
    expect(routeAuth("GET", "/api/")).toBe("secret");
  });
});

describe("bearerOf", () => {
  test("takes the token of a Bearer header and nothing else", () => {
    expect(bearerOf("Bearer abc")).toBe("abc");
    expect(bearerOf("bearer abc")).toBe("abc");
    expect(bearerOf("Bearer   abc  ")).toBe("abc");
    for (const bad of [null, undefined, "", "Bearer", "Bearer ", "Basic abc", "abc", "Bearer a b", "Bearerabc"]) expect([bad, bearerOf(bad)]).toEqual([bad, ""]);
  });
});

describe("secretMatches", () => {
  test("equal secrets match, anything else does not", () => {
    expect(secretMatches("a".repeat(64), "a".repeat(64))).toBe(true);
    expect(secretMatches("a".repeat(63), "a".repeat(64))).toBe(false);
    expect(secretMatches("a".repeat(65), "a".repeat(64))).toBe(false);
    expect(secretMatches("b".repeat(64), "a".repeat(64))).toBe(false);
  });

  test("an empty side never matches, not even another empty one", () => {
    expect(secretMatches("", "")).toBe(false);
    expect(secretMatches("", "x")).toBe(false);
    expect(secretMatches("x", "")).toBe(false);
  });

  test("a different length does not throw (the compare is over fixed-size digests)", () => {
    expect(() => secretMatches("short", "a".repeat(64))).not.toThrow();
  });
});
