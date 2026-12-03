import { describe, expect, test } from "bun:test";
import { kindOf, MARKER_WORD, parseStamp, ROLE_OF_KIND, stampBody, stampLine, stampMatches, unstamped, type VerdictStamp } from "../../src/domain/verdictStamp.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const marker = { role: "reviewer" as const, ticketId: "a1b2c3d4", dispatchId: "ctx_rev1", sha: SHA };
const row: VerdictStamp = { repo: "o/r", number: 4, commentId: 9, ...marker, kind: "review", createdAt: 1, bodyHash: "f".repeat(64) };

describe("verdict stamp", () => {
  test("the bot's body is the worker's text, a blank line, then the marker as the last line; it parses back", () => {
    const body = stampBody("[review round 1]\nok\nVERDICT: clean\n\n", marker);
    expect(body.endsWith(stampLine(marker))).toBe(true);
    expect(parseStamp(body)).toEqual({ ok: true, marker, text: "[review round 1]\nok\nVERDICT: clean" });
  });

  test("the sha is lower-cased in the stamp", () => {
    expect(stampLine({ ...marker, sha: SHA.toUpperCase() })).toContain(`sha=${SHA}`);
  });

  test("an unstamped, mid-body, malformed or doctored marker is no stamp, with the reason", () => {
    expect(parseStamp("[review round 1]\nVERDICT: clean")).toMatchObject({ ok: false, reason: "no marker" });
    const good = stampBody("[verify]\nVERDICT: verified", marker);
    expect(parseStamp(`${good}\nand one more line`)).toMatchObject({ ok: false, reason: "the marker appears above the last line" });
    expect(parseStamp(`${stampLine(marker)}\n[verify]`)).toMatchObject({ ok: false });
    expect(parseStamp("x\n<!-- jarvis-verdict role=reviewer ticket=zz sha=1 -->")).toMatchObject({ ok: false, reason: "the marker is malformed" });
    expect(parseStamp(stampBody("x", marker).replace("role=reviewer", "role=writer"))).toMatchObject({ ok: false });
    expect(parseStamp(stampBody("x", marker).replace(SHA, SHA.slice(0, 39)))).toMatchObject({ ok: false });
  });

  test("the marker's name is detectable anywhere, in any case, so a body naming it can be refused", () => {
    expect(MARKER_WORD.test("<!-- Jarvis-Verdict role=reviewer -->")).toBe(true);
    expect(MARKER_WORD.test("<!--jarvis-verdict")).toBe(true);
    expect(MARKER_WORD.test("a normal review")).toBe(false);
    // plain prose that mentions the name is fine: the audit row is the guard, the refusal is only for the marker's shape
    expect(MARKER_WORD.test("the jarvis-verdict marker is written by the bot")).toBe(false);
  });

  test("kinds follow the opening words; each belongs to one role", () => {
    expect(kindOf("[review round 3]\nx")).toBe("review");
    expect(kindOf("\n [verify] x")).toBe("verify");
    expect(kindOf("[flow-audit]\nHEAD: x")).toBe("flow-audit");
    expect(kindOf("a question")).toBe("other");
    expect(ROLE_OF_KIND).toEqual({ review: "reviewer", verify: "verifier", "flow-audit": "flow-auditor" });
  });

  test("a marker matches only a row that agrees on role, ticket, dispatch and sha", () => {
    expect(stampMatches(marker, row)).toBe(true);
    expect(stampMatches(marker, undefined)).toBe(false);
    for (const wrong of [{ role: "verifier" as const }, { ticketId: "00000000" }, { dispatchId: "ctx_other" }, { sha: "f".repeat(40) }]) {
      expect(stampMatches(marker, { ...row, ...wrong })).toBe(false);
    }
  });

  test("unstamped cuts a valid trailing marker, leaves other bodies alone and flags a marker above the last line", () => {
    expect(unstamped(stampBody("a\nVERDICT: clean", marker))).toEqual({ text: "a\nVERDICT: clean" });
    expect(unstamped("a\nVERDICT: clean")).toEqual({ text: "a\nVERDICT: clean" });
    const bad = "a\n<!-- jarvis-verdict role=reviewer -->";
    expect(unstamped(bad)).toEqual({ text: bad });
    const above = `${stampLine(marker)}\nVERDICT: clean`;
    expect(unstamped(above)).toEqual({ text: above, problem: "the marker appears above the last line" });
  });
});
