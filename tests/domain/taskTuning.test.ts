import { describe, expect, test } from "bun:test";
import { asEffort, asTaskId, EFFORT_LEVELS, MODEL_ALIASES, MODEL_PATTERN, modelOptions, TASKS, withTuning } from "../../src/domain/taskTuning.ts";
import { defaultModelOf, tuningOf } from "../../src/application/taskTuning.ts";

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

  test("every model the select offers is one MODEL_PATTERN accepts, and the served pattern is that pattern", () => {
    for (const m of [...MODEL_ALIASES, ...modelOptions().ids]) expect([m, MODEL_PATTERN.test(m)]).toEqual([m, true]);
    expect(MODEL_ALIASES).toContain("fable");
    // With a catalog, the ids are its own and each alias says what it means now; a family nobody knew gets its alias too.
    const known = modelOptions({ defaults: { opus: "claude-opus-9-1", lyric: "claude-lyric-1" }, ids: ["claude-opus-9-1", "claude-opus-9", "claude-lyric-1"] });
    expect(known.ids).toEqual(["claude-opus-9-1", "claude-opus-9", "claude-lyric-1"]);
    expect(known.aliases).toEqual([...MODEL_ALIASES, "lyric"]);
    expect(known.resolved.opus).toBe("claude-opus-9-1");
    expect(new RegExp(modelOptions().pattern).source).toBe(MODEL_PATTERN.source);
  });

  test("defaultModelOf reads the dashboard default, a blank or a flag-looking value counting as unset", () => {
    expect(defaultModelOf({ get: (k) => (k === "default_model" ? " sonnet " : undefined) })).toBe("sonnet");
    expect(defaultModelOf({ get: () => "   " })).toBeUndefined();
    expect(defaultModelOf({ get: () => "--dangerously-skip-permissions" })).toBeUndefined();
    expect(defaultModelOf(undefined)).toBeUndefined();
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
