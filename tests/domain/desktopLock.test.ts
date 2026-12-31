import { describe, expect, test } from "bun:test";
import {
  DESKTOP_LOCK_TTL_MS,
  busyMessage,
  decideDesktopLock,
  desktopHolder,
  isDesktopFree,
  isReadOnly,
  releasesKeysAfter,
  targetProblem,
} from "../../src/domain/desktopLock.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const held = { holder: "s1", since: 1_000, last: 2_000, action: "agent-desktop click @e3" };

describe("decideDesktopLock", () => {
  test("an empty screen is taken", () => {
    expect(decideDesktopLock(null, "s1", "click", 5_000)).toEqual({
      kind: "take",
      lock: { holder: "s1", since: 5_000, last: 5_000, action: "click" },
    });
  });

  test("a second session is refused while the first is driving", () => {
    // the incident: s2 opened its own Brave window while s1 was mid-job
    const d = decideDesktopLock(held, "s2", "agent-desktop launch Brave", 3_000);
    expect(d).toEqual({ kind: "busy", lock: held });
  });

  test("the holder keeps it, and its start time", () => {
    const d = decideDesktopLock(held, "s1", "type", 3_000);
    expect(d).toEqual({ kind: "take", lock: { holder: "s1", since: 1_000, last: 3_000, action: "type" } });
  });

  test("an idle lock lapses, so a dead turn cannot hold the screen forever", () => {
    const later = held.last + DESKTOP_LOCK_TTL_MS;
    expect(decideDesktopLock(held, "s2", "click", later - 1).kind).toBe("busy");
    expect(decideDesktopLock(held, "s2", "click", later)).toEqual({
      kind: "take",
      lock: { holder: "s2", since: later, last: later, action: "click" },
    });
  });
});

describe("isDesktopFree", () => {
  test("free for the holder and on an empty or stale lock, not for anyone else", () => {
    expect(isDesktopFree(null, "s2", 3_000)).toBe(true);
    expect(isDesktopFree(held, "s1", 3_000)).toBe(true);
    expect(isDesktopFree(held, "s2", 3_000)).toBe(false);
    expect(isDesktopFree(held, "s2", held.last + DESKTOP_LOCK_TTL_MS)).toBe(true);
  });
});

describe("isReadOnly", () => {
  test("looking at the screen needs no lock", () => {
    expect(isReadOnly("agent-desktop", ["snapshot", "--app", "Brave Browser", "-i"])).toBe(true);
    expect(isReadOnly("agent-desktop", ["screenshot", "--app", "Brave Browser"])).toBe(true);
    expect(isReadOnly("agent-desktop", ["--help"])).toBe(true);
    expect(isReadOnly("mac-ui", ["tree", "Brave Browser"])).toBe(true);
  });

  test("anything that clicks, types, opens or moves a window does", () => {
    for (const a of [["click", "@e3"], ["type", "@e1", "hi"], ["press", "cmd+n"], ["launch", "Brave Browser"], ["focus-window"]]) {
      expect(isReadOnly("agent-desktop", a)).toBe(false);
    }
    expect(isReadOnly("mac-ui", ["click", "Brave Browser", "Save"])).toBe(false);
    expect(isReadOnly("mac-ui", ["key", "Brave Browser", "return"])).toBe(false);
  });
});

describe("busyMessage", () => {
  test("names the holder, forbids another window, and says how to wait", () => {
    const m = busyMessage(held, 62_000, "/x/desktop.ts free");
    expect(m).toContain("session s1 is driving the screen");
    expect(m).toContain("agent-desktop click @e3");
    expect(m).toContain("do NOT open another window");
    expect(m).toContain("/x/desktop.ts free");
  });
});

