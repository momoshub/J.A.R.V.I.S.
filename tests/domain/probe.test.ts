import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildReport,
  candidateIsA,
  contrastOf,
  DEFAULT_MAX_CASES,
  DEFAULT_RUNS,
  estimateSpend,
  formatEstimate,
  formatHistory,
  historyOf,
  judgePrompt,
  ledgerKey,
  ledgerLinesIn,
  parseLedger,
  PROBE_ROUND_CAP,
  type RunRecord,
  roundGate,
  loadCases,
  outcomeOf,
  type PairResult,
  parseCase,
  parseProbeArgs,
  parseVerdict,
  probeTexts,
  splitSections,
  tally,
  textLabel,
} from "../../src/domain/probe.ts";

const good = { id: "a-case", message: "hello there", traits: ["greets back"] };
const file = (name: string, body: unknown) => ({ file: name, text: JSON.stringify(body) });

describe("parseProbeArgs", () => {
  test("--path with defaults", () => {
    const o = parseProbeArgs(["--path", "skills/x.md"]);
    expect(o).toMatchObject({ path: "skills/x.md", baseRef: "origin/main", runs: DEFAULT_RUNS, maxCases: DEFAULT_MAX_CASES, dryRun: false });
  });
  test("--base with --candidate and every option", () => {
    const o = parseProbeArgs(["--base", "a.md", "--candidate", "b.md", "--runs", "3", "--max-cases", "4", "--model", "haiku", "--judge-model", "sonnet", "--cases", "c", "--out", "r.md", "--dry-run"]);
    expect(o).toMatchObject({ baseFile: "a.md", candidateFile: "b.md", runs: 3, maxCases: 4, model: "haiku", judgeModel: "sonnet", casesDir: "c", out: "r.md", dryRun: true });
  });
  test("--help needs nothing else", () => {
    expect(parseProbeArgs(["--help"]).help).toBe(true);
  });
  test("refuses what it cannot run", () => {
    expect(() => parseProbeArgs([])).toThrow("name what to compare");
    expect(() => parseProbeArgs(["--base", "a.md"])).toThrow("name what to compare");
    expect(() => parseProbeArgs(["--path", "a", "--base", "b", "--candidate", "c"])).toThrow("not both");
    expect(() => parseProbeArgs(["--path"])).toThrow("needs a value");
    expect(() => parseProbeArgs(["--path", "--dry-run"])).toThrow("needs a value");
    expect(() => parseProbeArgs(["--path", "a", "--bogus"])).toThrow("unknown argument --bogus");
  });
  test("bounds the cost knobs", () => {
    for (const bad of ["0", "6", "1.5", "x", ""]) expect(() => parseProbeArgs(["--path", "a", "--runs", bad])).toThrow("--runs");
    expect(parseProbeArgs(["--path", "a"]).caseIds).toEqual([]);
    expect(parseProbeArgs(["--path", "a", "--case", "x", "--case", "y"]).caseIds).toEqual(["x", "y"]);
    expect(() => parseProbeArgs(["--path", "a", "--case"])).toThrow("--case needs a value");
    for (const bad of ["0", "17"]) expect(() => parseProbeArgs(["--path", "a", "--max-cases", bad])).toThrow("--max-cases");
    expect(parseProbeArgs(["--path", "a", "--runs", "5", "--max-cases", "10"]).runs).toBe(5);
  });
});

describe("case loading", () => {
  test("a valid case is trimmed and returned", () => {
    expect(parseCase("f.json", { ...good, message: "  hi  ", traits: [" a "] })).toEqual({ id: "a-case", message: "hi", traits: ["a"] });
  });
  test.each([
    ["not an object", [], "JSON object"],
    ["bad id", { ...good, id: "Bad Id" }, "id must be"],
    ["empty message", { ...good, message: "  " }, "message"],
    ["long message", { ...good, message: "x".repeat(2001) }, "message"],
    ["no traits", { ...good, traits: [] }, "traits"],
    ["too many traits", { ...good, traits: ["1", "2", "3", "4", "5", "6", "7"] }, "traits"],
    ["blank trait", { ...good, traits: ["ok", " "] }, "each trait"],
    ["non-string trait", { ...good, traits: [3] }, "each trait"],
  ])("rejects %s", (_name, raw, why) => {
    expect(() => parseCase("f.json", raw)).toThrow(why);
  });
  test("loads in file-name order and names the broken file", () => {
    const cases = loadCases([file("b.json", { ...good, id: "second" }), file("a.json", { ...good, id: "first" })]);
    expect(cases.map((c) => c.id)).toEqual(["first", "second"]);
    expect(() => loadCases([{ file: "x.json", text: "{nope" }])).toThrow("x.json: not valid JSON");
  });
  test("refuses a repeated id and an empty set", () => {
    expect(() => loadCases([file("a.json", good), file("b.json", good)])).toThrow("already used");
    expect(() => loadCases([])).toThrow("no replay cases");
  });
});

