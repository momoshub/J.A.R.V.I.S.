import { describe, expect, test } from "bun:test";
import {
  aliasEnv,
  isNewerModel,
  MAX_CANDIDATES,
  MAX_FAMILIES,
  modelForCli,
  movedMessage,
  namesModel,
  operatorDefaults,
  parseModelId,
  parseModelIds,
  parsePrices,
  resolveModel,
  withoutTag,
} from "../../src/domain/modelCatalog.ts";
import { readWorkerModels, renderWorkerModels, workerModelsFile } from "../../src/domain/workerModels.ts";

const BASE = `| Model | Base Input Tokens | 5m Cache Writes | 1h Cache Writes | Cache Hits and Refreshes | Output Tokens |
| --- | --- | --- | --- | --- | --- |
`;
const FAST = `### Fast mode pricing

| Model | Input | Output |
| --- | --- | --- |
`;
const row = (name: string, ...cells: string[]): string => `| ${[name, ...cells].join(" | ")} |\n`;
const OPUS = row("Claude Opus 9.1", "$4 / MTok", "$5 / MTok", "$8 / MTok", "$0.20 / MTok<sup>2</sup>", "$20 / MTok");

describe("model ids", () => {
  test("one strict shape: a version, an optional date, nothing around it", () => {
    expect(parseModelId("claude-opus-9-1")).toEqual({ id: "claude-opus-9-1", family: "opus", major: 9, minor: 1 });
    expect(parseModelId("claude-opus-5-20270101")).toEqual({ id: "claude-opus-5-20270101", family: "opus", major: 5, minor: 0, date: "20270101" });
    for (const bad of ["opus", "claude-opus", "claude-3-5-sonnet-20241022", "claude-opus-6-preview", "claude-opus-5-6[1m]", "claude-opus-5-6 ", "--model", "claude-OPUS-5", "claude-opus-5-6\nx"]) {
      expect([bad, parseModelId(bad)]).toEqual([bad, undefined]);
    }
  });

  test("newer is by version inside one family; a date changes nothing", () => {
    expect(isNewerModel("claude-opus-5-10", "claude-opus-5-9")).toBe(true);
    expect(isNewerModel("claude-opus-6", "claude-opus-5-9")).toBe(true);
    expect(isNewerModel("claude-opus-5-20270101", "claude-opus-5-6")).toBe(false);
    expect(isNewerModel("claude-haiku-4-5-20251001", "claude-haiku-4-5")).toBe(false);
    expect(isNewerModel("claude-opus-5-5", "claude-opus-5-6")).toBe(false);
    expect(isNewerModel("claude-sonnet-9", "claude-opus-5")).toBe(false);
  });

  test("the id a run names is the one asked for, a date aside", () => {
    expect(namesModel("claude-opus-9-1", "claude-opus-9-1")).toBe(true);
    expect(namesModel("claude-opus-9-1-20280101", "claude-opus-9-1")).toBe(true);
    expect(namesModel("claude-opus-9-10", "claude-opus-9-1")).toBe(false);
    expect(namesModel("claude-opus-5-5", "claude-opus-9-1")).toBe(false);
    expect(withoutTag("claude-opus-9-1[1m]")).toBe("claude-opus-9-1");
  });
});

describe("parseModelIds", () => {
  test("reads each family's newest ids, the dateless spelling first", () => {
    const ids = parseModelIds("| API ID | claude-opus-9-1 | `claude-opus-9` |\nclaude-haiku-4-5-20251001, claude-haiku-4-5. claude-opus-8-9");
    expect(ids.get("opus")).toEqual(["claude-opus-9-1", "claude-opus-9"]);
    expect(ids.get("haiku")).toEqual(["claude-haiku-4-5"]);
  });

  test("names of other platforms, paths, previews and lookalikes are not ids", () => {
    const text = [
      "anthropic.claude-opus-9-1",
      "global.anthropic.claude-opus-9-1-v1:0",
      "claude-opus-9-1-v1:0",
      "claude-opus-9@20270101",
      "claude-opus-9-preview",
      "/models/claude-opus-9",
      "xclaude-opus-9",
      "claude-opus-999",
      "claude-opus-9-1.evil.example",
      "claude-opus-9;rm",
    ];
    for (const t of text.slice(0, -1)) expect([t, [...parseModelIds(t)]]).toEqual([t, []]);
    // what is around an id is dropped, never kept
    expect([...parseModelIds(text.at(-1)!)]).toEqual([["opus", ["claude-opus-9"]]]);
  });

  test("a hostile page cannot order hundreds of probes", () => {
    const word = (i: number): string => `aaa${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`;
    const many = Array.from({ length: 200 }, (_, i) => `claude-${word(i)}-9`).join(" ");
    const versions = Array.from({ length: 99 }, (_, i) => `claude-opus-${i}`).join(" ");
    const ids = parseModelIds(`${many} ${versions}`);
    expect(ids.size).toBe(MAX_FAMILIES);
    expect(ids.get("opus")).toHaveLength(MAX_CANDIDATES);
  });
});

