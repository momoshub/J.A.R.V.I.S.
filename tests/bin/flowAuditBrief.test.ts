import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "..", "..", "bin", "flow-audit-brief.ts");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const run = (...a: string[]) => {
  const r = Bun.spawnSync(["bun", script, ...a], { env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("bin/flow-audit-brief.ts check", () => {
  test("a missing --comment file is one plain line and exit 1, never a stack trace", () => {
    const r = run("check", "--comment", "/nonexistent/audit.md", "--sha", SHA);
    expect(r.code).toBe(1);
    expect(r.err).toBe("cannot read /nonexistent/audit.md\n");
    expect(r.err).not.toContain("at ");
    expect(r.out).toBe("");
  });

  test("a well-formed clean audit on the head exits 0; a FALSE in any cell exits 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-audit-"));
    const good = join(dir, "good.md");
    writeFileSync(good, `[flow-audit]\nHEAD: ${SHA}\n| # | Claim | Status |\n|---|---|---|\n| 1 | fixed | SUPPORTED |\nVERDICT: clean\n`);
    expect(run("check", "--comment", good, "--sha", SHA).code).toBe(0);
    const bad = join(dir, "bad.md");
    writeFileSync(bad, `[flow-audit]\nHEAD: ${SHA}\n| # | Claim | Status |\n|---|---|---|\n| 1 | **FALSE** | SUPPORTED |\nVERDICT: clean\n`);
    const r = run("check", "--comment", bad, "--sha", SHA);
    expect(r.code).toBe(1);
    expect(r.out).toContain("UNSUPPORTED or FALSE row");
  });

  test("a CORRECTED row naming its correction exits 0 under clean; a bare CORRECTED exits 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-audit-"));
    const row = (status: string) => `[flow-audit]\nHEAD: ${SHA}\n| # | Claim | Status |\n|---|---|---|\n| 1 | retracted docs claim | ${status} |\nVERDICT: clean\n`;
    const ok = join(dir, "corrected.md");
    writeFileSync(ok, row("CORRECTED by fix round 2"));
    expect(run("check", "--comment", ok, "--sha", SHA).code).toBe(0);
    const bare = join(dir, "bare.md");
    writeFileSync(bare, row("CORRECTED"));
    const r = run("check", "--comment", bare, "--sha", SHA);
    expect(r.code).toBe(1);
    expect(r.out).toContain("no recognisable status");
  });
});
