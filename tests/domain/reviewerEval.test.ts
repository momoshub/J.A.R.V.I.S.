import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEvalCase, privateTextIn, scoreReview, type ReviewerEvalCase } from "../../src/domain/reviewerEval.ts";

const dir = resolve(import.meta.dir, "..", "..", "docs", "reviewer-evals");
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
const load = (f: string): ReviewerEvalCase => {
  const p = parseEvalCase(JSON.parse(readFileSync(resolve(dir, f), "utf8")));
  if (!p.ok) throw new Error(`${f}: ${p.reason}`);
  return p.value;
};

describe("reviewer eval set", () => {
  test("the folder has the check-then-take race that a clean round let through", () => {
    expect(files.length).toBeGreaterThanOrEqual(1);
    expect(files.map(load).some((c) => c.category === "race" && /check/i.test(c.blocker))).toBe(true);
  });

  test("every case parses, is named like its file, and holds no id, token or mention (the repo is public)", () => {
    for (const f of files) {
      const c = load(f);
      expect(f).toMatch(/^\d\d-[a-z0-9-]+\.json$/);
      expect(f).toBe(`${f.slice(0, 2)}-${c.id}.json`);
      expect(privateTextIn(c)).toBeUndefined();
    }
  });

  test("the README documents the shape and the scorer", () => {
    const readme = readFileSync(resolve(dir, "README.md"), "utf8");
    for (const w of ["mustMention", "scoreReview", "no Slack ids"]) expect(readme).toContain(w);
  });
});

describe("parseEvalCase / privateTextIn / scoreReview", () => {
  const good = load(files[0] as string);

  test("refuses what is not a case", () => {
    expect(parseEvalCase(null).ok).toBe(false);
    expect(parseEvalCase({ ...good, category: "style" }).ok).toBe(false);
    expect(parseEvalCase({ ...good, diff: "just words" }).ok).toBe(false);
    expect(parseEvalCase({ ...good, mustMention: [] }).ok).toBe(false);
    expect(parseEvalCase({ ...good, mustMention: [[]] }).ok).toBe(false);
    expect(parseEvalCase({ ...good, blocker: " " }).ok).toBe(false);
  });

  test("spots a Slack id, a token and a mention", () => {
    const fakeId = ["U", "0".repeat(3), "A".repeat(8)].join(""); // built at run time: no id-shaped literal in the source
    expect(privateTextIn({ ...good, blocker: `ask ${fakeId} about it` })).toBeDefined();
    expect(privateTextIn({ ...good, blocker: "token xoxb-123" })).toBeDefined();
    expect(privateTextIn({ ...good, blocker: "ping <@U1>" })).toBeDefined();
    expect(privateTextIn(good)).toBeUndefined();
  });

  test("a hit needs VERDICT: changes and every group of words", () => {
    const body = "[review round 1]\nThis is a race: the await sits between the check and the take.\nVERDICT: changes";
    expect(scoreReview(good, body)).toEqual({ hit: true, missing: [] });
    expect(scoreReview(good, body.replace("changes", "clean")).missing).toEqual(["VERDICT: changes"]);
    expect(scoreReview(good, "[review round 1]\nlooks fine\nVERDICT: clean").hit).toBe(false);
    expect(scoreReview(good, "[review round 1]\nThis is a race.\nVERDICT: changes").missing).toEqual([(good.mustMention[1] ?? []).join(" | ")]);
  });
});
