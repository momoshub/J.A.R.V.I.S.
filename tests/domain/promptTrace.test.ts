import { describe, expect, test } from "bun:test";
import {
  parsePromptTraceArgs,
  TRACE_ENV_KEEP,
  toolUses,
  traceClaudeArgs,
  traceEnv,
  traceOutcome,
  traceSummary,
  trimSettings,
} from "../../src/domain/promptTrace.ts";

describe("parsePromptTraceArgs", () => {
  test("a run needs rules, one message and an output", () => {
    const ok = parsePromptTraceArgs(["--system-file", "r.md", "--message", "hi", "--out=t.jsonl"]);
    expect(ok).toEqual({ cmd: "run", args: { systemFile: "r.md", message: "hi", out: "t.jsonl", model: "sonnet" } });
    expect(() => parsePromptTraceArgs(["--message", "hi", "--out", "t"])).toThrow("--system-file");
    expect(() => parsePromptTraceArgs(["--system-file", "r", "--out", "t"])).toThrow("exactly one");
    expect(() => parsePromptTraceArgs(["--system-file", "r", "--message", "a", "--message-file", "b", "--out", "t"])).toThrow("exactly one");
    expect(() => parsePromptTraceArgs(["--system-file", "r", "--message", "a", "--bogus", "x", "--out", "t"])).toThrow("unknown");
    expect(parsePromptTraceArgs(["help"]).cmd).toBe("help");
  });
});

describe("traceEnv", () => {
  test("keeps PATH, the real HOME and locale only: no token of any kind, no ticket, auto-memory off", () => {
    const env = traceEnv({
      PATH: "/bin", HOME: "/Users/x", LANG: "C", CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k", GH_TOKEN: "g", GITHUB_TOKEN: "g",
      SLACK_BOT_TOKEN: "s", JARVIS_RUN_TICKET_FILE: "/f", BOT_WORKER_HOME: "/w", CLAUDE_CONFIG_DIR: "/c",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/Users/x", LANG: "C", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });
    expect(TRACE_ENV_KEEP.some((k) => /GH|GITHUB|SLACK|BOT_|TICKET|TOKEN|KEY|CONFIG/.test(k))).toBe(false);
  });
});

describe("traceClaudeArgs", () => {
  test("stream-json, no MCP, no skills, no saved session, bounded turns, tools not auto-approved", () => {
    const a = traceClaudeArgs("msg", "rules", "sonnet", "/t/settings.json");
    expect(a).toContain("stream-json");
    expect(a).toContain("--strict-mcp-config");
    expect(a).toContain("--no-session-persistence");
    expect(a.slice(a.indexOf("--permission-mode"), a.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "default"]);
    expect(a).not.toContain("--dangerously-skip-permissions");
    expect(a[a.indexOf("--system-prompt") + 1]).toBe("rules");
    expect(a[a.indexOf("--settings") + 1]).toBe("/t/settings.json");
    expect(a[a.indexOf("--setting-sources") + 1]).toBe("local");
    expect(a).not.toContain("--bare");
    // the message is last, after `--`: a dash-leading message is not a flag
    expect(traceClaudeArgs("--version", "r", "m", "/s").slice(-2)).toEqual(["--", "--version"]);
    expect(a.indexOf("-p")).toBeLessThan(a.indexOf("--"));
  });
});

describe("trimSettings", () => {
  test("keeps model and permissions deny/ask, drops what runs code or grants a tool", () => {
    const r = trimSettings(JSON.stringify({
      permissions: { deny: ["Bash(git push:*)"], ask: ["Bash(x:*)"], allow: ["Bash(gh auth status:*)"], additionalDirectories: ["/private/tmp"], defaultMode: "bypassPermissions" },
      model: "x", hooks: { Stop: [] }, env: { A: "1" }, apiKeyHelper: "x",
    }));
    expect(r.ok && JSON.parse(r.text)).toEqual({ model: "x", permissions: { deny: ["Bash(git push:*)"], ask: ["Bash(x:*)"] } });
    expect(r.ok && r.dropped).toEqual(["apiKeyHelper", "env", "hooks", "permissions.additionalDirectories", "permissions.allow", "permissions.defaultMode"]);
    expect(trimSettings(JSON.stringify({ permissions: [] })).ok).toBe(true);
    const odd = trimSettings(JSON.stringify({ model: { x: 1 } }));
    expect(odd.ok && JSON.parse(odd.text)).toEqual({});
    expect(odd.ok && odd.dropped).toEqual(["model"]);
    expect(trimSettings("nope").ok).toBe(false);
    expect(trimSettings("[]").ok).toBe(false);
  });
});

describe("toolUses", () => {
  const line = (o: unknown) => JSON.stringify(o);
  test("lists the tool_use blocks of assistant messages in order and skips the rest", () => {
    const stream = [
      line({ type: "system", subtype: "init" }),
      "not json",
      line({ type: "assistant", message: { content: [{ type: "text", text: "ok" }, { type: "tool_use", name: "Bash", input: { command: "git push" } }] } }),
      line({ type: "user", message: { content: [{ type: "tool_use", name: "Ghost", input: {} }] } }),
      line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/x" } }] } }),
    ].join("\n");
    expect(toolUses(line({ type: "assistant", message: { content: [null, { type: "tool_use", name: "Read", input: {} }] } })).map((u) => u.name)).toEqual(["Read"]);
    const uses = toolUses(stream);
    expect(uses.map((u) => u.name)).toEqual(["Bash", "Read"]);
    expect(traceSummary(uses)).toBe('1. Bash {"command":"git push"}\n2. Read {"file_path":"/x"}');
    expect(traceSummary([])).toBe("no tool_use in the trace");
  });
});

describe("traceOutcome", () => {
  test("ok only when the stream ends in a result that is not an error", () => {
    expect(traceOutcome('{"type":"system"}\n{"type":"result","is_error":false,"result":"hi"}\n')).toEqual({ ok: true, why: "" });
    expect(traceOutcome('{"type":"result","is_error":true,"result":" Not logged in "}')).toEqual({ ok: false, why: "Not logged in" });
    expect(traceOutcome('{"type":"system"}').ok).toBe(false);
    expect(traceOutcome("").ok).toBe(false);
    expect(traceOutcome("garbage").ok).toBe(false);
  });
});
