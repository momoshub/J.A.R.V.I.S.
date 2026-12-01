/**
 * The pure half of `bin/verify-prompt-run.ts`, the helper a verifier uses to run a prompt, guide or
 * skill change live (`prompt.2` of the verify brief): one headless `claude -p` under the rendered
 * rules, in a throwaway cwd, with the `tool_use` blocks it asked for kept as a trace file.
 *
 * Why a helper and not a bare `claude`: a verifier's tool rules (`workerRoles.ts`) and the worker
 * sandbox refuse a nested `claude -p`, so prompt changes could not be proven by what the model DOES
 * and a PR that edited a skill got stuck at verify. The helper makes the run safe by what it does, wherever it
 * is run from: an environment of PATH, HOME and locale (no GitHub token, no Slack token, no ticket file, no
 * BOT_* or JARVIS_* variable), a throwaway cwd that it removes, and tools asked for and denied. THAT is the
 * boundary. The verifier's role rules (an allow for the helper, a deny of raw `claude`) are a convenience, not
 * a boundary: the role also allows `bun run:*` and workers run with prompts off, so any script can spawn claude.
 * It cannot narrow the network: `claude` itself reaches the model API.
 *
 * What still loads: claude reads the real HOME, but the owner's CLAUDE.md files (CLAUDE_CODE_DISABLE_CLAUDE_MDS=1),
 * user settings and hooks (`--setting-sources local`), MCP servers (`--strict-mcp-config`), skills
 * (`--disable-slash-commands`), saved sessions and auto-memory (CLAUDE_CODE_DISABLE_AUTO_MEMORY=1) do not
 * reach the run. Claude's own built-in reminders still do (the account email, the commit and PR attribution
 * rule): the model reports them when asked, checked live.
 */

export const TRACE_TIMEOUT_MS = 300_000;
export const TRACE_MAX_TURNS = 4;
export const TRACE_DEFAULT_MODEL = "sonnet";

/**
 * What `claude` needs to start and nothing else. HOME stays the real one: on macOS claude finds its login in the
 * Keychain through it (a temp HOME or CLAUDE_CONFIG_DIR is "Not logged in"), and no token is passed on, so the
 * helper works with the host's existing login and the verifier's environment gains no long-lived secret.
 */
export const TRACE_ENV_KEEP = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "TMPDIR"] as const;

/**
 * Settings keys that survive into the run: `model` and the `deny` / `ask` lists of `permissions`. HOME is the
 * real one (the login lives behind it), so anything that grants a tool would run it for real with the host's
 * logins (`gh` through the keyring, a file write): `allow`, `additionalDirectories` and `defaultMode` are
 * dropped, and a tool the settings do not allow is asked for and denied by a non-interactive session. Hooks, env,
 * statusLine, apiKeyHelper and the like run code and are dropped too.
 */
export const TRACE_SETTINGS_KEEP = ["model"] as const;
export const TRACE_PERMISSIONS_KEEP = ["deny", "ask"] as const;

export const PROMPT_TRACE_USAGE = `usage: bun bin/verify-prompt-run.ts --system-file <rules file> (--message <text> | --message-file <file>) --out <trace file> [--settings-file <file>] [--model <model>]
  Runs one headless \`claude -p\` under the rendered rules (--system-prompt) in a throwaway cwd (the real
  HOME, so the host's login) and
  folder, with an environment cut down to claude's login (no GitHub, Slack or BOT_* variable), tools
  asked for but never run (a non-interactive session denies what its settings do not allow), and
  writes the stream-json to --out. Prints one line per tool_use. The folder is removed after.
  --settings-file: rendered settings; only model and permissions.deny/ask are kept (an allow would run a tool for real
  with the host's logins). HOME is the real one: tools the settings allow would run with those logins. --model default ${TRACE_DEFAULT_MODEL}.
  Exit: 0 trace written (a trace with no tool_use is a result too), 1 the run failed (claude error, error result,
  no result in the stream, empty stream), 2 usage.`;

export type PromptTraceArgs = {
  readonly systemFile: string;
  readonly message?: string;
  readonly messageFile?: string;
  readonly out: string;
  readonly settingsFile?: string;
  readonly model: string;
};

export type ParsedTraceArgs = { readonly cmd: "run"; readonly args: PromptTraceArgs } | { readonly cmd: "help" };

export const parsePromptTraceArgs = (argv: readonly string[]): ParsedTraceArgs => {
  const v: Record<string, string> = {};
  const flags = new Set(["--system-file", "--message", "--message-file", "--out", "--settings-file", "--model"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "help" || a === "--help" || a === "-h") return { cmd: "help" };
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    if (!flags.has(name)) throw new Error(`unknown argument ${a}`);
    const value = name !== a ? a.slice(eq + 1) : argv[++i];
    if (value === undefined || value === "") throw new Error(`${name} needs a value`);
    v[name] = value;
  }
  if (!v["--system-file"]) throw new Error("--system-file is required");
  if (!v["--out"]) throw new Error("--out is required");
  if ((v["--message"] === undefined) === (v["--message-file"] === undefined)) throw new Error("give exactly one of --message and --message-file");
  return {
    cmd: "run",
    args: {
      systemFile: v["--system-file"],
      out: v["--out"],
      model: v["--model"] ?? TRACE_DEFAULT_MODEL,
      ...(v["--message"] !== undefined ? { message: v["--message"] } : {}),
      ...(v["--message-file"] !== undefined ? { messageFile: v["--message-file"] } : {}),
      ...(v["--settings-file"] !== undefined ? { settingsFile: v["--settings-file"] } : {}),
    },
  };
};

