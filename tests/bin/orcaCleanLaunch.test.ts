import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TURN_TICKET_ENV } from "../../src/domain/turnEnv.ts";

const script = resolve(import.meta.dir, "..", "..", "bin", "orca-clean-launch.sh");

// A fake `open` that writes its arguments and the environment it was handed, one line each.
let dir: string;
let fakeOpen: string;
let out: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orca-launch-"));
  fakeOpen = join(dir, "open");
  out = join(dir, "out.txt");
  writeFileSync(fakeOpen, `#!/bin/sh\necho "ARGS=$*" > "${out}"\n/usr/bin/env >> "${out}"\n`);
  chmodSync(fakeOpen, 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const launch = (env: Record<string, string>) =>
  Bun.spawnSync(["bash", script], { env: { HOME: "/home/x", USER: "x", PATH: process.env.PATH ?? "/usr/bin:/bin", ORCA_LAUNCH_OPEN: fakeOpen, ...env } });

describe("orca-clean-launch.sh (bug #108)", () => {
  test("opens the app with none of a turn's tickets or the owner's identity, only a minimal env", () => {
    const tickets = Object.fromEntries(TURN_TICKET_ENV.map((name) => [name, `leak-${name}`]));
    const res = launch({ ...tickets, OWNER_SLACK_ID: "leak-owner", JARVIS_RUN_TICKET_FILE: "/tmp/t", SOME_SECRET: "leak" });
    expect(res.exitCode).toBe(0);
    const text = readFileSync(out, "utf8");
    expect(text).toContain("ARGS=-a /Applications/Orca.app");
    expect(text).not.toContain("leak");
    expect(text).not.toContain("JARVIS_");
    // PWD, SHLVL and _ are what the fake's own /bin/sh adds
    const shell = new Set(["PWD", "SHLVL", "_"]);
    const names = text.split("\n").slice(1).filter(Boolean).map((line) => line.split("=")[0] ?? "").filter((n) => !shell.has(n)).sort();
    expect(names).toEqual(["HOME", "LANG", "LOGNAME", "PATH", "USER"]);
    expect(text).toContain("HOME=/home/x");
    expect(text).toContain("PATH=/usr/bin:/bin:/usr/sbin:/sbin");
  });

  test("ORCA_APP names another bundle", () => {
    expect(launch({ ORCA_APP: "/Apps/Other Orca.app" }).exitCode).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("ARGS=-a /Apps/Other Orca.app");
  });
});
