import { describe, expect, test } from "bun:test";
import { evaluateGate, namesSha, parseGateList, touchesRuntime, type GateInput } from "../../src/domain/mergeGate.ts";
import { bodyHashOf, kindOf, stampBody } from "../../src/domain/verdictStamp.ts";
import type { VerdictRole } from "../../src/domain/workerTicket.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const BOT = "jarvis[bot]";

const base = (over: Partial<GateInput> = {}): GateInput => ({
  sha: SHA,
  pr: { state: "open", merged: false, draft: false, headSha: SHA, author: BOT, mergeable: true, mergeState: "clean" },
  files: ["src/domain/x.ts"],
  checks: [
    { name: "checks", status: "completed", conclusion: "success" },
    { name: "gitleaks", status: "completed", conclusion: "success" },
  ],
  reviews: [{ login: "rev", body: "[review round 1]\nall fine\nVERDICT: clean", commitId: SHA }],
  comments: [{ login: "rev", body: `[verify]\nverified ${SHA.slice(0, 7)}\nVERDICT: verified` }],
  requiredChecks: ["checks", "gitleaks"],
  attesters: ["rev"],
  botLogin: BOT,
  ...over,
});

const refusedWith = (input: GateInput, part: string) => {
  const d = evaluateGate(input);
  expect(d.decision).toBe("refused");
  expect("reasons" in d && d.reasons.join("\n")).toContain(part);
};

describe("touchesRuntime", () => {
  test("only plain doc files outside the steering paths are not runtime", () => {
    expect(touchesRuntime(["README.md", "docs/a.png", "docs/a.md", "docs/spec.pdf", "LICENSE", "docs/probe-reports/pr137-1.md"])).toBe(false);
  });
  test("steering files fail closed: skills, guides, instruction files, settings, mcp config and hooks are runtime, as are dashboard UI and .env.example", () => {
    for (const f of [".claude/skills/verify/SKILL.md", "data/prompt-guides/x.md", "CLAUDE.md", "AGENTS.md", "sub/agents.md", ".claude/settings.json", ".mcp.json", "data/adapter-mirror/skills/x/SKILL.md", "docs/probe-cases/1.json", "SECURITY.md", "ARCHITECTURE.md", "web/src/App.tsx", ".env.example"]) {
      expect([f, touchesRuntime(["README.md", f])]).toEqual([f, true]);
    }
  });
  test("a docs/ folder exempts only files that cannot run: an svg, txt or mdx there is runtime", () => {
    for (const f of ["docs/logo.svg", "docs/notes.txt", "docs/page.mdx", "docs/requirements.txt"]) expect(touchesRuntime(["README.md", f])).toBe(true);
  });
  test("anything else is: source, scripts, CI, tests, config", () => {
    for (const f of ["src/a.ts", "bin/merge-when-green.sh", ".github/workflows/ci.yml", "tests/a.test.ts", "package.json"]) expect(touchesRuntime(["README.md", f])).toBe(true);
  });
});