describe("modifier keys never stay held", () => {
  test("every action ends by releasing the modifiers, whichever driver ran it", () => {
    expect(releasesKeysAfter("agent-desktop", ["press", "cmd+a"])).toBe(true);
    expect(releasesKeysAfter("agent-desktop", ["type", "@e3", "a+b"])).toBe(true);
    expect(releasesKeysAfter("mac-ui", ["key", "Brave Browser", "return", "--shift"])).toBe(true);
  });

  test("reading the screen, or the release itself, does not", () => {
    expect(releasesKeysAfter("agent-desktop", ["snapshot", "--app", "Brave Browser", "-i"])).toBe(false);
    expect(releasesKeysAfter("mac-ui", ["tree", "Brave Browser"])).toBe(false);
    expect(releasesKeysAfter("mac-ui", ["release-keys"])).toBe(false);
  });

  test("mac-ui.js sets flags on every key event from a private source and releases in a finally", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "bin", "mac-ui.js"), "utf8");
    // one place builds key events, and it always sets the flags, even none
    expect(src.match(/CGEventCreateKeyboardEvent\(/g)?.length).toBe(1);
    expect(src).toContain("CGEventCreateKeyboardEvent(src, code, isDown);\n  $.CGEventSetFlags(ev, flagsMask);");
    expect(src).toContain("kCGEventSourceStatePrivate");
    expect(src).toMatch(/finally \{\s*releaseModifiers\(\);/);
    expect(src).toContain("cmd === 'release-keys'");
  });
});