describe("the seed cases", () => {
  const dir = resolve(import.meta.dir, "..", "..", "docs", "probe-cases");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const texts = files.map((f) => ({ file: f, text: readFileSync(join(dir, f), "utf8") }));
  // The set grows by one case per behaviour change (a PR probes its own with --case), so it is not capped by
  // what one run may take (HARD_MAX_CASES): the harness reads the first 5 unless --max-cases says more.
  test("at least 3 valid cases ship, every file parses, and ids are unique", () => {
    const cases = loadCases(texts);
    expect(cases.length).toBeGreaterThanOrEqual(3);
    expect(cases.length).toBe(files.length);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });
  test("hold nothing the leak guard or a public repo should not see", () => {
    for (const { file: f, text } of texts) {
      expect(text, f).not.toMatch(/\b[UCWTDGB][A-Z0-9]{8,}\b/); // a Slack id
      expect(text, f).not.toMatch(/slack\.com|@[\w.-]+\.\w{2,}|https?:\/\//i); // a workspace link, an email, any url
      expect(text, f).not.toMatch(/xox[a-z]-|ghp_|sk-/); // a token
    }
  });
});

describe("estimate", () => {
  const cases = loadCases([file("a.json", good), file("b.json", { ...good, id: "other" })]);
  test("counts every call: two answers and one judgement per run", () => {
    const e = estimateSpend("base text", "candidate text", cases, 2);
    expect(e.calls).toBe(2 * 2 * 3);
    expect(e.inputTokens).toBeGreaterThan(0);
    expect(e.outputTokens).toBeGreaterThan(0);
  });
  test("grows with the text and with the runs", () => {
    const small = estimateSpend("x", "x", cases, 1);
    expect(estimateSpend("x".repeat(40_000), "x", cases, 1).inputTokens).toBeGreaterThan(small.inputTokens + 10_000);
    expect(estimateSpend("x", "x", cases, 3).calls).toBe(small.calls * 3);
  });
  test("reads as one line", () => {
    expect(formatEstimate(estimateSpend("a", "b", cases, 2), 2, 2)).toContain("2 cases x 2 runs x 2 versions + 4 judgements = 12 model calls");
  });
});

describe("judging", () => {
  test("the A/B layout is fixed per case and run, and spread over both", () => {
    expect(candidateIsA("lead", 1)).toBe(candidateIsA("lead", 1));
    const sides = new Set(Array.from({ length: 30 }, (_, i) => candidateIsA("lead", i + 1)));
    expect(sides.size).toBe(2);
  });
  test("the prompt carries the message, the traits and both answers, and says nothing of base or candidate", () => {
    const p = judgePrompt(parseCase("f", good), "ANSWER-ONE", "ANSWER-TWO");
    expect(p).toContain("hello there");
    expect(p).toContain("- greets back");
    expect(p.indexOf("ANSWER-ONE")).toBeLessThan(p.indexOf("ANSWER-TWO"));
    expect(p.toLowerCase()).not.toMatch(/base|candidate|old version|new version/);
  });
  test("reads a bare, fenced or prefaced verdict", () => {
    expect(parseVerdict('{"winner":"A","a":"leads","b":"pads"}')).toEqual({ winner: "A", a: "leads", b: "pads" });
    expect(parseVerdict('```json\n{"winner": "b", "a": "two\\nlines", "b": "x"}\n```')).toEqual({ winner: "B", a: "two lines", b: "x" });
    expect(parseVerdict('Here you go: {"winner":"Tie"}')).toEqual({ winner: "tie", a: "", b: "" });
  });
  test("refuses a reply with no usable verdict", () => {
    for (const bad of ["", "no json here", "{broken", '{"winner":"C"}', '{"winner":3}', "[1]", "{}"]) expect(parseVerdict(bad)).toBeUndefined();
  });
  test("maps what the judge said about A and B back to candidate and base", () => {
    const v = { winner: "A", a: "leads with the answer", b: "opens with filler" } as const;
    expect(contrastOf(v, true)).toBe("candidate leads with the answer; base opens with filler");
    expect(contrastOf(v, false)).toBe("candidate opens with filler; base leads with the answer");
    expect(contrastOf({ winner: "tie", a: "", b: "" }, true)).toBe("");
    expect(contrastOf({ winner: "A", a: "x", b: "" }, false)).toBe("base x");
  });
  test("maps the judge's pick back to a version", () => {
    expect(outcomeOf({ winner: "A", a: "", b: "" }, true)).toBe("candidate");
    expect(outcomeOf({ winner: "A", a: "", b: "" }, false)).toBe("base");
    expect(outcomeOf({ winner: "B", a: "", b: "" }, true)).toBe("base");
    expect(outcomeOf({ winner: "B", a: "", b: "" }, false)).toBe("candidate");
    expect(outcomeOf({ winner: "tie", a: "", b: "" }, true)).toBe("tie");
  });
});

describe("report", () => {
  const results: PairResult[] = [
    { caseId: "one", run: 1, outcome: "candidate", contrast: "candidate leads with the answer" },
    { caseId: "one", run: 2, outcome: "tie", contrast: "" },
    { caseId: "two", run: 1, outcome: "base", contrast: "base keeps the language" },
    { caseId: "two", run: 2, error: "claude failed: boom" },
  ];
  const base = { baseLabel: textLabel("a.md", "old"), candidateLabel: textLabel("b.md", "new"), model: "sonnet", judgeModel: "opus", runs: 2 };
  test("tally counts each outcome and the failures", () => {
    expect(tally(results)).toEqual({ candidate: 1, base: 1, tie: 1, errors: 1 });
  });
  test("names the totals, a row per case, the contrasts and the failures", () => {
    const r = buildReport({ ...base, results, usage: { inputTokens: 12345, outputTokens: 678, costUsd: 0.5 } });
    expect(r).toContain("**Candidate 1 wins, base 1 wins, 1 ties**, 1 pair not judged");
    expect(r).toContain("| one | 1 | 0 | 1 |");
    expect(r).toContain("| two | 0 | 1 | 0 (+1 failed) |");
    expect(r).toContain("- `one` run 1, candidate wins: candidate leads with the answer");
    expect(r).toContain("- `two` run 1, base wins: base keeps the language");
    expect(r).toContain("### Not judged");
    expect(r).toContain("`two` run 2: claude failed: boom");
    expect(r).toContain("12,345 input and 678 output tokens, $0.50");
    expect(r).toContain(textLabel("a.md", "old"));
  });
  test("says who is ahead, and when nobody is", () => {
    const win = (n: number): PairResult[] => Array.from({ length: n }, (_, i) => ({ caseId: "c", run: i + 1, outcome: "candidate", contrast: "x" }));
    expect(buildReport({ ...base, results: win(3) })).toContain("Candidate ahead by 3 of 3 judged pairs.");
    expect(buildReport({ ...base, results: [{ caseId: "c", run: 1, outcome: "tie", contrast: "" }] })).toContain("No behavioural difference");
    expect(buildReport({ ...base, results: [{ caseId: "c", run: 1, error: "e" }] })).toContain("no evidence either way");
    const thin: PairResult[] = [...win(2), { caseId: "c", run: 3, outcome: "base", contrast: "y" }, { caseId: "c", run: 4, outcome: "tie", contrast: "" }, { caseId: "c", run: 5, outcome: "tie", contrast: "" }];
    expect(buildReport({ ...base, results: thin })).toContain("a thin margin");
  });
  test("an all-tie report has no contrasts to list", () => {
    expect(buildReport({ ...base, results: [{ caseId: "c", run: 1, outcome: "tie", contrast: "" }] })).toContain("None: every judged pair was a tie.");
  });
});

describe("probeTexts: an oversized text is probed through its changed sections", () => {
  const section = (n: number, fill = "x") => `## Section ${n}\n${`${fill} line of section ${n}\n`.repeat(20)}`;
  const doc = (count: number, edit: Record<number, string> = {}) => `# Title\nintro\n\n${Array.from({ length: count }, (_, i) => section(i, edit[i] ?? "x")).join("\n")}`;
  const MAX = 4_000;

  test("a text within the limit is returned untouched", () => {
    const r = probeTexts("Be brief.", "Be brief and lead with the answer.", MAX);
    expect(r).toEqual({ ok: true, base: "Be brief.", candidate: "Be brief and lead with the answer.", sliced: false });
  });

  test("an oversized text with one changed section probes only that section, with context", () => {
    const base = doc(40);
    const candidate = doc(40, { 20: "y" });
    expect(base.length).toBeGreaterThan(MAX);
    const r = probeTexts(base, candidate, MAX);
    if (!r.ok) throw new Error(r.message);
    expect(r.sliced).toBe(true);
    expect(r.candidate).toContain("y line of section 20");
    expect(r.base).toContain("x line of section 20");
    expect(r.candidate).not.toContain("section 5\n");
    expect(r.base.length).toBeLessThan(MAX);
    expect(r.candidate).toContain("[under: # Title]");
    expect(r.candidate).toContain("x line of section 19");
    expect(r.candidate).toContain("x line of section 21");
    expect(r.candidate).toContain("[... unchanged sections omitted ...]");
    expect(r.note).toContain("1 changed section");
  });

  test("an added and a removed section land on the side that has them", () => {
    const base = doc(40);
    const candidate = `${doc(40)}\n## Brand new\nfresh rule\n`;
    const added = probeTexts(base, candidate, MAX);
    if (!added.ok) throw new Error(added.message);
    expect(added.candidate).toContain("fresh rule");
    expect(added.base).not.toContain("fresh rule");
    const removed = probeTexts(candidate, base, MAX);
    if (!removed.ok) throw new Error(removed.message);
    expect(removed.base).toContain("fresh rule");
    expect(removed.candidate).not.toContain("fresh rule");
  });

  test("an added or removed item leaves both slices non-empty and sharing the neighbouring text", () => {
    const item = (n: number) => `- **Fact ${n}**: ${"x ".repeat(300)}`;
    const facts = Array.from({ length: 40 }, (_, i) => item(i));
    const withNew = [...facts.slice(0, 20), "- **New rule**: always lead with the answer.", ...facts.slice(20)];
    const text = (l: string[]) => `# Key facts\n${l.join("\n")}\n`;
    for (const [base, cand] of [[text(facts), text(withNew)], [text(withNew), text(facts)]] as const) {
      const r = probeTexts(base, cand, MAX);
      if (!r.ok) throw new Error(r.message);
      expect(r.base.length).toBeGreaterThan(0);
      expect(r.candidate.length).toBeGreaterThan(0);
      for (const side of [r.base, r.candidate]) {
        expect(side).toContain("**Fact 19**");
        expect(side).toContain("**Fact 20**");
      }
      expect([r.base, r.candidate].filter((x) => x.includes("**New rule**"))).toHaveLength(1);
    }
  });

  test("a heading inside a code fence does not split a section; a repeated heading stays distinct", () => {
    const text = "# A\n```\n## not a heading\n```\n## Same\none\n## Same\ntwo\n";
    expect(splitSections(text).map((s) => s.key)).toEqual(["# A#1", "# A > ## Same#1", "# A > ## Same#2"]);
  });

  test("one huge section made of list items falls back to the changed items (AGENTS.md is one long list)", () => {
    const item = (n: number, fill: string) => `- **Fact ${n}**: ${`${fill} `.repeat(300)}`;
    const list = (edit?: number) => `# Key facts\n${Array.from({ length: 40 }, (_, i) => item(i, i === edit ? "y" : "x")).join("\n")}\n`;
    const r = probeTexts(list(), list(20), MAX);
    if (!r.ok) throw new Error(r.message);
    expect(r.sliced).toBe(true);
    expect(r.candidate).toContain("**Fact 20**");
    expect(r.candidate).toContain("y y y");
    expect(r.candidate).not.toContain("**Fact 5**");
    expect(r.note).toContain("1 changed section or list item");
    expect(r.candidate.length).toBeLessThan(MAX);
  });

  test("an oversized text whose changes alone are over the limit is refused with the reason", () => {
    const base = doc(40);
    const candidate = doc(40, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [i, "z"])));
    const r = probeTexts(base, candidate, MAX);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toMatch(/changed section.* alone are/);
    expect(r.message).toContain(`still over the ${MAX}`);
  });

  test("an oversized text with nothing changed is refused", () => {
    const base = doc(40);
    const r = probeTexts(base, base, MAX);
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.message).toContain("no changed section");
  });
});