describe("evaluateGate", () => {
  test("green checks + clean review + verify on the sha -> merge, as runtime", () => {
    expect(evaluateGate(base())).toEqual({ decision: "merge", runtime: true });
  });

  test("a docs-only PR needs the checks and nothing else", () => {
    expect(evaluateGate(base({ files: ["README.md"], reviews: [], comments: [] }))).toEqual({ decision: "merge", runtime: false });
  });

  test("an incomplete file list counts as runtime", () => {
    refusedWith(base({ files: ["README.md"], filesComplete: false, reviews: [], comments: [] }), "review");
    expect(evaluateGate(base({ files: ["README.md"], filesComplete: true, reviews: [], comments: [] })).decision).toBe("merge");
  });

  test("closed, merged and draft PRs are refused", () => {
    refusedWith(base({ pr: { ...base().pr, state: "closed" } }), "closed");
    refusedWith(base({ pr: { ...base().pr, state: "closed", merged: true } }), "already merged");
    refusedWith(base({ pr: { ...base().pr, draft: true } }), "draft");
  });

  test("a head that is not the named sha waits (a push may be on its way)", () => {
    const d = evaluateGate(base({ pr: { ...base().pr, headSha: "f".repeat(40) } }));
    expect(d.decision).toBe("pending");
  });

  test("conflicts -> conflict, whatever else is true", () => {
    expect(evaluateGate(base({ pr: { ...base().pr, mergeable: false, mergeState: "dirty" } })).decision).toBe("conflict");
    expect(evaluateGate(base({ pr: { ...base().pr, mergeable: null, mergeState: "dirty" } })).decision).toBe("conflict");
  });

  test("mergeability not computed yet waits", () => {
    expect(evaluateGate(base({ pr: { ...base().pr, mergeable: null, mergeState: "unknown" } })).decision).toBe("pending");
  });

  test("a red or cancelled check is refused, even a non-required one", () => {
    refusedWith(base({ checks: [...base().checks, { name: "other", status: "completed", conclusion: "failure" }] }), "other: failure");
    expect(evaluateGate(base({ checks: [{ name: "checks", status: "completed", conclusion: "cancelled" }, base().checks[1]!] })).decision).toBe("pending");
  });

  test("a superseded cancelled run and a push-skipped run next to the green one do not make the check red (the shape real heads have)", () => {
    const run = (status: string, conclusion: string | null) => ({ name: "checks", status, conclusion });
    const gl = { name: "gitleaks", status: "completed", conclusion: "success" };
    expect(evaluateGate(base({ checks: [run("completed", "success"), run("completed", "cancelled"), run("completed", "skipped"), gl] })).decision).toBe("merge");
  });

  test("a required check with only skipped or only cancelled runs has not run: pending, never merge (a push-only `checks` run skips by its own `if:`)", () => {
    const gl = { name: "gitleaks", status: "completed", conclusion: "success" };
    for (const conclusion of ["skipped", "cancelled"]) {
      const d = evaluateGate(base({ checks: [{ name: "checks", status: "completed", conclusion }, gl] }));
      expect(d.decision).toBe("pending");
      expect("reasons" in d && d.reasons.join()).toContain("has not run on this head");
    }
  });

  test("a non-required name with only skipped runs is fine, only cancelled is red", () => {
    const ok = [...base().checks];
    expect(evaluateGate(base({ checks: [...ok, { name: "extra", status: "completed", conclusion: "skipped" }] })).decision).toBe("merge");
    refusedWith(base({ checks: [...ok, { name: "extra", status: "completed", conclusion: "cancelled" }] }), "extra: cancelled");
  });

  test("a red run is never hidden by a later green one of the same name (a second producer could post it); a running one waits", () => {
    const gl = { name: "gitleaks", status: "completed", conclusion: "success" };
    refusedWith(base({ checks: [{ name: "checks", status: "completed", conclusion: "failure" }, { name: "checks", status: "completed", conclusion: "success" }, gl] }), "checks: failure");
    refusedWith(base({ checks: [{ name: "checks", status: "completed", conclusion: "success" }, { name: "checks", status: "completed", conclusion: "failure" }, gl] }), "checks: failure");
    expect(evaluateGate(base({ checks: [{ name: "checks", status: "completed", conclusion: "success" }, { name: "checks", status: "in_progress", conclusion: null }, gl] })).decision).toBe("pending");
  });

  test("a required check missing or still running waits; neutral counts as green, skipped alone does not", () => {
    expect(evaluateGate(base({ checks: [base().checks[0]!] })).decision).toBe("pending");
    expect(evaluateGate(base({ checks: [{ name: "checks", status: "in_progress", conclusion: null }, base().checks[1]!] })).decision).toBe("pending");
    expect(evaluateGate(base({ checks: [{ name: "checks", status: "completed", conclusion: "neutral" }, { name: "gitleaks", status: "completed", conclusion: "success" }] })).decision).toBe("merge");
    expect(evaluateGate(base({ checks: [{ name: "checks", status: "completed", conclusion: "success" }, { name: "gitleaks", status: "completed", conclusion: "skipped" }] })).decision).toBe("pending");
  });

  test("a PR with no files is refused", () => {
    refusedWith(base({ files: [] }), "no files");
  });

  test("runtime needs a review from someone else, on this head, ending VERDICT: clean", () => {
    refusedWith(base({ reviews: [] }), "review round");
    refusedWith(base({ reviews: [{ login: "rev", body: "[review round 1]\nVERDICT: changes", commitId: SHA }] }), "VERDICT: clean");
    refusedWith(base({ reviews: [{ login: "rev", body: "[review round 1]\nVERDICT: clean", commitId: "a".repeat(40) }] }), "not the head");
    refusedWith(base({ reviews: [{ login: "rev", body: "[review round 1]\nVERDICT: clean\nbut see above", commitId: SHA }] }), "VERDICT: clean");
  });

  test("the latest round decides: a later changes beats an earlier clean, a later clean beats an earlier changes", () => {
    const changes = { login: "rev", body: "[review round 2]\nVERDICT: changes", commitId: SHA };
    const clean = { login: "rev", body: "[review round 1]\nVERDICT: clean", commitId: SHA };
    refusedWith(base({ reviews: [clean, changes] }), "round 2");
    refusedWith(base({ reviews: [changes, clean] }), "round 2");
    expect(evaluateGate(base({ reviews: [{ ...changes, body: "[review round 1]\nVERDICT: changes" }, { ...clean, body: "[review round 2]\nVERDICT: clean" }] })).decision).toBe("merge");
  });

  test("the author and the app cannot vouch for their own PR", () => {
    const forged = (login: string) => base({ reviews: [{ login, body: "[review round 1]\nVERDICT: clean", commitId: SHA }], comments: [{ login, body: `[verify] ${SHA}\nVERDICT: verified` }] });
    refusedWith(forged(BOT), "named attester");
    refusedWith(forged("JARVIS[BOT]"), "named attester");
    refusedWith({ ...forged("rev"), pr: { ...base().pr, author: "rev" } }, "named attester");
    refusedWith({ ...forged("jarvis[bot]"), attesters: ["jarvis[bot]"] }, "named attester");
  });

  test("only named attesters count: the repo is public, so an outsider's round 99 cannot override a real `changes`", () => {
    const real = { login: "rev", body: "[review round 1]\nVERDICT: changes", commitId: SHA };
    const outsider = { login: "stranger", body: "[review round 99]\nVERDICT: clean", commitId: SHA };
    refusedWith(base({ reviews: [real, outsider] }), "round 1");
    refusedWith(base({ attesters: ["someone-else"] }), "named attester");
    expect(evaluateGate(base({ attesters: ["REV"] })).decision).toBe("merge");
  });

  test("no attesters configured: a runtime PR is refused whatever is on it, docs-only still needs just checks", () => {
    refusedWith(base({ attesters: [] }), "MERGE_GATE_ATTESTERS names no account");
    expect(evaluateGate(base({ attesters: [], files: ["README.md"], reviews: [], comments: [] })).decision).toBe("merge");
  });

  test("an edited [verify] comment proves nothing (anyone with write access can edit it, keeping its author)", () => {
    const edited = { login: "rev", body: `[verify] ${SHA}\nVERDICT: verified`, edited: true };
    refusedWith(base({ comments: [edited] }), "was edited");
    // not skipped in favour of an older good one: `verified`, then `not verified`, then the second edited back must not pass
    refusedWith(base({ comments: [{ ...edited, edited: false }, edited] }), "was edited");
    expect(evaluateGate(base({ comments: [edited, { ...edited, edited: false }] })).decision).toBe("merge");
  });

  test("verify: must exist, say verified, and name the head", () => {
    refusedWith(base({ comments: [] }), "[verify]");
    refusedWith(base({ comments: [{ login: "rev", body: `[verify] ${SHA}\nVERDICT: not verified - missing evidence` }] }), "does not end `VERDICT: verified`");
    refusedWith(base({ comments: [{ login: "rev", body: `[verify] ${"a".repeat(40)}\nVERDICT: verified` }] }), "does not name the head");
  });

  test("the latest [verify] comment wins: a failed one after a verified one blocks, a stale one is replaced", () => {
    const ok = { login: "rev", body: `[verify] ${SHA}\nVERDICT: verified` };
    const failed = { login: "rev", body: `[verify] ${SHA}\nVERDICT: not verified - broke` };
    refusedWith(base({ comments: [ok, failed] }), "[verify]");
    expect(evaluateGate(base({ comments: [failed, ok] })).decision).toBe("merge");
  });

  test("a verified line in the middle does not count: the verdict is the last line", () => {
    refusedWith(base({ comments: [{ login: "rev", body: `[verify] ${SHA}\nVERDICT: verified\nthen it broke\nVERDICT: not verified - broke` }] }), "does not end");
  });

  test("a verify that names an old sha is stale after a push", () => {
    refusedWith(base({ comments: [{ login: "rev", body: `[verify] ${"b".repeat(40)}\nVERDICT: verified` }] }), "does not name the head");
  });

  test("every refusal reason is listed at once", () => {
    const d = evaluateGate(base({ reviews: [], comments: [], checks: [{ name: "checks", status: "completed", conclusion: "failure" }, base().checks[1]!] }));
    expect(d.decision).toBe("refused");
    expect("reasons" in d && d.reasons.length).toBe(3);
  });
});

