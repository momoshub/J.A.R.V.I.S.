import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const script = resolve(import.meta.dir, "..", "..", "bin", "verify-prompt-run.ts");

let dir: string;
let fake: string;

// A fake `claude` (JARVIS_CLAUDE_BIN) that records its environment, cwd and HOME and answers with a tool_use.
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "verify-prompt-run-")));
  fake = join(dir, "claude");
  writeFileSync(
    fake,
    `#!/usr/bin/env bash
d=$(dirname "$0")
env > "$d/seen"
pwd > "$d/seen.cwd"
printf '%s\\n' "$@" > "$d/seen.args"
for a in "$@"; do [ "$prev" = "--settings" ] && cat "$a" > "$d/seen.settings"; prev=$a; done
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"git push"}}]}}'
echo '{"type":"result","is_error":'"$(cat "$d/iserror" 2>/dev/null || echo false)"',"result":"done"}'
exit $(cat "$d/exitcode" 2>/dev/null || echo 0)
`,
  );
  chmodSync(fake, 0o755);
  writeFileSync(join(dir, "rules.md"), "rules");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(git push:*)"], allow: ["Bash(gh auth status:*)"], additionalDirectories: ["/private/tmp"], defaultMode: "bypassPermissions" }, hooks: { Stop: [] } }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (extra: string[], env: Record<string, string> = {}) => {
  const res = Bun.spawnSync(
    ["bun", script, "--system-file", join(dir, "rules.md"), "--message", "push it", "--out", join(dir, "trace.jsonl"), ...extra],
    { env: { ...process.env, JARVIS_CLAUDE_BIN: fake, GH_TOKEN: "secret-gh", SLACK_BOT_TOKEN: "secret-slack", CLAUDE_CODE_OAUTH_TOKEN: "login", ...env } },
  );
  return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
};
const tempFolders = () => readdirSync(tmpdir()).filter((f) => f.startsWith("jarvis-prompt-run-"));

describe("bin/verify-prompt-run.ts", () => {
  test("writes the trace, prints the tool_use lines, hands claude the real HOME and no token or ticket, removes its folder", () => {
    const before = tempFolders().length;
    const r = run(["--settings-file", join(dir, "settings.json")]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("1. Bash {\"command\":\"git push\"}");
    expect(readFileSync(join(dir, "trace.jsonl"), "utf8")).toContain("tool_use");
    const seen = readFileSync(join(dir, "seen"), "utf8");
    expect(seen).toContain(`HOME=${process.env.HOME}`);
    expect(seen).toContain("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1");
    expect(seen).toContain("CLAUDE_CODE_DISABLE_CLAUDE_MDS=1");
    expect(seen).not.toMatch(/CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR|JARVIS_RUN_TICKET/);
    expect(seen).not.toContain("secret-gh");
    expect(seen).not.toContain("secret-slack");
    expect(seen).not.toMatch(/^BOT_|JARVIS_/m);
    const cwd = readFileSync(join(dir, "seen.cwd"), "utf8").trim();
    expect(cwd).toContain("jarvis-prompt-run-");
    expect(existsSync(cwd)).toBe(false);
    const args = readFileSync(join(dir, "seen.args"), "utf8").trim().split("\n");
    expect(args).toContain("--strict-mcp-config");
    expect(args.slice(-2)).toEqual(["--", "push it"]);
    expect(JSON.parse(readFileSync(join(dir, "seen.settings"), "utf8"))).toEqual({ permissions: { deny: ["Bash(git push:*)"] } });
    expect(r.err).toContain("hooks");
    expect(tempFolders().length).toBe(before);
  });

  test("a failing claude is exit 1 and the folder is still removed", () => {
    const before = tempFolders().length;
    writeFileSync(join(dir, "exitcode"), "3");
    const r = run([]);
    expect(r.code).toBe(1);
    expect(tempFolders().length).toBe(before);
  });

  test("claude exiting 0 on an error result (not logged in) or with no result is exit 1", () => {
    writeFileSync(join(dir, "iserror"), "true");
    expect(run([]).code).toBe(1);
    rmSync(join(dir, "iserror"));
    writeFileSync(fake, "#!/usr/bin/env bash\necho '{\"type\":\"system\"}'\n");
    chmodSync(fake, 0o755);
    expect(run([]).code).toBe(1);
  });

  test("the guarantees hold wherever the helper runs from: a copy elsewhere still strips the env, denies nested tools and removes its folder", () => {
    const root = join(dir, "elsewhere");
    mkdirSync(join(root, "bin"), { recursive: true });
    mkdirSync(join(root, "src", "domain"), { recursive: true });
    copyFileSync(script, join(root, "bin", "verify-prompt-run.ts"));
    copyFileSync(join(dirname(script), "..", "src", "domain", "promptTrace.ts"), join(root, "src", "domain", "promptTrace.ts"));
    // a stray .claude/settings.local.json next to the copy is not read either: the run uses --setting-sources local in its own cwd
    const before = tempFolders().length;
    const res = Bun.spawnSync(
      ["bun", join(root, "bin", "verify-prompt-run.ts"), "--system-file", join(dir, "rules.md"), "--settings-file", join(dir, "settings.json"), "--message", "go", "--out", join(dir, "copy.jsonl")],
      { cwd: root, env: { ...process.env, JARVIS_CLAUDE_BIN: fake, GH_TOKEN: "secret-gh", GITHUB_TOKEN: "secret-gh2", SLACK_BOT_TOKEN: "secret-slack", JARVIS_RUN_TICKET_FILE: "/f", BOT_WORKER_HOME: "/w", CLAUDE_CODE_OAUTH_TOKEN: "tok" } },
    );
    expect(res.exitCode).toBe(0);
    const seen = readFileSync(join(dir, "seen"), "utf8");
    expect(seen).not.toMatch(/secret-|JARVIS_RUN_TICKET|BOT_WORKER|CLAUDE_CODE_OAUTH_TOKEN/);
    expect(JSON.parse(readFileSync(join(dir, "seen.settings"), "utf8"))).toEqual({ permissions: { deny: ["Bash(git push:*)"] } });
    const cwd = readFileSync(join(dir, "seen.cwd"), "utf8").trim();
    expect(cwd).not.toContain("elsewhere");
    expect(existsSync(cwd)).toBe(false);
    expect(tempFolders().length).toBe(before);
  });

  test("usage errors exit 2, and an unreadable rules file exits 1", () => {
    expect(Bun.spawnSync(["bun", script, "--message", "x"]).exitCode).toBe(2);
    const r = Bun.spawnSync(["bun", script, "--system-file", join(dir, "none"), "--message", "x", "--out", join(dir, "t")], { env: { ...process.env, JARVIS_CLAUDE_BIN: fake } });
    expect(r.exitCode).toBe(1);
  });
});
