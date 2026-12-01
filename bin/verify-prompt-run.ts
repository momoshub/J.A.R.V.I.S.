#!/usr/bin/env bun
//
// Runs a prompt, guide or skill change live for a verifier (`prompt.2` of the verify brief, `.claude/skills/verify/SKILL.md`):
// one headless `claude -p` under the rendered rules, its stream-json kept as a trace file.
//
//   verify-prompt-run.ts --system-file <rules> (--message <text> | --message-file <f>) --out <trace> [--settings-file <f>] [--model <m>]
//
// The verifier's rules allow this script and not raw `claude`. It makes a throwaway folder in the system temp
// dir (HOME, CLAUDE_CONFIG_DIR and cwd in one, so the repository and the main folder are never the working
// directory and the owner's ~/.claude is never read), puts the rendered settings there (permissions and model
// only), starts claude with an environment of its login and nothing else (src/domain/promptTrace.ts), and
// removes the folder after, whatever happened. Tools are asked for and denied by the non-interactive session, so
// the trace shows what the model TRIED. The network is not narrowed: claude reaches the model API.
//
// Exit: 0 trace written, 1 the run failed, 2 usage.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  PROMPT_TRACE_USAGE,
  parsePromptTraceArgs,
  TRACE_TIMEOUT_MS,
  toolUses,
  traceClaudeArgs,
  traceEnv,
  traceResult,
  traceSummary,
  trimSettings,
} from "../src/domain/promptTrace.ts";

const fail = (message: string, code = 1): never => {
  console.error(`verify-prompt-run: ${message}`);
  process.exit(code);
};

let parsed: ReturnType<typeof parsePromptTraceArgs>;
try {
  parsed = parsePromptTraceArgs(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  console.error(PROMPT_TRACE_USAGE);
  process.exit(2);
}
if (parsed.cmd === "help") {
  console.log(PROMPT_TRACE_USAGE);
  process.exit(0);
}
const { args } = parsed;

const read = (file: string, what: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return fail(`cannot read ${what} ${file}`);
  }
};
const system = read(args.systemFile, "the rules file");
const message = args.message ?? read(args.messageFile as string, "the message file");
const settings = args.settingsFile ? trimSettings(read(args.settingsFile, "the settings file")) : undefined;
if (settings && !settings.ok) fail(settings.error);
if (!system.trim()) fail("the rules file is empty");
if (!message.trim()) fail("the message is empty");

const home = realpathSync(mkdtempSync(join(tmpdir(), "jarvis-prompt-run-")));
// process.exit skips a finally block, an exit handler does not: the folder goes whatever happened
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
const out = resolve(args.out);
if (`${out}/`.startsWith(`${home}/`)) fail("--out is inside the throwaway folder, which is removed", 2);
try {
  mkdirSync(join(home, ".claude"), { recursive: true });
  if (settings?.ok) {
    writeFileSync(join(home, ".claude", "settings.json"), settings.text);
    if (settings.dropped.length) console.error(`verify-prompt-run: settings keys not carried over: ${settings.dropped.join(", ")}`);
  }
  const proc = Bun.spawn({
    cmd: [process.env.JARVIS_CLAUDE_BIN || "claude", ...traceClaudeArgs(message, system, args.model)],
    cwd: home,
    env: traceEnv(process.env, home),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(TRACE_TIMEOUT_MS),
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (!stdout.trim()) fail(`claude exited ${code} with no output: ${stderr.trim().slice(0, 300) || "no stderr"}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, stdout);
  console.log(`trace: ${out} (claude exit ${code})`);
  console.log(traceSummary(toolUses(stdout)));
  if (code !== 0) fail(`claude exited ${code}: ${traceResult(stdout) || stderr.trim().slice(0, 300) || "see the trace"}`);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
