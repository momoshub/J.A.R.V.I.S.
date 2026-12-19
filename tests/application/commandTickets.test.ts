import { describe, expect, test } from "bun:test";
import {
  createCommandTickets,
  refusalMessage,
  TICKET_TTL_MS,
  TICKET_USES,
  ticketUser,
  bridgeUser,
  peekStanding,
  redeemStanding,
} from "../../src/application/commandTickets.ts";

const at = (t: { now: number }) => () => t.now;

describe("commandTickets", () => {
  test("resolves back to whoever it was issued for", () => {
    const t = { now: 1000 };
    let n = 0;
    const tickets = createCommandTickets(at(t), () => `tk${++n}`);
    const token = tickets.issue({ actor: "Upal", channel: "C1", threadTs: "9.9" });

    expect(token).toBe("tk1");
    const result = tickets.redeem(token);
    expect(result.ok).toBe(true);
    expect(result.ok && result.ctx).toEqual({ actor: "Upal", channel: "C1", threadTs: "9.9" });
  });

  test("carries the message that started the turn, for a command that remembers its origin", () => {
    const tickets = createCommandTickets(at({ now: 1000 }), () => "tk");
    const token = tickets.issue({ actor: "Upal", channel: "C1", threadTs: "9.9", messageTs: "9.95" });
    const result = tickets.redeem(token);
    expect(result.ok && result.ctx.messageTs).toBe("9.95");
  });

  test("the owner flag and what the owner's message named ride along only when set", () => {
    const tickets = createCommandTickets(() => 0);
    const owner = tickets.redeem(tickets.issue({ actor: "U1", channel: "C1", owner: true, named: [{ channel: "C0TEAM00001" }] }));
    expect(owner.ok && owner.ctx.owner).toBe(true);
    expect(owner.ok && owner.ctx.named).toEqual([{ channel: "C0TEAM00001" }]);
    const plain = tickets.redeem(tickets.issue({ actor: "U1", channel: "C1" }));
    expect(plain.ok && plain.ctx).not.toHaveProperty("owner");
    expect(plain.ok && plain.ctx).not.toHaveProperty("named");
  });

  test("a fired watch's grant rides on the ticket, and only with the watch mark", () => {
    const tickets = createCommandTickets(() => 0);
    const grant = { watchId: 3, createdBy: "U1", targets: [{ channel: "C0TEAM00001" }] };
    const r = tickets.redeem(tickets.issue({ actor: "U1", channel: "C1", watch: true, watchGrant: grant }));
    expect(r.ok && r.ctx.watchGrant).toEqual(grant);
    const plain = tickets.redeem(tickets.issue({ actor: "U1", channel: "C1", watchGrant: grant }));
    expect(plain.ok && plain.ctx).not.toHaveProperty("watchGrant");
  });

  test("a turn a watch fired is marked, and an ordinary one is not", () => {
    const tickets = createCommandTickets(() => 0);
    const fired = tickets.redeem(tickets.issue({ actor: "U1", channel: "C1", watch: true }));
    expect(fired.ok && fired.ctx.watch).toBe(true);
    const plain = tickets.redeem(tickets.issue({ actor: "U1", channel: "C1" }));
    expect(plain.ok && plain.ctx).not.toHaveProperty("watch");
  });

  test("an unknown or made-up token gets nothing", () => {
    const tickets = createCommandTickets(at({ now: 0 }));
    expect(tickets.redeem("guessed")).toEqual({ ok: false, reason: "unknown", limit: TICKET_USES });
    expect(tickets.redeem("").ok).toBe(false);
  });

  test("two conversations cannot borrow each other's ticket", () => {
    const t = { now: 0 };
    let n = 0;
    const tickets = createCommandTickets(at(t), () => `tk${++n}`);
    const pal = tickets.issue({ actor: "Upal", channel: "C1" });
    const owner = tickets.issue({ actor: "Uowner", channel: "C2" });

    const a = tickets.redeem(pal);
    const b = tickets.redeem(owner);
    expect(a.ok && a.ctx.actor).toBe("Upal");
    expect(b.ok && b.ctx.actor).toBe("Uowner");
  });

  test("the budget is big enough for real bulk work", () => {
    // it was five. Asked to delete 26 messages the bot managed five, then
    // offered to bypass the audited path entirely - a guard that stops
    // ordinary work becomes pressure to work around it
    const tickets = createCommandTickets(at({ now: 0 }), () => "tk");
    const token = tickets.issue({ actor: "U1", channel: "C1" });
    for (let i = 0; i < 30; i++) expect(tickets.redeem(token).ok).toBe(true);
  });

  test("but a runaway loop still hits a wall", () => {
    const tickets = createCommandTickets(at({ now: 0 }), () => "tk", 5);
    const token = tickets.issue({ actor: "U1", channel: "C1" });

    for (let i = 0; i < 5; i++) expect(tickets.redeem(token).ok).toBe(true);
    expect(tickets.redeem(token)).toEqual({ ok: false, reason: "spent", limit: 5 });
  });

  test("it counts down, so a turn can see the budget going", () => {
    const tickets = createCommandTickets(at({ now: 0 }), () => "tk", 3);
    const token = tickets.issue({ actor: "U1", channel: "C1" });

    const first = tickets.redeem(token);
    expect(first.ok && first.left).toBe(2);
  });

  test("a spent ticket says SPENT, not unknown", () => {
    // the old one deleted itself on the last use, so the next attempt was
    // indistinguishable from an expired ticket - the bot guessed at the cap
    // twice in one conversation and got it wrong both times
    const tickets = createCommandTickets(at({ now: 0 }), () => "tk", 1);
    const token = tickets.issue({ actor: "U1", channel: "C1" });

    tickets.redeem(token);
    const after = tickets.redeem(token);
    expect(after.ok).toBe(false);
    expect(!after.ok && after.reason).toBe("spent");
  });

  test("it expires, so a ticket left lying about is worthless", () => {
    const t = { now: 0 };
    const tickets = createCommandTickets(at(t), () => "tk");
    const token = tickets.issue({ actor: "U1", channel: "C1" });

    t.now = TICKET_TTL_MS - 1;
    expect(tickets.redeem(token).ok).toBe(true);

    t.now = TICKET_TTL_MS + 1;
    const after = tickets.redeem(token);
    expect(!after.ok && after.reason).toBe("expired");
  });

  test("it outlives a long turn: 3 hours, like the Slack helper ticket", () => {
    expect(TICKET_TTL_MS).toBe(3 * 60 * 60_000);
  });

  test("expired tickets are swept rather than accumulating", () => {
    const t = { now: 0 };
    let n = 0;
    const tickets = createCommandTickets(at(t), () => `tk${++n}`);
    const old = tickets.issue({ actor: "U1", channel: "C1" });

    t.now = TICKET_TTL_MS + 1;
    tickets.issue({ actor: "U2", channel: "C2" }); // sweeps on the way past
    expect(tickets.redeem(old).ok).toBe(false);
  });
});