describe("parsePrices", () => {
  test("base and fast prices of a model nobody knew", () => {
    const t = parsePrices(`# Pricing\n\n${BASE}${OPUS}\n${FAST}${row("Claude Opus 9.1", "$8 / MTok", "$40 / MTok")}\n## Next`);
    expect(t).toEqual({ models: { "claude-opus-9-1": { input: 4, output: 20, cacheRead: 0.2 } }, fast: { "claude-opus-9-1": 2 } });
  });

  test("a row that is not plain numbers, or whose cache writes do not add up, gives no price", () => {
    const bad = [
      row("Claude Opus 9.1", "$4 / MTok", "$9 / MTok", "$8 / MTok", "$0.20 / MTok", "$20 / MTok"),
      row("Claude Opus 9.1", "$0 / MTok", "$0 / MTok", "$0 / MTok", "$0 / MTok", "$0 / MTok"),
      row("Claude Opus 9.1", "$4e9 / MTok", "$5 / MTok", "$8 / MTok", "$0.2 / MTok", "$20 / MTok"),
      row("Claude Opus 9.1", "-$4 / MTok", "$5 / MTok", "$8 / MTok", "$0.2 / MTok", "$20 / MTok"),
      row("Claude Opus 9.1 (prompts up to 200k)", "$4 / MTok", "$5 / MTok", "$8 / MTok", "$0.2 / MTok", "$20 / MTok"),
      row("<script>", "$4 / MTok", "$5 / MTok", "$8 / MTok", "$0.2 / MTok", "$20 / MTok"),
      OPUS + OPUS,
      "",
    ];
    for (const b of bad) expect([b, parsePrices(BASE + b).models]).toEqual([b, {}]);
  });

  test("a changed header, or two base tables, gives no price at all", () => {
    expect(parsePrices(BASE.replace("Output Tokens", "Output") + OPUS).models).toEqual({});
    expect(parsePrices(`${BASE}${OPUS}\n${BASE}${OPUS}`).models).toEqual({});
  });
});

describe("aliases", () => {
  const defaults = { opus: "claude-opus-9-1", lyric: "claude-lyric-1" };

  test("an alias resolves, a full id is a pin, an unknown word stays", () => {
    expect(resolveModel("opus", defaults)).toBe("claude-opus-9-1");
    expect(resolveModel("Opus[1m]", defaults)).toBe("claude-opus-9-1[1m]");
    expect(resolveModel("claude-opus-5-5", defaults)).toBe("claude-opus-5-5");
    expect(resolveModel("sonnet", defaults)).toBe("sonnet");
    expect(resolveModel("constructor", defaults)).toBe("constructor");
  });

  test("where the CLI reads the setting, an alias it knows stays and only a family it lacks is resolved", () => {
    expect(modelForCli("opus", defaults)).toBe("opus");
    expect(modelForCli("lyric", defaults)).toBe("claude-lyric-1");
    expect(modelForCli("claude-opus-5-5", defaults)).toBe("claude-opus-5-5");
  });

  test("the operator's own variable is theirs; one the bot injected is not", () => {
    const env = { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5", BOT_MODEL_DEFAULTS: "sonnet" };
    expect(operatorDefaults(env)).toEqual({ opus: "claude-opus-5-5" });
    const out = aliasEnv({ opus: "claude-opus-5-5", sonnet: "claude-sonnet-9" }, { opus: "claude-opus-5-5" });
    expect(out).toMatchObject({ ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-9", BOT_MODEL_DEFAULTS: "sonnet" });
    // present and undefined: it removes an inherited value at spawn
    expect("ANTHROPIC_DEFAULT_HAIKU_MODEL" in out && out.ANTHROPIC_DEFAULT_HAIKU_MODEL === undefined).toBe(true);
  });

  test("the DM says old -> new and how to undo it", () => {
    const text = movedMessage("opus", "claude-opus-5-6", "claude-opus-9-1", "//bot");
    expect(text).toContain("`opus` moved from `claude-opus-5-6` to `claude-opus-9-1`");
    expect(text).toContain("//bot model rollback opus");
  });
});

describe("the worker models file", () => {
  test("holds only model variables, and clears what has no value", () => {
    expect(workerModelsFile("/x/worker-home/")).toBe("/x/worker-home-models.json");
    const back = readWorkerModels(renderWorkerModels({ BOT_WORKER_MODEL: "claude-sonnet-9", BOT_MODEL_DEFAULTS: "opus,sonnet", PATH: "/evil", BOT_REVIEWER_MODEL: "a b; rm" }));
    expect(back).toMatchObject({ BOT_WORKER_MODEL: "claude-sonnet-9", BOT_MODEL_DEFAULTS: "opus,sonnet", BOT_REVIEWER_MODEL: "", ANTHROPIC_DEFAULT_OPUS_MODEL: "" });
    expect(back).not.toHaveProperty("PATH");
  });

  test("a missing or broken file changes nothing", () => {
    for (const t of [undefined, "", "{broken", "[]", "null"]) expect(readWorkerModels(t)).toEqual({});
  });
});