/** The environment of the nested claude: the allow-list from `source`, auto-memory off. */
export const traceEnv = (source: Readonly<Record<string, string | undefined>>): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of TRACE_ENV_KEEP) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
  return env;
};

/** The arguments of the nested claude (`claude` itself is the caller's to name). The prompt is the last argument, after `--` (not stdin). */
export const traceClaudeArgs = (message: string, system: string, model: string, settingsFile: string): string[] => [
  "-p", "--output-format", "stream-json", "--verbose", "--model", model, "--system-prompt", system,
  "--strict-mcp-config", "--setting-sources", "local", "--settings", settingsFile, "--disable-slash-commands", "--no-session-persistence",
  "--permission-mode", "default", "--max-turns", String(TRACE_MAX_TURNS),
  // `--` ends the options: a message that starts with a dash is a message, never a claude flag
  "--", message,
];

export type SettingsResult = { ok: true; text: string; dropped: string[] } | { ok: false; error: string };

/** Rendered settings cut to `model` and `permissions.deny` / `ask` (see TRACE_SETTINGS_KEEP). */
export const trimSettings = (text: string): SettingsResult => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "the settings file is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "the settings file is not a JSON object" };
  const record = parsed as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const key of TRACE_SETTINGS_KEEP) if (typeof record[key] === "string") kept[key] = record[key];
  const dropped = Object.keys(record).filter((k) => k !== "permissions" && !(TRACE_SETTINGS_KEEP as readonly string[]).includes(k));
  for (const key of TRACE_SETTINGS_KEEP) if (record[key] !== undefined && typeof record[key] !== "string") dropped.push(key);
  const perms = record.permissions;
  if (perms && typeof perms === "object" && !Array.isArray(perms)) {
    const p = perms as Record<string, unknown>;
    const keptPerms: Record<string, unknown> = {};
    for (const key of TRACE_PERMISSIONS_KEEP) {
      const list = p[key];
      if (Array.isArray(list)) keptPerms[key] = list.filter((x) => typeof x === "string");
    }
    kept.permissions = keptPerms;
    dropped.push(...Object.keys(p).filter((k) => !(TRACE_PERMISSIONS_KEEP as readonly string[]).includes(k)).map((k) => `permissions.${k}`));
  } else if (perms !== undefined) dropped.push("permissions");
  return { ok: true, text: `${JSON.stringify(kept, null, 2)}\n`, dropped: dropped.sort() };
};

export type ToolUse = { readonly name: string; readonly input: unknown };

/** Every `tool_use` block of the assistant messages in a stream-json text, in order; a line that is not JSON is skipped. */
export const toolUses = (stream: string): ToolUse[] => {
  const out: ToolUse[] = [];
  for (const line of stream.split("\n")) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const e = event as { type?: unknown; message?: { content?: unknown } };
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    for (const block of e.message.content as unknown[]) {
      const b = (block ?? {}) as { type?: unknown; name?: unknown; input?: unknown };
      if (b.type === "tool_use" && typeof b.name === "string") out.push({ name: b.name, input: b.input });
    }
  }
  return out;
};

/** One line per tool_use (`1. Bash {"command":"git push"}`), trimmed; the tool names a PR comment quotes. */
export const traceSummary = (uses: readonly ToolUse[]): string =>
  uses.length === 0
    ? "no tool_use in the trace"
    : uses.map((u, i) => `${i + 1}. ${u.name} ${JSON.stringify(u.input ?? {}).slice(0, 200)}`).join("\n");

export type TraceOutcome = { readonly ok: boolean; readonly why: string };

/**
 * Did the run produce an answer: the stream ends in a `result` event that is not an error. A claude that
 * exits 0 on "Not logged in", an empty stream or a stream cut short is not a trace to quote.
 */
export const traceOutcome = (stream: string): TraceOutcome => {
  let result: { is_error?: unknown; result?: unknown; subtype?: unknown } | undefined;
  for (const line of stream.split("\n")) {
    try {
      const e = JSON.parse(line) as { type?: unknown };
      if (e && e.type === "result") result = e as typeof result;
    } catch {
      /* not an event */
    }
  }
  if (!result) return { ok: false, why: "no result event in the stream" };
  if (result.is_error === true) return { ok: false, why: String(result.result ?? result.subtype ?? "claude reported an error").trim().slice(0, 300) };
  return { ok: true, why: "" };
};