describe("refusalMessage", () => {
  test("a spent budget is explained, and working around it is ruled out", () => {
    const msg = refusalMessage("spent", 50);
    expect(msg).toContain("50 commands");
    expect(msg).toContain("Do NOT work around it");
  });

  test("a dead ticket is just a dead ticket", () => {
    expect(refusalMessage("expired", 50)).toContain("not valid any more");
  });
});

describe("commandTickets.peek", () => {
  test("resolves the turn without spending a use", () => {
    const tickets = createCommandTickets(at({ now: 0 }), () => "tk", 2);
    const token = tickets.issue({ actor: "Upal", channel: "C1", threadTs: "9.9" });
    for (let i = 0; i < 5; i++) expect(tickets.peek(token).ok).toBe(true);
    const first = tickets.redeem(token);
    expect(first.ok && first.left).toBe(1);
  });

  test("a spent ticket still says where the turn ran; unknown and expired ones refuse", () => {
    const t = { now: 0 };
    const tickets = createCommandTickets(at(t), () => "tk", 1);
    const token = tickets.issue({ actor: "Upal", channel: "C1", threadTs: "9.9" });
    expect(tickets.redeem(token).ok).toBe(true);
    expect(tickets.redeem(token)).toMatchObject({ ok: false, reason: "spent" });
    expect(tickets.peek(token)).toMatchObject({ ok: true, ctx: { channel: "C1", threadTs: "9.9" }, left: 0 });
    expect(tickets.peek("nope")).toMatchObject({ ok: false, reason: "unknown" });
    t.now = TICKET_TTL_MS + 1;
    expect(tickets.peek(token)).toMatchObject({ ok: false, reason: "expired" });
  });

  test("a revoked ticket refuses as revoked, distinct from expired, unknown and spent", () => {
    const t = { now: 0 };
    let n = 0;
    const tickets = createCommandTickets(at(t), () => `tk${++n}`, 1);
    const token = tickets.issue({ actor: "Upal", channel: "C1" });
    tickets.revoke(token);
    expect(tickets.redeem(token)).toMatchObject({ ok: false, reason: "revoked" });
    expect(tickets.peek(token)).toMatchObject({ ok: false, reason: "revoked" });
    expect(tickets.peek("nope")).toMatchObject({ ok: false, reason: "unknown" });
    // a revoked ticket that was already spent still says revoked
    const spent = tickets.issue({ actor: "Upal", channel: "C1" });
    tickets.redeem(spent);
    tickets.revoke(spent);
    expect(tickets.redeem(spent)).toMatchObject({ ok: false, reason: "revoked" });
    expect(refusalMessage("revoked", 1)).toContain("already ended");
    expect(refusalMessage("revoked", 1)).not.toBe(refusalMessage("expired", 1));
    expect(refusalMessage("revoked", 1)).not.toBe(refusalMessage("spent", 1));
  });

  test("revoking one ticket leaves the others, and revoking twice or an unknown token is harmless", () => {
    let n = 0;
    const tickets = createCommandTickets(() => 0, () => `tk${++n}`);
    const a = tickets.issue({ actor: "A", channel: "C1" });
    const b = tickets.issue({ actor: "B", channel: "C1" });
    tickets.revoke(a);
    tickets.revoke(a);
    tickets.revoke("nope");
    expect(tickets.redeem(a)).toMatchObject({ ok: false, reason: "revoked" });
    expect(tickets.redeem(b)).toMatchObject({ ok: true });
  });

  test("revokeAll ends every live ticket; later ones still work", () => {
    let n = 0;
    const tickets = createCommandTickets(() => 0, () => `tk${++n}`);
    const a = tickets.issue({ actor: "A", channel: "C1" });
    const b = tickets.issue({ actor: "B", channel: "C1" });
    tickets.revokeAll();
    expect(tickets.peek(a)).toMatchObject({ ok: false, reason: "revoked" });
    expect(tickets.peek(b)).toMatchObject({ ok: false, reason: "revoked" });
    expect(tickets.peek(tickets.issue({ actor: "C", channel: "C1" }))).toMatchObject({ ok: true });
  });

  test("the record of a revoked token is dropped once its expiry passes", () => {
    const t = { now: 0 };
    let n = 0;
    const tickets = createCommandTickets(at(t), () => `tk${++n}`);
    const token = tickets.issue({ actor: "A", channel: "C1" });
    tickets.revoke(token);
    t.now = TICKET_TTL_MS + 1;
    tickets.issue({ actor: "B", channel: "C1" }); // sweeps
    expect(tickets.peek(token)).toMatchObject({ ok: false, reason: "unknown" });
  });
});