describe("flow audit (MERGE_GATE_FLOW_AUDIT)", () => {
  const audit = (over: { sha?: string; verdict?: string; status?: string; extra?: string } = {}) =>
    `[flow-audit]\nHEAD: ${over.sha ?? SHA}\n| # | Claim | Evidence | Status |\n|---|---|---|---|\n| 1 | fixed | ${SHA.slice(0, 7)} | ${over.status ?? "SUPPORTED"} |\n${over.extra ?? ""}VERDICT: ${over.verdict ?? "clean"}`;
  const withAudit = (body: string, login = "rev", edited = false): GateInput => {
    const b = base();
    return base({ flowAudit: true, comments: [...b.comments, { login, body, edited }] });
  };

  test("off (absent) changes nothing: no audit comment is needed", () => {
    expect(evaluateGate(base())).toEqual({ decision: "merge", runtime: true });
    expect(evaluateGate(base({ flowAudit: false }))).toEqual({ decision: "merge", runtime: true });
  });

  test("on: a clean audit of the head from an attester merges", () => {
    expect(evaluateGate(withAudit(audit()))).toEqual({ decision: "merge", runtime: true });
  });

  test("on: no audit refuses, docs-only PRs included", () => {
    refusedWith(base({ flowAudit: true }), "no [flow-audit] comment from a named attester");
    refusedWith(base({ flowAudit: true, files: ["README.md"], reviews: [], comments: [] }), "no [flow-audit] comment");
  });

  test("on: VERDICT: bullshit found blocks the merge", () => {
    refusedWith(withAudit(audit({ verdict: "bullshit found", status: "FALSE" })), "bullshit found");
  });

  test("on: an audit of another sha is rejected", () => {
    refusedWith(withAudit(audit({ sha: "b".repeat(40) })), "not the head");
  });

  test("on: two VERDICT lines are rejected", () => {
    refusedWith(withAudit(audit({ extra: "VERDICT: bullshit found\n" })), "2 VERDICT lines");
  });

  test("on: an audit by the PR author, the app or a stranger does not count", () => {
    for (const login of ["jarvis[bot]", "stranger"]) refusedWith(withAudit(audit(), login), "no [flow-audit] comment from a named attester");
    refusedWith(base({ flowAudit: true, pr: { ...base().pr, author: "rev" }, comments: [{ login: "rev", body: audit() }] }), "no [flow-audit] comment");
  });

  test("on: a stranger's bullshit-found comment does not shadow the attester's clean one", () => {
    const b = withAudit(audit());
    expect(evaluateGate({ ...b, comments: [...b.comments, { login: "stranger", body: audit({ verdict: "bullshit found", status: "FALSE" }) }] })).toEqual({ decision: "merge", runtime: true });
  });

  test("on: the latest audit of an attester is the one read, and an edited one refuses", () => {
    const b = withAudit(audit());
    refusedWith({ ...b, comments: [...b.comments, { login: "rev", body: audit({ verdict: "bullshit found", status: "FALSE" }) }] }, "bullshit found");
    refusedWith(withAudit(audit(), "rev", true), "was edited after it was posted");
  });

  test("on: with no attesters nobody's audit counts", () => {
    refusedWith({ ...withAudit(audit()), attesters: [] }, "MERGE_GATE_ATTESTERS names no account");
  });
});

