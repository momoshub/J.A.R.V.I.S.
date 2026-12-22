import { describe, expect, test } from "bun:test";
import { asEffort, asTaskId, EFFORT_LEVELS, MODEL_PATTERN, TASKS, withTuning } from "../../src/domain/taskTuning.ts";
import { tuningOf } from "../../src/application/taskTuning.ts";

describe("taskTuning", () => {
  test("efforts are exactly what the claude CLI accepts; anything else is unset", () => {
    expect(EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(asEffort(" High ")).toBe("high");
    expect(asEffort("ultra")).toBeUndefined();
    expect(asEffort(undefined)).toBeUndefined();
  });

  test("tasks include chat and quick-review; unknown ids are refused", () => {
    expect(TASKS.map((t) => t.id)).toEqual(expect.arrayContaining(["chat", "quick-review"]));
    expect(asTaskId("quick-review")).toBe("quick-review");
    expect(asTaskId("rm -rf")).toBeUndefined();
  });

  test("a model is one plain token", () => {
    for (const ok of ["opus", "claude-opus-5-5", "claude-sonnet-5-5[1m]"]) expect(MODEL_PATTERN.test(ok)).toBe(true);
    for (const bad of ["", "--x", "a b", "a;b", "-m"]) expect(MODEL_PATTERN.test(bad)).toBe(false);
  });

  test("withTuning lays only the set fields over the policy", () => {
    const base = { skipPermissions: true, model: "m" };
    expect(withTuning(base, {})).toEqual(base);
    expect(withTuning(base, { effort: "low" })).toEqual({ ...base, effort: "low" });
    expect(withTuning(base, { model: "o", effort: "max" })).toEqual({ skipPermissions: true, model: "o", effort: "max" });
  });

  test("tuningOf reads the settings, ignoring blanks and bad efforts", () => {
    const store: Record<string, string> = { "task_model:chat": "  ", "task_effort:chat": "nope", "task_model:close": "haiku" };
    const get = (k: string) => store[k];
    expect(tuningOf({ get }, "chat")).toEqual({});
    expect(tuningOf({ get }, "close")).toEqual({ model: "haiku" });
    expect(tuningOf(undefined, "chat")).toEqual({});
  });
});
