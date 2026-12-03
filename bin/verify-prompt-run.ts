#!/usr/bin/env bun
//
// Runs a prompt, guide or skill change live for a verifier (`prompt.2` of the verify brief, `.claude/skills/verify/SKILL.md`):
// one headless `claude -p` under the rendered rules, its stream-json kept as a trace file.
//
//   verify-prompt-run.ts --system-file <rules> (--message <text> | --message-file <f>) --out <trace> [--settings-file <f>] [--model <m>]
//
// The verifier's rules point at this script (a convenience, not a boundary: see src/domain/promptTrace.ts). It makes a throwaway folder in the system temp
// dir as cwd (the repository and the main folder are never the working directory), puts the rendered settings
// there (model and the permissions deny/ask lists only: an `allow` would run a tool for real with the host's logins, so it
// is dropped; passed with --settings, user settings are not read), starts claude with
// PATH, HOME, USER, TERM, TMPDIR and locale only (HOME is the real one: claude's login is in the Keychain behind it, and no token
// is passed on; src/domain/promptTrace.ts says what still loads), and removes the folder after, whatever happened. Tools are asked for and denied by the
// non-interactive session, so the trace shows what the model TRIED. The network is not narrowed: claude reaches the model API.
//
// JARVIS_CLAUDE_BIN, when set, names the claude binary (the tests use it). A SIGINT or SIGTERM kills the child and
// removes the folder too.
//
// Exit: 0 trace written, 1 the run failed, 2 usage.
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  PROMPT_TRACE_USAGE,
  parsePromptTraceArgs,
  TRACE_TIMEOUT_MS,
  toolUses,
  traceClaudeArgs,
  traceEnv,
  traceOutcome,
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
  const settingsFile = join(home, "settings.json");
  writeFileSync(settingsFile, settings?.ok ? settings.text : "{}\n");
  if (settings?.ok && settings.dropped.length) console.error(`verify-prompt-run: settings keys not carried over: ${settings.dropped.join(", ")}`);
  let child: { kill: () => void } | undefined;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { child?.kill(); process.exit(130); });
  const proc = Bun.spawn({
    cmd: [process.env.JARVIS_CLAUDE_BIN || "claude", ...traceClaudeArgs(message, system, args.model, settingsFile)],
    cwd: home,
    env: traceEnv(process.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(TRACE_TIMEOUT_MS),
  });
  child = proc;
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (!stdout.trim()) fail(`claude exited ${code} with no output: ${stderr.trim().slice(0, 300) || "no stderr"}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, stdout);
  console.log(`trace: ${out} (claude exit ${code})`);
  console.log(traceSummary(toolUses(stdout)));
  const outcome = traceOutcome(stdout);
  if (code !== 0 || !outcome.ok) fail(`claude exited ${code}: ${outcome.why || stderr.trim().slice(0, 300) || "see the trace"}`);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
