import { describe, expect, test } from "bun:test";
import { choiceOf, CUSTOM, customProblem, submittedModel } from "../../web/src/modelChoice.ts";
import { MODEL_PATTERN, modelOptions } from "../../src/domain/taskTuning.ts";

// The very options the API serves, so the web's rules are checked against the server's pattern, not a copy of it.
const options = modelOptions();

describe("model select", () => {
  test("a stored value opens as default, as its listed entry, or as custom when it is in neither list", () => {
    expect(choiceOf("", options)).toBe("");
    expect(choiceOf("fable", options)).toBe("fable");
    expect(choiceOf("claude-haiku-4-5-20251001", options)).toBe("claude-haiku-4-5-20251001");
    expect(choiceOf("claude-opus-5-6", options)).toBe(CUSTOM);
  });

  test("the form submits the picked entry, or the typed id trimmed when custom is picked", () => {
    expect(submittedModel("sonnet", "ignored")).toBe("sonnet");
    expect(submittedModel("", "ignored")).toBe("");
    expect(submittedModel(CUSTOM, "  claude-opus-5-6 ")).toBe("claude-opus-5-6");
  });

  test("a custom id is checked with the served MODEL_PATTERN: what the server refuses, the page refuses too", () => {
    for (const v of ["claude-opus-5-6", "claude-sonnet-5-5[1m]", "--model x", "a b", "-m", "", "opus;rm"]) {
      expect([v, customProblem(v, options) === ""]).toEqual([v, v.trim() !== "" && MODEL_PATTERN.test(v.trim())]);
    }
    expect(MODEL_PATTERN.test(CUSTOM)).toBe(false);
  });
});
