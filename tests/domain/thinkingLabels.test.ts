import { describe, expect, test } from "bun:test";
import { DEFAULT_THINKING_LABELS, createLabelPicker, parseThinkingLabels } from "../../src/domain/thinkingLabels.ts";

describe("parseThinkingLabels", () => {
  test("one label per line, trimmed, blanks and repeats dropped", () => {
    expect(parseThinkingLabels(" a \r\n\n b\na\n  ")).toEqual(["a", "b"]);
    expect(parseThinkingLabels(undefined)).toEqual([]);
    expect(parseThinkingLabels("   ")).toEqual([]);
  });

  test("a single-line source can name its own separator", () => {
    expect(parseThinkingLabels("a | b|| a", /\|/)).toEqual(["a", "b"]);
  });
});

describe("the default list", () => {
  test("25 spinner verbs and 3 butler phrases, all distinct and non-empty", () => {
    expect(DEFAULT_THINKING_LABELS).toHaveLength(28);
    expect(new Set(DEFAULT_THINKING_LABELS).size).toBe(28);
    expect(DEFAULT_THINKING_LABELS.every((l) => l.trim() === l && l !== "")).toBe(true);
  });
});

describe("createLabelPicker", () => {
  test("never repeats the label it just handed out when there are 2+ labels", () => {
    const pick = createLabelPicker(() => ["a", "b", "c"]);
    let prev = pick();
    for (let i = 0; i < 500; i++) {
      const next = pick();
      expect(next).not.toBe(prev);
      prev = next;
    }
  });

  test("a random of 0 and just under 1 reach the first and last candidate", () => {
    const low = createLabelPicker(() => ["a", "b", "c"], () => 0);
    expect([low(), low(), low()]).toEqual(["a", "b", "a"]);
    const high = createLabelPicker(() => ["a", "b", "c"], () => 0.9999999);
    expect([high(), high(), high()]).toEqual(["c", "b", "c"]);
  });

  test("two labels alternate", () => {
    const pick = createLabelPicker(() => ["a", "b"]);
    const first = pick();
    expect([pick(), pick(), pick()]).toEqual(first === "a" ? ["b", "a", "b"] : ["a", "b", "a"]);
  });

  test("one label repeats it, none gives an empty string", () => {
    const one = createLabelPicker(() => ["only"]);
    expect([one(), one()]).toEqual(["only", "only"]);
    expect(createLabelPicker(() => [])()).toBe("");
  });

  test("the list is read on every pick, so a dashboard edit applies at once", () => {
    let labels: readonly string[] = ["a", "b"];
    const pick = createLabelPicker(() => labels);
    pick();
    labels = ["x"];
    expect(pick()).toBe("x");
  });
});
