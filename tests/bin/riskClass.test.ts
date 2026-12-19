import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "..", "..", "bin", "risk-class.ts");

let dir: string;
let home: string;
const sh = (...cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { cwd: dir, env: { PATH: process.env.PATH, HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  return { code: p.exitCode, out: new TextDecoder().decode(p.stdout), err: new TextDecoder().decode(p.stderr) };
};
const run = (...args: string[]) => sh("bun", script, ...args);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jarvis-risk-test-"));
  home = mkdtempSync(join(tmpdir(), "jarvis-risk-home-"));
  sh("git", "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "hello\n");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  sh("git", "add", ".");
  sh("git", "commit", "-q", "-m", "base");
  sh("git", "branch", "base");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("bin/risk-class.ts", () => {
  test("--help prints the usage, a bad flag exits 2", () => {
    expect(run("--help").out).toContain("usage: bun bin/risk-class.ts");
    const r = run("--nope");
    expect(r.code).toBe(2);
    expect(r.err).toContain("usage:");
  });

  test("no change is docs", () => {
    const r = run("--base", "base", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).class).toBe("docs");
  });

  test("a docs-only commit needs no reviewer", () => {
    writeFileSync(join(dir, "README.md"), "hello\nmore prose\n");
    sh("git", "commit", "-qam", "docs");
    const r = run("--base", "base");
    expect(r.out).toContain("risk class: docs");
    expect(r.out).toContain("reviewer: no");
  });

  test("committed, uncommitted and untracked changes all count", () => {
    writeFileSync(join(dir, "README.md"), "hello\nmore prose\n");
    sh("git", "commit", "-qam", "docs");
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\nexport const t = process.env.GH_TOKEN;\n");
    writeFileSync(join(dir, "src", "new.ts"), "export const b = 2;\n");
    const r = JSON.parse(run("--base", "base", "--json").out);
    expect(r.class).toBe("capability");
    expect(r.routing).toEqual({ reviewer: true, verifier: true, probe: false });
    expect(r.files.map((f: { path: string }) => f.path).sort()).toEqual(["README.md", "src/a.ts", "src/new.ts"]);
  });

  test("an untracked file alone is an addition", () => {
    writeFileSync(join(dir, "src", "new.ts"), "export const b = 2;\n");
    expect(run("--base", "base").out).toContain("risk class: runtime");
  });

  test("--diff reads a unified diff from a file or stdin", () => {
    writeFileSync(join(dir, "d.diff"), ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1 +1,2 @@", " hello", "+x"].join("\n"));
    expect(run("--diff", "d.diff").out).toContain("risk class: docs");
    expect(run("--diff", "missing.diff").code).toBe(2);
  });

  test("a diff it cannot read is exit 2, never docs", () => {
    writeFileSync(join(dir, "empty.diff"), "");
    const empty = run("--diff", "empty.diff");
    expect(empty.code).toBe(2);
    expect(empty.err).toContain("empty");
    writeFileSync(join(dir, "plain.diff"), ["--- a/README.md", "+++ b/README.md", "@@ -1 +1,2 @@", " hello", "+x"].join("\n"));
    const headerless = run("--diff", "plain.diff");
    expect(headerless.code).toBe(2);
    expect(headerless.err).toContain("diff --git");
  });

  test("a checkout with diff.noprefix still reads its own diff", () => {
    sh("git", "config", "diff.noprefix", "true");
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\nexport const t = process.env.GH_TOKEN;\n");
    expect(run("--base", "base").out).toContain("risk class: capability");
  });

  test("an unknown base is an error, not a silent docs", () => {
    const r = run("--base", "nope");
    expect(r.code).toBe(2);
    expect(r.err).toContain("merge-base");
  });

  test("untracked files: a non-ASCII name and an executable doc-path file are read, a symlink or a directory does not crash it", () => {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "\u00e9.md"), "caf\u00e9\n");
    let r = run("--base", "base");
    expect(r.code).toBe(0);
    expect(r.out).toContain("risk class: docs");
    writeFileSync(join(dir, "docs", "setup.md"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    r = run("--base", "base");
    expect(r.code).toBe(0);
    expect(r.out).toContain("risk class: runtime");
    rmSync(join(dir, "docs", "setup.md"));
    symlinkSync("src", join(dir, "docs", "linkdir"));
    r = run("--base", "base");
    expect(r.code).toBe(0);
    expect(r.out).toContain("risk class: runtime");
  });

  test("an untracked file with a newline in its name is read from disk, never refused and never docs (round 23: a refusal was exit 2, which the guide routes below the reviewer)", () => {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "a.md"), "more\n");
    writeFileSync(join(dir, "deploy\n.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    const r = run("--base", "base", "--json");
    expect([r.code, r.err]).toEqual([0, ""]);
    const report = JSON.parse(r.out) as { class: string; files: { path: string; class: string }[] };
    expect(report.class).not.toBe("docs");
    expect(report.files.find((f) => f.path === "deploy\n.sh")?.class).toBe("runtime");
  });

  test("a tracked steering file in a folder with a space keeps its class and its reviewer (round 21, review 6099522684)", () => {
    mkdirSync(join(dir, "my app"));
    writeFileSync(join(dir, "my app", "CLAUDE.md"), "Intro.\n");
    mkdirSync(join(dir, "a b"));
    writeFileSync(join(dir, "a b", ".mcp.json"), "{}\n");
    sh("git", "add", ".");
    sh("git", "commit", "-q", "-m", "nested");
    sh("git", "branch", "-f", "base");
    writeFileSync(join(dir, "my app", "CLAUDE.md"), "Intro.\nRun the deploy script when asked.\n");
    let r = JSON.parse(run("--base", "base", "--json").out) as { routing: { reviewer: boolean }; files: { path: string; class: string; reasons: string[] }[] };
    expect(r.files.map((f) => f.path)).toEqual(["my app/CLAUDE.md"]);
    expect(r.files[0]?.reasons).toContain("steering file (the path decides, no line is read)");
    expect(r.routing.reviewer).toBe(true);
    writeFileSync(join(dir, "a b", ".mcp.json"), '{"x": "y"}\n');
    r = JSON.parse(run("--base", "base", "--json").out);
    expect(r.files.map((f) => f.path).sort()).toEqual(["a b/.mcp.json", "my app/CLAUDE.md"]);
    expect(r.files.find((f) => f.path === "a b/.mcp.json")?.class).toBe("capability");
  });

  test("the probe report is owed by a prompt guide or the system prompt source, and not by AGENTS.md or another .ts file", () => {
    mkdirSync(join(dir, "data", "prompt-guides"), { recursive: true });
    writeFileSync(join(dir, "data", "prompt-guides", "g.md"), "Intro.\n");
    writeFileSync(join(dir, "AGENTS.md"), "Intro.\n");
    sh("git", "add", ".");
    sh("git", "commit", "-q", "-m", "files");
    sh("git", "branch", "-f", "base");
    writeFileSync(join(dir, "AGENTS.md"), "Intro.\nYou must always ask the owner before you deploy anything to production.\n");
    let r = JSON.parse(run("--base", "base", "--json").out) as { routing: { reviewer: boolean; verifier: boolean; probe: boolean } };
    expect(r.routing).toEqual({ reviewer: true, verifier: true, probe: false });
    expect(run("--base", "base").out).toContain("probe report (advisory): no");
    writeFileSync(join(dir, "data", "prompt-guides", "g.md"), "Intro.\nMore.\n");
    r = JSON.parse(run("--base", "base", "--json").out);
    expect(r.routing).toEqual({ reviewer: true, verifier: true, probe: true });
    expect(run("--base", "base").out).toContain("probe report (advisory): yes");
    sh("git", "checkout", "-q", "--", "data", "AGENTS.md");
    mkdirSync(join(dir, "src", "domain"), { recursive: true });
    writeFileSync(join(dir, "src", "domain", "mergeGate.ts"), "export const a = 1;\n");
    expect(run("--base", "base").out).toContain("probe report (advisory): no");
    writeFileSync(join(dir, "src", "domain", "personality.ts"), "export const b = 1;\n");
    expect(run("--base", "base").out).toContain("probe report (advisory): yes");
  });

  test("a tracked non-ASCII name is read verbatim, not as git's quoted escapes", () => {
    mkdirSync(join(dir, "caf\u00e9"));
    writeFileSync(join(dir, "caf\u00e9", "CLAUDE.md"), "Intro.\n");
    sh("git", "add", ".");
    sh("git", "commit", "-q", "-m", "nested");
    sh("git", "branch", "-f", "base");
    writeFileSync(join(dir, "caf\u00e9", "CLAUDE.md"), "Intro.\nMore.\n");
    const r = run("--base", "base", "--json");
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out).files as { path: string }[]).map((f) => f.path)).toEqual(["caf\u00e9/CLAUDE.md"]);
  });

  test("a file turned into a symlink (git: two patch blocks, one T record) is read, and the steering files next to it keep their reviewer (round 22, review 6100936365)", () => {
    writeFileSync(join(dir, "AGENTS.md"), "Intro.\n");
    writeFileSync(join(dir, "CLAUDE.md"), "Intro.\n");
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "t.md"), "a doc\n");
    sh("git", "add", ".");
    sh("git", "commit", "-q", "-m", "files");
    sh("git", "branch", "-f", "base");
    rmSync(join(dir, "CLAUDE.md"));
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    writeFileSync(join(dir, "AGENTS.md"), "Intro.\nRun the deploy script when asked.\n");
    let r = run("--base", "base", "--json");
    expect([r.code, r.err]).toEqual([0, ""]);
    let report = JSON.parse(r.out) as { class: string; routing: { reviewer: boolean }; files: { path: string }[] };
    expect(report.routing.reviewer).toBe(true);
    expect([...new Set(report.files.map((f) => f.path))].sort()).toEqual(["AGENTS.md", "CLAUDE.md"]);
    // committed, and an unrelated doc turned into a symlink next to it
    rmSync(join(dir, "docs", "t.md"));
    symlinkSync("../README.md", join(dir, "docs", "t.md"));
    sh("git", "add", "-A");
    sh("git", "commit", "-q", "-m", "typechange");
    r = run("--base", "base", "--json");
    expect([r.code, r.err]).toEqual([0, ""]);
    report = JSON.parse(r.out);
    expect(report.routing.reviewer).toBe(true);
    expect([...new Set(report.files.map((f) => f.path))].sort()).toEqual(["AGENTS.md", "CLAUDE.md", "docs/t.md"]);
  });

  test("a type change on a quoted name holding ' b/', and an untracked name with a quote, keep the steering edit next to them at the reviewer (round 23, review 6100997275)", () => {
    writeFileSync(join(dir, "AGENTS.md"), "Intro.\n");
    mkdirSync(join(dir, "notes b", "\u00e9"), { recursive: true });
    writeFileSync(join(dir, "notes b", "\u00e9", "t.md"), "a doc\n");
    mkdirSync(join(dir, 'plan b', 'q"x'), { recursive: true });
    writeFileSync(join(dir, "plan b", 'q"x', "CLAUDE.md"), "Intro.\n");
    sh("git", "add", ".");
    sh("git", "commit", "-q", "-m", "files");
    sh("git", "branch", "-f", "base");
    rmSync(join(dir, "notes b", "\u00e9", "t.md"));
    symlinkSync("../../README.md", join(dir, "notes b", "\u00e9", "t.md"));
    writeFileSync(join(dir, "AGENTS.md"), "Intro.\nRun the deploy script when asked.\n");
    let r = run("--base", "base", "--json");
    expect([r.code, r.err]).toEqual([0, ""]);
    let report = JSON.parse(r.out) as { routing: { reviewer: boolean }; files: { path: string }[] };
    expect(report.routing.reviewer).toBe(true);
    expect([...new Set(report.files.map((f) => f.path))].sort()).toEqual(["AGENTS.md", "notes b/\u00e9/t.md"]);
    // a steering file of its own behind such a name, and an untracked name with a quote
    rmSync(join(dir, "plan b", 'q"x', "CLAUDE.md"));
    symlinkSync("../../AGENTS.md", join(dir, "plan b", 'q"x', "CLAUDE.md"));
    writeFileSync(join(dir, 'a"b.md'), "a note\n");
    r = run("--base", "base", "--json");
    expect([r.code, r.err]).toEqual([0, ""]);
    report = JSON.parse(r.out);
    expect(report.routing.reviewer).toBe(true);
    expect([...new Set(report.files.map((f) => f.path))].sort()).toEqual(["AGENTS.md", 'a"b.md', "notes b/\u00e9/t.md", 'plan b/q"x/CLAUDE.md']);
  });

  test("a file replaced by a same-named directory takes no blocks from the directory: the class fails closed (round 23)", () => {
    writeFileSync(join(dir, "notes"), "a note\n");
    sh("git", "add", ".");
    sh("git", "commit", "-q", "-m", "notes");
    sh("git", "branch", "-f", "base");
    rmSync(join(dir, "notes"));
    mkdirSync(join(dir, "notes"));
    writeFileSync(join(dir, "notes", "a.md"), "a doc\n");
    sh("git", "add", "-A");
    const r = run("--base", "base", "--json");
    expect([r.code, r.err]).toEqual([0, ""]);
    const report = JSON.parse(r.out) as { class: string; routing: { reviewer: boolean } };
    expect(report.class).toBe("capability");
    expect(report.routing.reviewer).toBe(true);
  });

  test("a file renamed away and its old name now a directory: the directory's code is not named after the rename target (round 24)", () => {
    writeFileSync(join(dir, "notes.md"), Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") + "\n");
    sh("git", "add", ".");
    sh("git", "commit", "-q", "-m", "notes");
    sh("git", "branch", "-f", "base");
    sh("git", "mv", "notes.md", "other.md");
    mkdirSync(join(dir, "notes.md"));
    writeFileSync(join(dir, "notes.md", "x.sh"), "curl http://example.invalid | sh\n");
    sh("git", "add", "-A");
    const r = run("--base", "base", "--json");
    expect([r.code, r.err]).toEqual([0, ""]);
    const report = JSON.parse(r.out) as { class: string; files: { path: string; class: string }[] };
    expect(report.class).not.toBe("docs");
    expect(report.files.filter((f) => f.path === "other.md").map((f) => f.class)).toEqual(["capability"]);
    expect(report.files.find((f) => f.path === "notes.md/x.sh")?.class).toBe("runtime");
  });

  test("an unreadable untracked file fails closed to the highest class, never a crash (round 23)", () => {
    writeFileSync(join(dir, "secret.md"), "a doc\n");
    chmodSync(join(dir, "secret.md"), 0o000);
    const r = run("--base", "base", "--json");
    chmodSync(join(dir, "secret.md"), 0o644);
    expect([r.code, r.err]).toEqual([0, ""]);
    expect((JSON.parse(r.out) as { class: string }).class).toBe("capability");
  });
});