describe("targetProblem", () => {
  test("agent-desktop press with no app is refused, with the flag to pass", () => {
    // the incident: `press ...` with no target went to whatever app had focus
    expect(targetProblem("agent-desktop", ["press", "cmd+w"])).toContain("--app");
    expect(targetProblem("agent-desktop", ["press", "cmd+w", "--headed"])).toContain("--app");
    expect(targetProblem("agent-desktop", ["press", "cmd+w", "--app"])).not.toBeNull();
    expect(targetProblem("agent-desktop", ["press", "cmd+w", "--app", "--headed"])).not.toBeNull();
  });

  test("a press that names its app or window passes", () => {
    expect(targetProblem("agent-desktop", ["press", "return", "--app", "Brave Browser"])).toBeNull();
    expect(targetProblem("agent-desktop", ["--app=Brave Browser", "press", "return"])).toBeNull();
    expect(targetProblem("agent-desktop", ["press", "return", "--window-id", "w12"])).toBeNull();
  });

  test("agent-desktop type needs an @ref", () => {
    expect(targetProblem("agent-desktop", ["type", "hello"])).toContain("@<ref>");
    expect(targetProblem("agent-desktop", ["type", "@s1:e4", "hello"])).toBeNull();
  });

  test("mac-ui type and key need the app first; its other commands are not judged here", () => {
    expect(targetProblem("mac-ui", ["key"])).toContain("needs the app");
    expect(targetProblem("mac-ui", ["key", "--cmd", "return"])).not.toBeNull();
    expect(targetProblem("mac-ui", ["type"])).not.toBeNull();
    expect(targetProblem("mac-ui", ["key", "Brave Browser", "return"])).toBeNull();
    expect(targetProblem("mac-ui", ["type", "Brave Browser", "hi"])).toBeNull();
    expect(targetProblem("mac-ui", ["click", "Brave Browser", "Save"])).toBeNull();
    expect(targetProblem("mac-ui", ["release-keys"])).toBeNull();
  });

  test("coordinate mouse commands are refused, ref clicks and reads are not", () => {
    for (const c of ["mouse-click", "mouse-move", "mouse-down", "mouse-up", "mouse-wheel"]) {
      expect(targetProblem("agent-desktop", [c, "--x", "10", "--y", "20"])).toContain("@<ref>");
    }
    expect(targetProblem("agent-desktop", ["click", "@s1:e3"])).toBeNull();
    expect(targetProblem("agent-desktop", ["snapshot", "--app", "Brave Browser"])).toBeNull();
    expect(targetProblem("agent-desktop", ["launch", "Brave Browser"])).toBeNull();
  });

  test("a global option with a value in front of the subcommand does not hide it", () => {
    // review round 1: `--session s1 press cmd+w` read "s1" as the subcommand and passed
    expect(targetProblem("agent-desktop", ["--session", "s1", "press", "cmd+w"])).toContain("--app");
    expect(targetProblem("agent-desktop", ["--trace", "/tmp/t", "--agent-id", "a", "type", "hello"])).toContain("@<ref>");
    expect(targetProblem("agent-desktop", ["--session", "s1", "mouse-click", "--xy", "1,2"])).toContain("coordinate");
    expect(targetProblem("agent-desktop", ["--session", "s1", "press", "return", "--app", "Brave Browser"])).toBeNull();
    expect(isReadOnly("agent-desktop", ["--session", "s1", "snapshot", "--app", "Brave Browser"])).toBe(true);
    expect(isReadOnly("agent-desktop", ["--session", "s1", "press", "cmd+w"])).toBe(false);
  });

  test("batch and mcp run other commands behind the check, so they are refused", () => {
    expect(targetProblem("agent-desktop", ["batch", '[{"command":"press","args":{"combo":"cmd+w"}}]'])).toContain("batch");
    expect(targetProblem("agent-desktop", ["--session", "s", "mcp"])).toContain("mcp");
  });

  test("any screen point is refused, on drag and hover too, in both flag forms", () => {
    expect(targetProblem("agent-desktop", ["drag", "--from-xy", "1,2", "--to-xy", "3,4", "--headed"])).toContain("--from-xy");
    expect(targetProblem("agent-desktop", ["drag", "--from-xy=-1,2", "--to", "@s:e1"])).not.toBeNull();
    expect(targetProblem("agent-desktop", ["hover", "--xy", "5,6", "--headed"])).toContain("--xy");
    expect(targetProblem("agent-desktop", ["hover", "--xy=5,6"])).not.toBeNull();
    expect(targetProblem("agent-desktop", ["drag", "--from", "@s:e1", "--to", "@s:e2", "--headed"])).toBeNull();
    expect(targetProblem("agent-desktop", ["hover", "@s:e1", "--headed"])).toBeNull();
  });

  test("type needs the ref as its first argument, not anywhere", () => {
    expect(targetProblem("agent-desktop", ["type", "hello", "@bob"])).not.toBeNull();
    expect(targetProblem("agent-desktop", ["--session", "s", "type", "@s1:e4", "hello"])).toBeNull();
  });

  test("a clustered short flag that takes a value does not hide the command (review round 2)", () => {
    expect(targetProblem("agent-desktop", ["-vw", "zz", "press", "cmd+w"])).toContain("--app");
    expect(targetProblem("agent-desktop", ["-w", "x", "press", "cmd+w"])).toContain("--app");
    expect(targetProblem("agent-desktop", ["-vw", "x", "mouse-click", "--xy", "1,2"])).not.toBeNull();
    expect(targetProblem("agent-desktop", ["-vw", "x", "press", "return", "--app", "Brave Browser"])).toBeNull();
  });

  test("an unknown subcommand, or a command name ahead of it, is refused rather than guessed", () => {
    expect(targetProblem("agent-desktop", ["-x", "zz", "press", "cmd+w"])).not.toBeNull();
    expect(targetProblem("agent-desktop", ["--future-flag", "press", "press", "cmd+w"])).not.toBeNull();
    expect(targetProblem("agent-desktop", ["frobnicate"])).toContain("cannot tell");
    expect(targetProblem("agent-desktop", ["skills", "get", "desktop"])).toBeNull();
    expect(targetProblem("agent-desktop", ["--version"])).toBeNull();
    expect(targetProblem("agent-desktop", [])).toBeNull();
  });
});

describe("desktopHolder (bug #115)", () => {
  test("the bot session holds under its own id", () => {
    expect(desktopHolder({ BOT_SESSION_ID: "s1", ORCA_AGENT_SESSION_ID: "a1", ORCA_TERMINAL_HANDLE: "t1" })).toBe("s1");
  });

  test("a worker, whose home blanks BOT_SESSION_ID, holds under its own Orca session, never anonymous", () => {
    expect(desktopHolder({ BOT_SESSION_ID: "", ORCA_AGENT_SESSION_ID: "a1", ORCA_TERMINAL_HANDLE: "t1" })).toBe("orca:a1");
    expect(desktopHolder({ BOT_SESSION_ID: "", ORCA_TERMINAL_HANDLE: "t1" })).toBe("orca-terminal:t1");
    expect(desktopHolder({ ORCA_AGENT_SESSION_ID: "a1" })).not.toBe(desktopHolder({ ORCA_AGENT_SESSION_ID: "a2" }));
  });

  test("with none of them it is anonymous, as before", () => {
    expect(desktopHolder({})).toBe("anonymous");
  });
});
