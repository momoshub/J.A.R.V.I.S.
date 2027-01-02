import { describe, expect, test } from "bun:test";
import { EMPTY_TURN_IMAGE, buildCommandOf, fallbackImage, imageBlockedMessage, imageFailedMessage, parseCliVersion, parseTurnImageState, prunableImages, turnImageTag, type TurnImageState } from "../../src/domain/turnImage.ts";

const state: TurnImageState = { active: "jarvis-turn:1-2.1.352", previous: "jarvis-turn:1-2.1.340", built: ["jarvis-turn:1-2.1.330", "jarvis-turn:1-2.1.340", "jarvis-turn:1-2.1.352"], testing: "", blockedTold: true, checkedAt: 5, catalogDue: true };

describe("the sandbox image rules", () => {
  test("only the CLI's own version line is a version", () => {
    expect(parseCliVersion("2.1.352 (Claude Code)\n")).toBe("2.1.352");
    expect(parseCliVersion("2.1.352")).toBe("2.1.352");
    for (const bad of ["", "2.1", "v2.1.352", "2.1.352-beta", "2.1.352; id", "2.1.352 (Other)", "2.1.352\n2.1.353", "$(id)", "1234567.1.1", "2.1.352 (Claude Code) x"]) expect(parseCliVersion(bad)).toBeUndefined();
  });

  test("each CLI version has its own tag, and each tag its build command", () => {
    expect(turnImageTag("2.1.352")).toBe("jarvis-turn:1-2.1.352");
    expect(buildCommandOf("jarvis-turn:1")).toBe("bin/container-build.sh");
    expect(buildCommandOf("jarvis-turn:1-2.1.352")).toBe("bin/container-build.sh --cli-version 2.1.352 --tag jarvis-turn:1-2.1.352");
    expect(buildCommandOf("jarvis-turn:mine")).toContain("--cli-version <claude version> --tag jarvis-turn:mine");
  });

  test("the stored state survives a round trip; anything else is the empty state", () => {
    const failed = { tag: "jarvis-turn:1-2.1.353", tries: 1, why: "x", told: true, kept: false };
    expect(parseTurnImageState(JSON.stringify({ ...state, failed }))).toEqual({ ...state, failed });
    for (const testingBy of ["bot", "built", "person"] as const) expect(parseTurnImageState(JSON.stringify({ ...state, testingBy }))).toEqual({ ...state, testingBy });
    for (const bad of [undefined, "", "{", "null", "[]", "7", JSON.stringify({ ...state, active: "evil; id" }), JSON.stringify({ ...state, active: "--privileged" }), JSON.stringify({ ...state, built: ["node:22"] }), JSON.stringify({ ...state, checkedAt: "1" }), JSON.stringify({ ...state, failed: { tag: "x" } }), JSON.stringify({ ...state, testing: undefined }), JSON.stringify({ ...state, testingBy: "x" })]) {
      expect(parseTurnImageState(bad)).toEqual(EMPTY_TURN_IMAGE);
    }
  });

  test("prune: never the active, the previous, one the bot did not build, or one a container is on (long names too)", () => {
    expect(prunableImages(state, ["docker.io/library/jarvis-turn:1"])).toEqual(["jarvis-turn:1-2.1.330"]);
    expect(prunableImages(state, ["docker.io/library/jarvis-turn:1-2.1.330"])).toEqual([]);
    expect(prunableImages(state, undefined)).toEqual([]);
    expect(prunableImages({ ...state, built: ["jarvis-turn:1"] }, [])).toEqual([]); // every build starts from it
  });

  test("with the active image gone: the previous one, unless it is gone, in test or the one that failed; else the default", () => {
    const { previous } = state;
    expect(fallbackImage(state, [previous, "jarvis-turn:1"])).toBe(previous);
    expect(fallbackImage(state, ["jarvis-turn:1"])).toBe("jarvis-turn:1");
    expect(fallbackImage(state, [])).toBe("jarvis-turn:1");
    expect(fallbackImage({ ...state, testing: previous }, [previous])).toBe("jarvis-turn:1");
    expect(fallbackImage({ ...state, failed: { tag: previous, tries: 1, why: "x", told: true, kept: true } }, [previous])).toBe("jarvis-turn:1");
  });

  test("a build that could not be tried blames a VPN only when it was the VM that had no way out", () => {
    expect(imageBlockedMessage("jarvis-turn:1-2.1.353", "jarvis-turn:1", "vm")).toContain("A likely cause is a VPN");
    const host = imageBlockedMessage("jarvis-turn:1-2.1.353", "jarvis-turn:1", "host");
    expect(host).toContain("this host does not reach");
    expect(host).not.toContain("VPN");
  });

  test("the owner's message names the version, the image still in use and how to retry, on fixed lines whatever the output held", () => {
    const text = imageFailedMessage({ tag: "jarvis-turn:1-2.1.353", tries: 1, why: "exit 1: `npm`\nboom", told: false, kept: false }, "jarvis-turn:1");
    expect(text.split("\n")).toHaveLength(3);
    expect(text).toContain("exit 1: npm boom");
    expect(text).toContain("Turns run on `jarvis-turn:1`");
    expect(text).toContain("To retry sooner or after that, run `bin/container-build.sh --cli-version 2.1.353 --tag jarvis-turn:1-2.1.353`");
    expect(imageFailedMessage({ tag: "jarvis-turn:1-2.1.353", tries: 1, why: "x", told: false, kept: true }, "jarvis-turn:1")).toContain("To retry after that, remove the image");
  });
});
