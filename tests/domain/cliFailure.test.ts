import { describe, expect, test } from "bun:test";
import { cliExitError, cliRefusalText } from "../../src/domain/cliFailure.ts";

/** The line the CLI writes (2.1.352), on good runs too. */
const WARNING = '[claude-code:unrecognized_model] {"model":"claude-opus-9-9","query_source":"sdk"}';
const REFUSED = "There's an issue with the selected model (claude-opus-9-9). It may not exist or you may not have access to it.";
const json = (over: Record<string, unknown>): string => JSON.stringify({ type: "result", subtype: "success", is_error: true, ...over });
const message = (stderr: string, stdout = "", exitCode = 1): string => cliExitError({ exitCode, stderr, stdout }).message;

describe("cliExitError", () => {
  test("the json error is the message when stderr holds only the model warning", () => {
    expect(message(`${WARNING}\n`, json({ result: REFUSED }))).toBe(`claude CLI exited with code 1: ${REFUSED}`);
  });

  test("a result with no text is read from its errors list", () => {
    const stdout = json({ subtype: "error_max_turns", errors: ["Reached maximum number of turns (1)", 7, " "] });
    expect(message(WARNING, stdout)).toBe("claude CLI exited with code 1: Reached maximum number of turns (1)");
  });

  test("the streamed result event is read the same way", () => {
    const err = cliExitError({ exitCode: 1, stderr: WARNING, result: { is_error: true, errors: ["overloaded"] } });
    expect(err.message).toBe("claude CLI exited with code 1: overloaded");
  });

  test("the warning alone still says something useful", () => {
    expect(message(`${WARNING}\n`)).toBe("claude CLI exited with code 1: no output besides the unrecognized_model warning");
  });

  test("only the warning line is dropped, every other stderr line stays", () => {
    expect(message(`first\n${WARNING}\nError: boom`)).toBe("claude CLI exited with code 1: first\nError: boom");
    for (const line of [`note: ${WARNING}`, "[claude-code:unrecognized_model] retired", '[claude-code:other] {"a":1}']) {
      expect(message(line)).toBe(`claude CLI exited with code 1: ${line}`);
    }
  });

  test("stderr follows the json error, and is skipped only when the json text holds all of it", () => {
    expect(message("Error: Session ID x is already in use.", json({ result: "overloaded" }))).toBe(
      "claude CLI exited with code 1: overloaded; stderr: Error: Session ID x is already in use.",
    );
    expect(message("gone", json({ errors: ["it is gone"] }))).toBe("claude CLI exited with code 1: it is gone");
    expect(message("it is gone\nat x", json({ errors: ["it is gone"] }))).toContain("at x");
  });

  test("plain stderr, non-json stdout and silence read as before", () => {
    expect(message("nope\n", "ignored")).toBe("claude CLI exited with code 1: nope");
    expect(message("", "plain words\n")).toBe("claude CLI exited with code 1: plain words");
    expect(message(WARNING, "plain words\n")).toBe("claude CLI exited with code 1: plain words");
    expect(message("", "", 143)).toBe("claude CLI exited with code 143: no output");
  });

  test("an answer is never quoted: not from a good result, not from json cut off by a kill", () => {
    expect(message("", json({ is_error: false, result: "the answer" }))).toBe("claude CLI exited with code 1: no error text (result success)");
    expect(message("", json({ is_error: false, result: "the answer" }).slice(0, -4), 143)).toBe(
      "claude CLI exited with code 143: no error text (incomplete json output)",
    );
  });

  test("every part is bounded, and a long stderr keeps both ends", () => {
    const long = `START${"x".repeat(50_000)}END`;
    expect(message(long, json({ result: long })).length).toBeLessThan(2_700);
    expect(message("", long).length).toBeLessThan(600);
    expect(message(long)).toContain("START");
    expect(message(long)).toEndWith("END");
  });
});

describe("cliRefusalText", () => {
  test("a failed exit answers with its raw stderr, any other error with its message", () => {
    const stderr = `${"x".repeat(5_000)} already in use ${"x".repeat(5_000)}`;
    expect(cliRefusalText(cliExitError({ exitCode: 1, stderr, stdout: json({ result: "other" }) }))).toBe(stderr);
    expect(cliRefusalText(new Error("plain"))).toBe("plain");
    expect(cliRefusalText(undefined)).toBe("");
  });

  test("the raw stderr does not travel with a serialized error", () => {
    const err = cliExitError({ exitCode: 1, stderr: `${"x".repeat(1_500)}MIDDLE${"x".repeat(1_500)}` });
    expect(JSON.stringify(err)).not.toContain("MIDDLE");
    expect(Bun.inspect(err)).not.toContain("MIDDLE");
  });
});