describe("a ticket that acts as a reduced role (the owner's playground)", () => {
  test("the role comes back from redeem and peek, and a plain ticket carries none", () => {
    const tickets = createCommandTickets(at({ now: 1000 }), () => "tk");
    const plain = tickets.issue({ actor: "Uowner", channel: "C1" });
    expect(tickets.peek(plain).ok && tickets.peek(plain)).toMatchObject({ ctx: { actor: "Uowner" } });
    const p = tickets.peek(plain);
    expect(p.ok && "role" in p.ctx).toBe(false);
    const reduced = createCommandTickets(at({ now: 1000 }), () => "tk2");
    const token = reduced.issue({ actor: "Uowner", channel: "C1", role: "pal" });
    const r = reduced.redeem(token);
    expect(r.ok && r.ctx.role).toBe("pal");
    const q = reduced.peek(token);
    expect(q.ok && q.ctx.role).toBe("pal");
  });

  test("ticketUser applies the ticket's role to the stored user and never widens it", () => {
    const owner = { slackId: "Uowner", role: "owner", displayName: "Kai" };
    expect(ticketUser(owner, "pal")).toEqual({ ...owner, role: "pal" });
    expect(ticketUser(owner, undefined)).toBe(owner);
    expect(ticketUser(undefined, "pal")).toBeUndefined();
  });
});

describe("what the bridges read from a playground ticket (the wiring of dashboardWiring.ts and githubWiring.ts)", () => {
  const issue = (role?: string) => {
    const tickets = createCommandTickets(at({ now: 1000 }), () => "tk");
    return { tickets, token: tickets.issue({ actor: "Uowner", channel: "C1", threadTs: "9.9", ...(role ? { role } : {}) }) };
  };

  test("the exec proxy's standing carries the ticket's role, and none for a plain ticket", () => {
    const reduced = issue("pal");
    expect(peekStanding(reduced.tickets)(reduced.token)).toEqual({ actor: "Uowner", channel: "C1", role: "pal" });
    const plain = issue();
    expect(peekStanding(plain.tickets)(plain.token)).toEqual({ actor: "Uowner", channel: "C1" });
    expect(peekStanding(plain.tickets)("nope")).toBeUndefined();
  });

  test("the GitHub App actions' standing carries the role and the thread; a refused ticket throws its reason", () => {
    const reduced = issue("pal");
    expect(redeemStanding(reduced.tickets)(reduced.token)).toEqual({ actor: "Uowner", channel: "C1", threadTs: "9.9", role: "pal" });
    expect(() => redeemStanding(reduced.tickets)("nope")).toThrow("not valid any more");
  });

  test("a command from a playground turn runs as the reduced role under an id that is not the owner's; a plain ticket is untouched", () => {
    const owner = { slackId: "U0OWNER", role: "owner", displayName: "Kai" };
    const reduced = bridgeUser(owner, { role: "pal" });
    expect(reduced.role).toBe("pal");
    expect(reduced.slackId).not.toBe("U0OWNER");
    expect(reduced.displayName).toBe("Kai");
    expect(bridgeUser(owner, {})).toBe(owner);
  });
});
