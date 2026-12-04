import { describe, expect, test } from "bun:test";
import {
  PLAYGROUND_DEFAULT_TTL_MS,
  PLAYGROUND_MAX_TTL_MS,
  defaultPlaygroundRole,
  parsePlayground,
  parsePlaygroundTtl,
  playgroundActorId,
  playgroundContextLine,
  playgroundLive,
  playgroundRoleRefusal,
  playgroundStatusText,
} from "../../src/domain/playground.ts";
import { seededBook } from "../../src/domain/roleSeed.ts";
import { staticBook, type Role } from "../../src/domain/roles.ts";
import { toolPolicyFor } from "../../src/domain/toolPolicy.ts";
import { turnSandboxFor } from "../../src/domain/turnSandbox.ts";

const book = seededBook({ commands: [{ name: "ping", minRole: "pal" }] });
const withRole = (r: Role) => staticBook([...book.list().filter((x) => x.name !== r.name && x.name !== "owner"), r]);
const pal = book.get("pal")!;

describe("playground: reading the command", () => {
  test("status is the default, and on takes the default ttl", () => {
    expect(parsePlayground([])).toEqual({ kind: "status" });
    expect(parsePlayground(["status"])).toEqual({ kind: "status" });
    expect(parsePlayground(["on"])).toEqual({ kind: "on", ttlMs: PLAYGROUND_DEFAULT_TTL_MS });
    expect(PLAYGROUND_DEFAULT_TTL_MS).toBe(2 * 3_600_000);
  });
  test("off, help and the aliases", () => {
    expect(parsePlayground(["off"])).toEqual({ kind: "off" });
    expect(parsePlayground(["stop"])).toEqual({ kind: "off" });
    expect(parsePlayground(["help"])).toEqual({ kind: "help" });
    expect(parsePlayground(["OFF"])).toEqual({ kind: "off" });
  });
  test("--ttl and --as, spaced or with =", () => {
    expect(parsePlayground(["on", "--ttl", "90m", "--as", "Executer"])).toEqual({ kind: "on", ttlMs: 90 * 60_000, role: "executer" });
    expect(parsePlayground(["on", "--ttl=3h"])).toEqual({ kind: "on", ttlMs: 3 * 3_600_000 });
    expect(parsePlayground(["on", "--as=pal"])).toEqual({ kind: "on", ttlMs: PLAYGROUND_DEFAULT_TTL_MS, role: "pal" });
  });
  test("a bare number is hours", () => {
    expect(parsePlaygroundTtl("2")).toBe(2 * 3_600_000);
    expect(parsePlaygroundTtl("1.5h")).toBe(90 * 60_000);
    expect(parsePlaygroundTtl("soon")).toBeUndefined();
  });
  test("over the cap is refused, not clamped: 8h is the limit", () => {
    expect(parsePlayground(["on", "--ttl", "8h"])).toMatchObject({ kind: "on", ttlMs: PLAYGROUND_MAX_TTL_MS });
    const over = parsePlayground(["on", "--ttl", "9h"]);
    expect(over.kind).toBe("error");
    expect(over.kind === "error" && over.message).toContain("8h");
    expect(parsePlayground(["on", "--ttl", "1d"]).kind).toBe("error");
  });
  test("too short, not a duration, a missing value, an unknown option or form are errors with a reason", () => {
    for (const args of [["on", "--ttl", "10s"], ["on", "--ttl", "soon"], ["on", "--ttl"], ["on", "--as"], ["on", "--forever"], ["on", "now"], ["whatever"], ["off", "now"], ["status", "x"]]) {
      expect(parsePlayground(args).kind).toBe("error");
    }
  });
});

