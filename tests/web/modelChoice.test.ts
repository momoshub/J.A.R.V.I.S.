import { describe, expect, test } from "bun:test";
import { aliasLabel, choiceOf, CUSTOM, customProblem, submittedModel } from "../../web/src/modelChoice.ts";
import { MODEL_PATTERN, modelOptions } from "../../src/domain/taskTuning.ts";

// The very options the API serves, so the web's rules are checked against the server's pattern, not a copy of it.
const options = modelOptions();

describe("model select", () => {
  test("a stored value opens as default, as its listed entry, or as custom when it is in neither list", () => {
    expect(choiceOf("", options)).toBe("");
    expect(choiceOf("fable", options)).toBe("fable");
    expect(choiceOf("claude-haiku-5-5", options)).toBe("claude-haiku-5-5");
    expect(choiceOf("claude-opus-4-8", options)).toBe(CUSTOM);
  });

  test("an alias is shown with the id it means now, and alone when the catalog has none", () => {
    expect(aliasLabel("opus", modelOptions({ defaults: { opus: "claude-opus-9-1" }, ids: [] }))).toBe("opus (now claude-opus-9-1)");
    expect(aliasLabel("opus", options)).toBe("opus");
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
