import { describe, expect, test } from "bun:test";
import { promptFingerprint } from "../../src/domain/promptFingerprint.ts";
import { buildSystemPrompt, SANDBOX_SHELL_NOTE } from "../../src/domain/personality.ts";

const fp = (base?: string) => promptFingerprint(buildSystemPrompt as never, base);

describe("promptFingerprint", () => {
  test("the same rules give the same fingerprint", () => {
    expect(fp("a persona")).toBe(fp("a persona"));
  });

  test("changing the persona changes it", () => {
    // this is what the whole mechanism is for: an edited persona must not keep
    // running in threads that were already open
    expect(fp("reply in the person's language")).not.toBe(fp("reply in the room's language"));
  });

  test("it tracks the real rules, so a code change to them moves it", () => {
    // built from the actual prompt, so if OPERATING_RULES changes tomorrow this
    // value changes with it and live sessions are reopened
    const built = buildSystemPrompt({ botName: "fingerprint", learnings: [], base: "x" });
    expect(built).toContain("Operating rules");
    expect(fp("x")).toMatch(/^[0-9a-f]{16}$/);
  });

  test("it hashes only the rules: no learnings, nothing per-turn", () => {
    // teaching a fact is additive and happens often; it must not throw away the
    // context of every open thread. Nor must who happens to be in the channel
    let seen: Record<string, unknown> = {};
    promptFingerprint(((o: Record<string, unknown>) => {
      seen = o;
      return "x";
    }) as never, "persona");

    expect(seen.learnings).toEqual([]);
    expect(seen.base).toBe("persona");
    expect(seen).not.toHaveProperty("participants");
    expect(seen).not.toHaveProperty("reactable");
    // a fixed stand-in, never a real ticket: it only switches the commands
    // block on so its rules are hashed
    expect(seen.runTicket).toBe("fp");
    expect(seen).not.toHaveProperty("channelId");
  });
});

test("the feature lookup rule is hashed, so changing it reopens live threads", () => {
  let seen = "";
  promptFingerprint(((o: Record<string, unknown>) => (seen = buildSystemPrompt(o as never))) as never, "persona");
  expect(seen).toContain("/fp/features.md");
});

describe("the fingerprint sees every guide body", () => {
  test("the sentinel build renders each block that can become a guide", () => {
    let seen = "";
    promptFingerprint(((opts: Record<string, unknown>) => {
      seen = buildSystemPrompt(opts as never);
      return seen;
    }) as never, "persona");
    for (const heading of [
      "Looking things up when something is wrong",
      "Someone reporting something broken:",
      "When you cannot see something:",
      "Driving a desktop app",
      "agent-desktop",
      "A message with several questions in it:",
      "Interactive Block Kit",
      "Waiting for something to finish:",
      "Running my own commands",
    ]) {
      expect(seen).toContain(heading);
    }
  });
});

describe("the fingerprint and the owner's extra Slack methods", () => {
  test("it never hashes them: adding a method must not reset every open thread's session", () => {
    const seen: Record<string, unknown>[] = [];
    promptFingerprint(((o: Record<string, unknown>) => (seen.push(o), "x")) as never, "persona");
    expect(seen.length).toBeGreaterThan(0);
    for (const o of seen) expect(o).not.toHaveProperty("slackExtraMethods");
  });
});

describe("the fingerprint sees the sandbox shell note", () => {
  test("a sentinel build renders SANDBOX_SHELL_NOTE, so editing it reopens live threads", () => {
    const builds: string[] = [];
    promptFingerprint(((opts: Record<string, unknown>) => {
      const out = buildSystemPrompt(opts as never);
      builds.push(out);
      return out;
    }) as never, "persona");
    expect(builds.some((b) => b.includes(SANDBOX_SHELL_NOTE))).toBe(true);
  });
});