describe("playground: which role the turn may act as", () => {
  test("the ordinary lowest-ranked role is the default and qualifies", () => {
    expect(defaultPlaygroundRole(book)).toBe("pal");
    expect(playgroundRoleRefusal(book, "pal")).toBeUndefined();
  });
  test("an executer qualifies: contained, code tools only", () => {
    expect(playgroundRoleRefusal(book, "executer")).toBeUndefined();
  });
  test("never the owner, the admin role, an unknown or a switched-off role", () => {
    expect(playgroundRoleRefusal(book, "owner")).toContain("never");
    expect(playgroundRoleRefusal(book, "admin")).toContain("admin");
    expect(playgroundRoleRefusal(book, "nobody")).toContain("no role");
    expect(playgroundRoleRefusal(withRole({ ...pal, enabled: false }), "pal")).toContain("switched off");
  });
  test("never a role with full access (it would not be contained) or Orca (workers run on the host)", () => {
    const full = { ...pal, name: "boss", seed: undefined, grants: [...pal.grants, "tools:full-access"] };
    expect(playgroundRoleRefusal(withRole(full), "boss")).toContain("full access");
    const orca = { ...pal, name: "runner", seed: undefined, grants: [...pal.grants, "tools:orca"] };
    expect(playgroundRoleRefusal(withRole(orca), "runner")).toContain("Orca");
    // an admin-seeded role stays refused even renamed
    const renamed = { ...book.get("admin")!, name: "lead" };
    expect(playgroundRoleRefusal(withRole(renamed), "lead")).toContain("admin");
    // a custom role that ranks at or above admin is refused by rank even with other grants
    const above = { ...pal, name: "deputy", seed: undefined, rank: book.get("admin")!.rank + 1 };
    expect(playgroundRoleRefusal(withRole(above), "deputy")).toContain("ranks at or above admin");
    const below = { ...pal, name: "intern", seed: undefined, rank: 0 };
    expect(playgroundRoleRefusal(withRole(below), "intern")).toBeUndefined();
  });
});

describe("playground: the turn lands in the container, as a role that is not the owner's", () => {
  const opts = { fullCwd: "/work", sandboxCwd: "/scratch" };
  const choose = (role: string) =>
    turnSandboxFor({ mode: "container", seatbelt: false, fullAccess: toolPolicyFor(role, opts).skipPermissions, hostLogin: false });
  test("with the owner's role the turn stays on the host; with the playground's role it is contained", () => {
    expect(choose("owner")).toBe("none");
    expect(choose("pal")).toBe("container");
    expect(choose("executer")).toBe("container");
  });
  test("with the container mode off the reduced role would NOT be contained: that is why a spawn requires it", () => {
    expect(turnSandboxFor({ mode: "off", seatbelt: false, fullAccess: false, hostLogin: false })).toBe("none");
  });
});

describe("playground: expiry, ids and the context line", () => {
  test("live until its expiry instant", () => {
    expect(playgroundLive({ expiresAt: 100 }, 99)).toBe(true);
    expect(playgroundLive({ expiresAt: 100 }, 100)).toBe(false);
  });
  test("the actor id of a playground turn never equals the owner's", () => {
    expect(playgroundActorId("U0OWNER0001")).not.toBe("U0OWNER0001");
    expect(playgroundActorId("U0OWNER0001").startsWith("U0OWNER0001")).toBe(true);
  });
  test("the context line is one short line that names the role and the limits", () => {
    const line = playgroundContextLine("pal");
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain("playground");
    expect(line).toContain("pal");
    expect(line).toContain("container");
    expect(line.length).toBeLessThan(260);
  });
  test("status names thread, role and what is left", () => {
    const entry = { channelId: "C1", threadTs: "1.5", role: "pal", startedBy: "U1", startedAt: 0, expiresAt: 90 * 60_000 };
    const text = playgroundStatusText(entry, true, 0, [entry]);
    expect(text).toContain("1.5");
    expect(text).toContain("*pal*");
    expect(text).toContain("1h30m");
    expect(playgroundStatusText(undefined, true, 0, [])).toContain("OFF");
  });
});