describe("role-stamped verdicts (MERGE_GATE_APP_VERDICTS)", () => {
  const BOT_TYPE = "Bot";
  const audit = `[flow-audit]\nHEAD: ${SHA}\n| 1 | fixed | ${SHA.slice(0, 7)} | SUPPORTED |\nVERDICT: clean`;
  const review = "[review round 1]\nVERDICT: clean";
  const verify = `[verify] ${SHA}\nVERDICT: verified`;
  const TICKET: Record<VerdictRole, string> = { reviewer: "a1a1a1a1", verifier: "b2b2b2b2", "flow-auditor": "c3c3c3c3" };
  const DISPATCH: Record<VerdictRole, string> = { reviewer: "ctx_rev", verifier: "ctx_ver", "flow-auditor": "ctx_aud" };
  type Over = { dispatch?: string; sha?: string; edited?: boolean; ticket?: string; noRow?: boolean; rowSha?: string; rowKind?: ReturnType<typeof kindOf>; rowText?: string };
  /** A comment the bot posted for a role ticket, and the audit row it wrote for it. */
  const stamped = (id: number, role: VerdictRole, text: string, o: Over = {}) => {
    const marker = { role, ticketId: o.ticket ?? TICKET[role], dispatchId: o.dispatch ?? DISPATCH[role], sha: o.sha ?? SHA };
    return {
      comment: { id, login: BOT, userType: BOT_TYPE, body: stampBody(text, marker), edited: o.edited ?? false },
      rows: o.noRow ? [] : [{ repo: "o/r", number: 9, commentId: id, ...marker, sha: o.rowSha ?? marker.sha, kind: o.rowKind ?? kindOf(o.rowText ?? text), createdAt: 1, bodyHash: bodyHashOf(stampBody(o.rowText ?? text, marker)) }],
    };
  };
  const world = (items: ReturnType<typeof stamped>[], over: Partial<GateInput> = {}): GateInput =>
    base({
      appVerdicts: true,
      flowAudit: true,
      attesters: [],
      reviews: [],
      comments: items.map((i) => i.comment),
      stamps: items.flatMap((i) => i.rows),
      ...over,
    });
  const good = () => [stamped(1, "reviewer", review), stamped(2, "verifier", verify), stamped(3, "flow-auditor", audit)];

  test("a reviewer, a verifier and a flow auditor, each stamped by the bot for its role ticket, satisfy the gate", () => {
    expect(evaluateGate(world(good()))).toEqual({ decision: "merge", runtime: true });
  });

  test("the attester list is not used for them: empty, it still merges", () => {
    expect(evaluateGate(world(good(), { attesters: [] }))).toEqual({ decision: "merge", runtime: true });
  });

  test("off (absent): a human attester still counts as before", () => {
    expect(evaluateGate(base({ reviews: [{ login: "rev", userType: "User", body: review, commitId: SHA }] }))).toEqual({ decision: "merge", runtime: true });
  });

  test("a docs-only PR needs the stamped flow audit and nothing else", () => {
    expect(evaluateGate(world([stamped(3, "flow-auditor", audit)], { files: ["README.md"] }))).toEqual({ decision: "merge", runtime: false });
    refusedWith(world([], { files: ["README.md"] }), "no [flow-audit] comment stamped by the bot");
  });

  describe("forgery", () => {
    test("a human login: a named attester's verdict words are refused outright, whatever they say", () => {
      const d = world(good().slice(1), { attesters: ["kai-at-momos"], reviews: [{ login: "kai-at-momos", userType: "User", body: review, commitId: SHA }] });
      refusedWith(d, "posted by kai-at-momos, a human account");
      refusedWith(d, "no `[review round N]` review stamped by the bot");
      refusedWith(world(good(), { attesters: ["kai-at-momos"], comments: [...world(good()).comments, { login: "kai-at-momos", userType: "User", body: "[verify]\nVERDICT: failed" }] }), "posted by kai-at-momos");
    });

    test("a stranger's comment is ignored, so no GitHub user can block a PR", () => {
      expect(evaluateGate(world(good(), { comments: [...world(good()).comments, { login: "stranger", userType: "User", body: "[verify]\nVERDICT: failed" }] }))).toEqual({ decision: "merge", runtime: true });
    });

    test("an unstamped app comment: what a writer's own `comment` ticket posts as the app never counts", () => {
      const writer = { id: 9, login: BOT, userType: BOT_TYPE, body: review };
      const w = world(good().slice(1), { comments: [writer, ...good().slice(1).map((i) => i.comment)] });
      refusedWith(w, "no `[review round N]` review stamped by the bot");
      refusedWith(world([], { comments: [{ id: 5, login: BOT, userType: BOT_TYPE, body: verify }] }), "no `[verify]` comment stamped by the bot");
    });

    test("a stamp the writer typed into an app comment: no audit row of the bot's backs it", () => {
      const forged = stamped(1, "reviewer", review, { noRow: true });
      const d = world([forged, ...good().slice(1)]);
      refusedWith(d, "no `[review round N]` review stamped by the bot");
      refusedWith(d, "1 app comment carries a stamp the bot has no matching record of");
    });

    test("a stamp whose row says something else (another role, ticket, dispatch or sha) is not the bot's", () => {
      const mismatches: Over[] = [{ rowSha: "f".repeat(40) }];
      for (const o of mismatches) refusedWith(world([stamped(1, "reviewer", review, o), ...good().slice(1)]), "no `[review round N]` review stamped by the bot");
      const row = stamped(1, "reviewer", review).rows[0]!;
      for (const wrong of [{ role: "verifier" as const }, { ticketId: "deadbeef" }, { dispatchId: "ctx_other" }]) {
        const i = stamped(1, "reviewer", review);
        refusedWith(world([{ comment: i.comment, rows: [{ ...row, ...wrong }] }, ...good().slice(1)]), "no `[review round N]` review stamped by the bot");
      }
    });

    test("a stamped verdict on an old sha: the declared sha must be the head", () => {
      const old = "b".repeat(40);
      refusedWith(world([stamped(1, "reviewer", review, { sha: old }), ...good().slice(1)]), `was stamped on ${old.slice(0, 7)}, not the head`);
      refusedWith(world([...good().slice(0, 2), stamped(3, "flow-auditor", audit, { sha: old })]), "was stamped on");
      refusedWith(world([good()[0]!, stamped(2, "verifier", verify, { sha: old }), good()[2]!]), "was stamped on");
    });

    test("a verdict of the wrong role does not count: a reviewer cannot post the verify or the audit", () => {
      refusedWith(world([good()[0]!, stamped(2, "reviewer", verify, { dispatch: "ctx_rev" }), good()[2]!]), "no `[verify]` comment stamped by the bot");
      refusedWith(world([good()[0]!, good()[1]!, stamped(3, "verifier", audit)]), "no [flow-audit] comment stamped by the bot");
    });

    test("an edited stamped comment refuses the merge: anyone with write access can edit another's comment", () => {
      refusedWith(world([stamped(1, "reviewer", review, { edited: true }), ...good().slice(1)]), "was altered after the bot posted it");
    });

    test("an edit that takes a later verdict's opening words away does not bring an earlier one back: the bot recorded what the comment was", () => {
      const later = (role: VerdictRole, text: string, rowKind: "review" | "verify" | "flow-audit") => stamped(9, role, text, { edited: true, rowKind });
      // a verifier's `[verify] ... failed` edited into plain words, or into another role's words, or an audit edited to carry no marker words
      refusedWith(world([...good(), later("verifier", "verify notes\nVERDICT: failed", "verify")]), "was altered after the bot posted it");
      refusedWith(world([...good(), later("verifier", "[review round 9]\nVERDICT: changes", "verify")]), "was altered after the bot posted it");
      refusedWith(world([...good(), later("flow-auditor", "audit notes\nVERDICT: bullshit found", "flow-audit")]), "was altered after the bot posted it");
      refusedWith(world([...good(), later("reviewer", "review notes\nVERDICT: changes", "review")]), "was altered after the bot posted it");
    });

    test("an edit that strips or mangles the marker of a later verdict does not bring an earlier one back: the bot's row still says what the comment was", () => {
      const later = stamped(9, "verifier", "[verify] later\nVERDICT: failed", { edited: true });
      const withBody = (f: (b: string) => string) => ({ ...later, comment: { ...later.comment, body: f(later.comment.body) } });
      refusedWith(world([...good(), withBody((b) => b.split("\n").slice(0, -1).join("\n"))]), "was altered after the bot posted it"); // marker line removed
      refusedWith(world([...good(), withBody((b) => b.replace("sha=", "sha=0"))]), "was altered after the bot posted it"); // marker malformed
      refusedWith(world([...good(), withBody((b) => b.replace(/sha=[0-9a-f]{40}/, `sha=${"b".repeat(40)}`))]), "was altered after the bot posted it"); // another sha in the marker
    });

    test("GitHub's edited flag is not trusted alone (updated_at has one-second resolution): a body that no longer hashes to what the bot posted refuses", () => {
      const orig = "[verify] later\nVERDICT: not verified";
      const doctored = (edit: (b: string) => string) => {
        const w = stamped(9, "verifier", orig); // edited stays false
        return { ...w, comment: { ...w.comment, body: edit(w.comment.body) } };
      };
      refusedWith(world([...good(), doctored((b) => b.split("\n").slice(0, -1).join("\n"))]), "was altered after the bot posted it"); // marker stripped
      refusedWith(world([...good(), doctored((b) => b.replace("sha=", "sha=0"))]), "was altered after the bot posted it"); // marker mangled
      refusedWith(world([...good(), doctored((b) => b.replace("not verified", "verified"))]), "was altered after the bot posted it"); // marker kept, verdict rewritten
      // an unaltered later negative verdict refuses on its own words, an unaltered note is ignored
      refusedWith(world([...good(), stamped(9, "verifier", orig)]), "VERDICT: verified");
      expect(evaluateGate(world([...good(), stamped(9, "reviewer", "just a note")]))).toEqual({ decision: "merge", runtime: true });
    });

    test("a verdict-shaped comment with a stamp the bot holds no row for refuses: it may be a real negative verdict whose row write failed or has not landed yet", () => {
      refusedWith(world([...good(), stamped(9, "verifier", "[verify] later\nVERDICT: not verified", { noRow: true })]), "holds no record of");
      // no verdict words: nothing is lost by ignoring it
      expect(evaluateGate(world([...good(), stamped(9, "verifier", "a note", { noRow: true })]))).toEqual({ decision: "merge", runtime: true });
    });

    test("an edited stamped comment that never was a verdict is still ignored", () => {
      expect(evaluateGate(world([...good(), stamped(9, "reviewer", "just a note", { edited: true })]))).toEqual({ decision: "merge", runtime: true });
    });

    test("the writer's own dispatch never judges its PR", () => {
      refusedWith(world(good(), { writerDispatch: "ctx_ver" }), "ctx_ver, the writer's own dispatch");
      expect(evaluateGate(world(good(), { writerDispatch: "ctx_writer" }))).toEqual({ decision: "merge", runtime: true });
    });

    test("deleting a later stamped verdict does not bring back an earlier one on the same head: the bot's row outlives the comment", () => {
      const first = stamped(2, "verifier", verify);
      const later = stamped(4, "verifier", `[verify] ${SHA}\nVERDICT: failed`);
      const all = [good()[0]!, first, good()[2]!, later];
      refusedWith(world(all), "does not end `VERDICT: verified`");
      // someone with write access deletes the failing comment: its row remains, the gate sees a hole
      const deleted = world(all);
      refusedWith({ ...deleted, comments: deleted.comments.filter((c) => c.id !== 4) }, "comment 4) was deleted");
      // the same for a flow audit
      const bad = stamped(5, "flow-auditor", `[flow-audit]\nHEAD: ${SHA}\n| 1 | x | ${SHA.slice(0, 7)} | FALSE |\nVERDICT: bullshit found`);
      const w = world([...good(), bad]);
      refusedWith({ ...w, comments: w.comments.filter((c) => c.id !== 5) }, "was deleted");
      // nothing deleted, nothing refused
      expect(evaluateGate(world(good()))).toEqual({ decision: "merge", runtime: true });
    });

    test("a deleted stamped comment of an OLDER sha never blocks a later head; a deleted non-verdict stamped comment on the head does (it may have been edited into one)", () => {
      const old = stamped(7, "reviewer", "[review round 1]\nVERDICT: changes", { sha: "b".repeat(40) });
      const w = world([...good(), old]);
      expect(evaluateGate({ ...w, comments: w.comments.filter((c) => c.id !== 7) })).toEqual({ decision: "merge", runtime: true });
      const note = stamped(8, "reviewer", "a question about the diff");
      const n = world([...good(), note]);
      refusedWith({ ...n, comments: n.comments.filter((c) => c.id !== 8) }, "comment 8) was deleted");
    });

    test("an app comment whose user type is absent or not Bot is not trusted, whatever it carries", () => {
      const i = stamped(1, "reviewer", review);
      for (const userType of [undefined, "User", "Organization"]) {
        const w = world([i, ...good().slice(1)]);
        const comments = w.comments.map((c) => (c.id === 1 ? { ...c, userType } : c));
        refusedWith({ ...w, comments }, "no `[review round N]` review stamped by the bot");
      }
    });

    test("one dispatch holds one role: two roles stamped from one dispatch are refused", () => {
      const one = world([good()[0]!, stamped(2, "verifier", verify, { dispatch: "ctx_rev" }), good()[2]!]);
      refusedWith(one, "ctx_rev holds more than one verdict role");
    });

    test("the app's own PR reviews and a verdict in the PR's reviews never count: only stamped comments do", () => {
      const d = world(good().slice(1), { reviews: [{ login: BOT, userType: BOT_TYPE, body: review, commitId: SHA }] });
      refusedWith(d, "no `[review round N]` review stamped by the bot");
    });

    test("a later stamped verdict of the same kind on the head wins, both ways", () => {
      const changes = stamped(4, "reviewer", "[review round 2]\nVERDICT: changes");
      refusedWith(world([...good(), changes]), "does not end `VERDICT: clean`");
      const again = stamped(5, "reviewer", "[review round 3]\nVERDICT: clean");
      expect(evaluateGate(world([...good(), changes, again]))).toEqual({ decision: "merge", runtime: true });
    });

    test("a stamped marker above the last line (text around it) is not a stamp", () => {
      const i = stamped(1, "reviewer", review);
      const tampered = { ...i.comment, body: `${i.comment.body}\nand a later line` };
      refusedWith(world([{ comment: tampered, rows: i.rows }, ...good().slice(1)]), "no `[review round N]` review stamped by the bot");
    });
  });

  test("a clean audit dressed to hide a FALSE or UNSUPPORTED row does not pass the gate, in every shape", () => {
    const rows = ["| 2 | stale verify | **FALSE** |", "| 2 | stale verify | FALSE (verify on old sha) |", "| 2 | x | ❌ FALSE |", "| 2 | SUPPORTED | FALSE |", "| 2 | x | `UNSUPPORTED` |", "2 | stale verify | FALSE |", "| 2 | **FALSE** | SUPPORTED |", "| 2 | x | UNSUPPORTED | SUPPORTED |"];
    for (const row of rows) {
      const dressed = `[flow-audit]\nHEAD: ${SHA}\n| 1 | a | ${SHA.slice(0, 7)} | SUPPORTED |\n${row}\nVERDICT: clean`;
      refusedWith(world([good()[0]!, good()[1]!, stamped(3, "flow-auditor", dressed)]), "UNSUPPORTED or FALSE row");
      // the same through the plain flag, with no app-verdicts rule in play
      refusedWith(base({ flowAudit: true, comments: [...base().comments, { login: "rev", body: dressed }] }), "UNSUPPORTED or FALSE row");
    }
  });
});

