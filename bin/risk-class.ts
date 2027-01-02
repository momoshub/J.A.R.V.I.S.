#!/usr/bin/env bun
//
// What can this change do? Classify a diff by behaviour, not by folder.
//
//   risk-class.ts [--base <ref>] [--diff <file>|-] [--json]
//
// Default: the diff from the merge base with <base> to the working tree, plus
// untracked files, of the current directory (base defaults to origin/main), so it can run in a
// worktree before the commit or after the push. Names come from
// `git diff -z --name-status` and `ls-files -z`, never from a patch header: each
// record's lines come from its own `git diff -- :(literal)<names>`, and untracked
// files are read from disk (one it cannot read, or a directory where a tracked file was, is `capability`: fail closed). `--diff <file>` (or `-` for stdin) reads a unified
// diff instead, e.g. `gh pr diff <n>`.
//
// Prints the class (docs | runtime | capability) and what it owes:
// reviewer, verifier, probe report (advisory: only the system prompt source, a prompt guide or an adapter skill owes it). `--json` prints the whole report. Exit 0
// whatever the class (it routes, it does not gate), 2 on a usage problem, a
// failed git call or a `--diff` it cannot read - the self-fix guide treats that
// as `runtime`.
// The rules are `classifyDiff` in src/domain/riskClass.ts.
// @feature risk class of a change | says whether a diff is docs, runtime or capability, and which reviewer, verifier or probe it owes | more: docs/agents/self-fix-and-review-flow.md | find: risky, diff, classify, pr, review needed
import { lstatSync, readFileSync } from "node:fs";
import { type ChangedFile, classifyDiff, formatRiskReport, namedBlocks, parseNameStatusZ, parseUnifiedDiff, untrackedFile } from "../src/domain/riskClass.ts";

const USAGE = "usage: bun bin/risk-class.ts [--base <ref>] [--diff <file>|-] [--json]";
const fail = (msg: string): never => {
  console.error(msg);
  console.error(USAGE);
  process.exit(2);
};

let base = "origin/main";
let diffFile: string | undefined;
let json = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--json") json = true;
  else if (a === "--base") base = args[++i] ?? fail("--base needs a ref");
  else if (a === "--diff") diffFile = args[++i] ?? fail("--diff needs a file or -");
  else if (a === "--help" || a === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else fail(`unknown argument ${a}`);
}

const git = (...cmd: string[]): string => {
  const proc = Bun.spawnSync({ cmd: ["git", ...cmd], stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) return fail(`git ${cmd.join(" ")} failed: ${new TextDecoder().decode(proc.stderr).trim()}`);
  return new TextDecoder().decode(proc.stdout);
};

// untracked files are additions, built from the files themselves rather than a diff text (no name is written into a header, none is refused)
// -z: names come back unquoted whatever their bytes; a directory or a symlink is not text, so it is never docs
const untrackedFiles = (): readonly ChangedFile[] =>
  git("ls-files", "-z", "--others", "--exclude-standard")
    .split("\0")
    .filter((f) => f !== "")
    .map((f): ChangedFile => {
      try {
        const st = lstatSync(f);
        if (st.isSymbolicLink() || st.isDirectory()) return untrackedFile(f, { kind: "link" });
        const executable = (st.mode & 0o111) !== 0;
        const text = readFileSync(f, "utf8");
        return text.includes("\0") ? untrackedFile(f, { kind: "binary", executable }) : untrackedFile(f, { kind: "text", executable, text });
      } catch {
        // a file that cannot be read is a change nobody can judge: the highest class, never a crash
        return { path: f, patch: "", unverifiable: true };
      }
    });

// a tracked name (the path, or the old path of a rename) that is a directory now (a file replaced by one): `:(literal)<name>` would also match the blocks of what is inside it, so none are taken
const isDirectoryNow = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

const readFiles = (): readonly ChangedFile[] => {
  if (diffFile !== undefined) {
    let text: string;
    try {
      text = readFileSync(diffFile === "-" ? 0 : diffFile, "utf8");
    } catch {
      return fail(`cannot read ${diffFile}`);
    }
    // a diff that cannot be read must not look like "nothing changed": the guide treats exit 2 as `runtime`
    if (text.trim() === "") fail("the diff is empty: nothing to classify, or the command that made it failed");
    const files = parseUnifiedDiff(text);
    if (files.length === 0) fail("no `diff --git` file headers found: pass `git diff --src-prefix=a/ --dst-prefix=b/` or `gh pr diff` output");
    return files;
  }
  // committed work since the merge base and everything not committed yet, against the working tree
  const mergeBase = git("merge-base", base, "HEAD").trim();
  const opts = ["--no-color", "--no-ext-diff", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", mergeBase];
  // the names come from -z, verbatim; the lines, binary and mode facts from one diff per record, limited to that record's own names,
  // so every block of it belongs to that record and no name is read from a patch header (git quotes, escapes or tab-ends those)
  const names = parseNameStatusZ(git("diff", "-z", "--name-status", ...opts));
  if (names === undefined) return fail("cannot read `git diff -z --name-status`");
  const literal = (p: string): string => `:(literal)${p}`;
  const tracked = names.flatMap((n) => (isDirectoryNow(n.path) || (n.oldPath !== undefined && isDirectoryNow(n.oldPath)) ? [{ path: n.path, patch: "", unverifiable: true }] : namedBlocks(parseUnifiedDiff(git("diff", ...opts, "--", ...(n.oldPath !== undefined ? [literal(n.oldPath)] : []), literal(n.path))), n)));
  return [...tracked, ...untrackedFiles()];
};

const parsed = readFiles();
const report = classifyDiff(parsed);
console.log(json ? JSON.stringify(report, null, 2) : formatRiskReport(report));