describe("the run ledger", () => {
  const key = ledgerKey("base text", "candidate text");
  const done = (id: string, wins: number, losses: number, ties = 0, over: Partial<RunRecord> = {}): RunRecord => ({ id, key, file: "guide.md", head: "abc123456789", time: `2026-01-01T10:0${id}:00Z`, state: "done", wins, losses, ties, errors: 0, ...over });

  test("the key follows the texts, not the path, the file name or the commit, and changes with either text", () => {
    expect(ledgerKey("base text", "candidate text")).toBe(key);
    expect(ledgerKey("base text", "candidate text 2")).not.toBe(key);
    expect(ledgerKey("base 2", "candidate text")).not.toBe(key);
  });

  test("whitespace alone does not make a new text, so reformatting cannot reset the count", () => {
    expect(ledgerKey("base  text\n", " candidate\ttext\n\n")).toBe(key);
  });

  test("parseLedger skips a torn or foreign line and keeps the rest", () => {
    const good = JSON.stringify(done("1", 3, 4));
    expect(parseLedger(`${good}\n{"id":"2","key"\nnot json\n{"x":1}\n${good}`)).toHaveLength(2);
  });

  test("the verdict is the sum of all runs, not the last or the best: 3/4 then 2/5 then 9/6 is a win only on the sum", () => {
    const h = historyOf([done("1", 3, 4), done("2", 2, 5), done("3", 9, 6)], key);
    expect([h.wins, h.losses, h.ties, h.rounds.length]).toEqual([14, 15, 0, 3]);
    expect(h.verdict).toBe("loss");
    expect(h.notWinning).toBe(2); // the 9/6 run won by itself: only the sum says loss
  });

  test("a run that started and never finished counts as a round, once, and adds no votes", () => {
    const records = [done("1", 3, 4), { ...done("2", 0, 0), state: "started" as const }, { ...done("3", 5, 1), id: "3" }, { ...done("3", 5, 1), state: "started" as const }];
    const h = historyOf(records, key);
    expect(h.rounds).toHaveLength(3);
    expect([h.wins, h.losses]).toEqual([8, 5]);
    expect(h.notWinning).toBe(2);
  });

  test("records of another key are not counted", () => {
    expect(historyOf([done("1", 0, 9, 0, { key: "other|a|b" })], key).rounds).toHaveLength(0);
  });

  test("the gate allows runs until three rounds did not win, then stops with the sum and the way out", () => {
    expect(roundGate(historyOf([], key))).toEqual({ ok: true, round: 1 });
    expect(roundGate(historyOf([done("1", 3, 4), done("2", 2, 5)], key))).toEqual({ ok: true, round: 3 });
    const stopped = roundGate(historyOf([done("1", 3, 4), done("2", 2, 5), done("3", 4, 4)], key));
    expect(stopped.ok).toBe(false);
    expect(!stopped.ok && stopped.message).toContain("9 wins, 13 losses");
    expect(!stopped.ok && stopped.message).toContain("--extend-rounds");
  });

  test("three non-winning rounds whose sum wins do not stop the gate; an approved extension opens the next round", () => {
    expect(roundGate(historyOf([done("1", 1, 2), done("2", 1, 2), done("3", 9, 9, 0, { time: "2026-01-01T10:09:00Z" }), done("4", 30, 0)], key)).ok).toBe(true);
    const h = historyOf([done("1", 3, 4), done("2", 2, 5), done("3", 4, 4)], key);
    expect(roundGate(h, 1)).toEqual({ ok: true, round: 4 });
    expect(PROBE_ROUND_CAP).toBe(3);
  });

  test("the report block has a machine line, a row per run and the sum", () => {
    const h = historyOf([done("1", 3, 4), done("2", 2, 5)], key);
    const block = formatHistory("guide.md", "abc123456789ffff", key, h, 1);
    expect(block).toContain("| all | | | 5 | 9 | 0 | |");
    expect(block.match(/^\| \d+ \|/gm)).toHaveLength(2);
    expect(ledgerLinesIn(block)).toEqual([{ file: "guide.md", head: "abc123456789", text: key.split("|")[1] as string, runs: 2, verdict: "loss" }]);
    expect(block).toContain("extension=1");
  });
});