describe("a verdict expires", () => {
  const audit = (verdict: string, status = "SUPPORTED", sha = SHA) => `[flow-audit]\nHEAD: ${sha}\n| 1 | x | ${SHA.slice(0, 7)} | ${status} |\nVERDICT: ${verdict}`;
  const withAudit = (...bodies: string[]): GateInput => base({ flowAudit: true, comments: [...base().comments, ...bodies.map((body) => ({ login: "rev", body }))] });

  test("when the head moves: review, verify and audit each name the sha they judged", () => {
    const other = "b".repeat(40);
    refusedWith(base({ reviews: [{ login: "rev", body: "[review round 1]\nVERDICT: clean", commitId: other }] }), "was written on");
    refusedWith(base({ comments: [{ login: "rev", body: `[verify] ${other}\nVERDICT: verified` }] }), "does not name the head");
    refusedWith(withAudit(audit("clean", "SUPPORTED", other)), "not the head");
  });

  test("when a later word on the same sha contradicts it: the latest of each kind wins", () => {
    refusedWith(withAudit(audit("clean"), audit("bullshit found", "FALSE")), "bullshit found");
    refusedWith(base({ comments: [{ login: "rev", body: `[verify] ${SHA}\nVERDICT: verified` }, { login: "rev", body: `[verify] ${SHA}\nVERDICT: failed` }] }), "does not end `VERDICT: verified`");
    refusedWith(base({ reviews: [{ login: "rev", body: "[review round 2]\nVERDICT: clean", commitId: SHA }, { login: "rev", body: "[review round 2]\nVERDICT: changes", commitId: SHA }] }), "does not end `VERDICT: clean`");
  });

  test("a later clean one on the same sha re-validates it", () => {
    expect(evaluateGate(withAudit(audit("bullshit found", "FALSE"), audit("clean")))).toEqual({ decision: "merge", runtime: true });
  });
});

describe("namesSha / parseGateList", () => {
  test("a full sha or a 7+ hex prefix names it; shorter or different does not", () => {
    expect(namesSha(`ran on ${SHA}`, SHA)).toBe(true);
    expect(namesSha("head 0123456 ok", SHA)).toBe(true);
    expect(namesSha("head 012345 ok", SHA)).toBe(false);
    expect(namesSha("head 0123457 ok", SHA)).toBe(false);
  });
  test("lists drop blanks and fall back", () => {
    expect(parseGateList(" a, ,b ")).toEqual(["a", "b"]);
    expect(parseGateList("", ["x"])).toEqual(["x"]);
    expect(parseGateList(undefined)).toEqual([]);
  });
});
