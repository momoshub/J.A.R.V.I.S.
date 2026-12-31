import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "bin", "desktop.ts");

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desktop-lock-"));
  // a fake agent-desktop that just echoes what it was asked to do
  const fake = join(dir, "agent-desktop");
  writeFileSync(fake, "#!/bin/sh\necho \"ran $*\"\n");
  chmodSync(fake, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = async (session: string, args: string[], path = `${dir}:${process.env.PATH ?? ""}`, extra: Record<string, string> = {}) => {
  const proc = Bun.spawn({
    cmd: [process.execPath, SCRIPT, ...args],
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ORCA_AGENT_SESSION_ID: "", ORCA_TERMINAL_HANDLE: "", PATH: path, BOT_SESSION_ID: session, JARVIS_DESKTOP_LOCK: join(dir, "lock"), ...extra },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
};

describe("bin/desktop.ts", () => {
  test("a press with no target app is refused (exit 2) and never reaches the driver or the lock", async () => {
    const a = await run("s1", ["agent-desktop", "press", "cmd+w"]);
    expect(a.code).toBe(2);
    expect(a.stderr).toContain("--app");
    expect(a.stdout).not.toContain("ran");
    // the refused call took no lock, so another session is not blocked by it
    expect((await run("s2", ["agent-desktop", "click", "@e3"])).code).toBe(0);
  });

  test("a type with no @ref and a coordinate click are refused too", async () => {
    expect((await run("s1", ["agent-desktop", "type", "hello"])).code).toBe(2);
    expect((await run("s1", ["agent-desktop", "mouse-click", "--x", "1", "--y", "2"])).code).toBe(2);
    expect((await run("s1", ["mac-ui", "key"])).code).toBe(2);
  });

  test("the key release after an action never fails it, even with no osascript on the host", async () => {
    // only the fake driver and bun on PATH: no osascript to release keys with
    const a = await run("s1", ["agent-desktop", "press", "cmd+a", "--app", "Brave Browser"], `${dir}:${dirname(process.execPath)}`);
    expect(a.code).toBe(0);
    expect(a.stdout).toContain("ran press cmd+a");
  });

  test("a second session cannot click while the first holds the screen", async () => {
    const a = await run("s1", ["agent-desktop", "click", "@e3"]);
    expect(a.code).toBe(0);
    expect(a.stdout).toContain("ran click @e3");

    const b = await run("s2", ["agent-desktop", "launch", "Brave Browser"]);
    expect(b.code).toBe(75);
    expect(b.stdout).not.toContain("ran");
    expect(b.stderr).toContain("desktop busy: session s1");
  });

  test("the waiting session may still look, and `free` tells it when to go", async () => {
    await run("s1", ["agent-desktop", "click", "@e3"]);
    expect((await run("s2", ["agent-desktop", "snapshot", "--app", "Brave Browser"])).stdout).toContain("ran snapshot");
    expect((await run("s2", ["free"])).code).toBe(1);
    expect((await run("s1", ["free"])).code).toBe(0);
  });

  test("release hands it over, and only the holder can release", async () => {
    await run("s1", ["agent-desktop", "click", "@e3"]);
    expect((await run("s2", ["release"])).stdout).toContain("\"released\":false");
    expect((await run("s2", ["free"])).code).toBe(1);
    expect((await run("s1", ["release"])).stdout).toContain("\"released\":true");
    const b = await run("s2", ["agent-desktop", "click", "@e9"]);
    expect(b.code).toBe(0);
    expect(b.stdout).toContain("ran click @e9");
  });

  test("it runs only the two drivers, never an arbitrary program", async () => {
    const r = await run("s1", ["sh", "-c", "echo pwned"]);
    expect(r.code).toBe(2);
    expect(r.stdout).not.toContain("pwned");
  });

  test("two Orca workers with the turn's session id blanked hold the screen apart, and neither walks through a turn's lock (bug #115)", async () => {
    const worker = (id: string) => ({ ORCA_AGENT_SESSION_ID: id });
    const path = `${dir}:${process.env.PATH ?? ""}`;
    expect((await run("", ["agent-desktop", "click", "@e1"], path, worker("w1"))).code).toBe(0);
    const second = await run("", ["agent-desktop", "click", "@e2"], path, worker("w2"));
    expect(second.code).toBe(75);
    expect(second.stderr).toContain("orca:w1");
    expect((await run("", ["release"], path, worker("w1"))).code).toBe(0);
    expect((await run("turn-1", ["agent-desktop", "click", "@e3"])).code).toBe(0);
    expect((await run("", ["agent-desktop", "click", "@e4"], path, worker("w1"))).code).toBe(75);
  });
});
