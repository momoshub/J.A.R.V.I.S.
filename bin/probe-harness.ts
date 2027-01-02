#!/usr/bin/env bun
//
// Contrastive probe for a prompt or skill change (docs/probe-cases/README.md, "Probing a prompt or skill change").
//
//   probe-harness.ts --path <file> [--base-ref origin/main] [options]
//   probe-harness.ts --base <file> --candidate <file> [options]
//
// Runs each replay case (docs/probe-cases/*.json; `--case <id>` picks the one a PR added) --runs times on the base text and on
// the candidate text with `claude -p`, then has a judge model compare the two answers
// pairwise and writes a short report (wins, losses, ties, the behaviour contrasts) to
// stdout and to a markdown file (--out, default in the system temp folder: a report is for a PR body, not for a commit). No ground truth: the judge compares behaviour, after
// Harness2's Propose-Probe-Compose. `--dry-run` prints the plan and the estimated token
// spend and calls no model; the estimate is printed before every real run too.
//
// The text under test is the whole system prompt of the answering call (`--system-prompt`),
// so a skill or guide is probed as the instructions it adds to nothing else. It takes plain
// text (a skill, a guide, an exported prompt), not a TypeScript module that builds one. The calls are
// sandboxed: no tools at all (`--tools ""`, so nothing to read, write or post), no MCP
// servers and no Slack (`--strict-mcp-config`, none given), no skills, no saved session, no user or project settings (`--setting-sources local`: no hooks, plugins or CLAUDE.md of the host),
// an empty temp folder as cwd, and an environment cut down to what the CLI needs to log
// in. It measures how the model WRITES to a message, not what it does with tools.
//
// A text over MAX_TEXT_CHARS (the old single-file AGENTS.md was) is not refused: only the heading sections that differ
// between base and candidate are probed, each with a few lines of context (`probeTexts`). It is
// refused, with the reason, only when those sections alone are still over the limit.
//
// Every real run is recorded in a ledger (--ledger, default probe-runs.jsonl in the git folder), keyed by the base and
// candidate texts (whitespace collapsed, no path), so neither a new commit nor a copy under another name resets the count. The round is taken under a lock folder next to the ledger, so two runs started together cannot both pass the cap. The report ends with the
// sum of ALL runs of that key: a rerun adds to the evidence and never replaces it. After PROBE_ROUND_CAP rounds that
// did not win, with no win on the sum either, it refuses a further run (exit 3): rethink the text or ask the owner.
//
// Exit: 0 report written (or dry run), 1 the run could not finish, 2 usage, 3 the round cap is reached.
// @feature prompt change probe | compares a prompt, guide or skill change with the old text on replay cases, with a judge model, and writes a report | more: docs/probe-cases/README.md | find: eval, a/b test, regression, benchmark, judge
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  buildReport,
  candidateIsA,
  contrastOf,
  estimateSpend,
  formatEstimate,
  formatHistory,
  historyOf,
  ledgerKey,
  parseLedger,
  roundGate,
  type RunRecord,
  tally,
  judgePrompt,
  loadCases,
  type Outcome,
  outcomeOf,
  type PairResult,
  type ProbeCase,
  parseProbeArgs,
  parseVerdict,
  PROBE_USAGE,
  probeTexts,
  textLabel,
} from "../src/domain/probe.ts";

/** Pairs in flight at once (each runs its base and candidate answers side by side, so up to twice this many calls): enough to finish in minutes, few enough not to trip a rate limit. */
const CONCURRENCY = 3;
const CALL_TIMEOUT_MS = 300_000;
/** What the CLI needs to find its login and nothing else: no Slack token, no GitHub token, no BOT_* helper. */
const ENV_KEEP = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "TMPDIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"];

const fail = (message: string, code = 1): never => {
  console.error(message);
  process.exit(code);
};

let options: ReturnType<typeof parseProbeArgs>;
try {
  options = parseProbeArgs(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  console.error(PROBE_USAGE);
  process.exit(2);
}
if (options.help) {
  console.log(PROBE_USAGE);
  process.exit(0);
}

const checked = (label: string, text: string): string => {
  if (text.trim() === "") return fail(`${label} is empty`);
  if (text.includes("\0")) return fail(`${label} is binary, not a prompt or skill text`);
  return text;
};

const readText = (file: string): string => {
  try {
    return checked(file, readFileSync(file, "utf8"));
  } catch (err) {
    if (err instanceof Error && "code" in err) return fail(`cannot read ${file}`);
    throw err;
  }
};

const gitShow = (ref: string, path: string): string => {
  const proc = Bun.spawnSync({ cmd: ["git", "show", `${ref}:./${path}`], stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) return fail(`cannot read ${path} at ${ref}: ${new TextDecoder().decode(proc.stderr).trim()}`);
  return checked(`${path} at ${ref}`, new TextDecoder().decode(proc.stdout));
};

let fullBase: string;
let fullCandidate: string;
let baseName: string;
let candidateName: string;
if (options.path !== undefined) {
  fullCandidate = readText(options.path);
  fullBase = gitShow(options.baseRef, options.path);
  baseName = `${options.path}@${options.baseRef}`;
  candidateName = `${options.path} (working copy)`;
} else {
  fullBase = readText(options.baseFile as string);
  fullCandidate = readText(options.candidateFile as string);
  baseName = basename(options.baseFile as string);
  candidateName = basename(options.candidateFile as string);
}

// A text over the size limit (the old single-file AGENTS.md was) is probed through the sections that differ, not refused.
const texts = ((r) => (r.ok ? r : fail(r.message)))(probeTexts(fullBase, fullCandidate));
const baseText = texts.base;
const candidateText = texts.candidate;
if (texts.sliced) {
  baseName += " (changed sections)";
  candidateName += " (changed sections)";
  console.log(`note: ${texts.note}`);
}

let caseFiles: string[] = [];
try {
  caseFiles = readdirSync(options.casesDir).filter((f) => f.endsWith(".json"));
} catch {
  fail(`cannot read cases in ${options.casesDir}`);
}
let cases: ProbeCase[] = [];
try {
  const all = loadCases(caseFiles.map((file) => ({ file, text: readFileSync(join(options.casesDir, file), "utf8") })));
  if (options.caseIds.length === 0) cases = all.slice(0, options.maxCases);
  else {
    const missing = options.caseIds.filter((id) => !all.some((c) => c.id === id));
    if (missing.length > 0) fail(`no case with id ${missing.join(", ")} in ${options.casesDir} (have ${all.map((c) => c.id).join(", ")})`);
    cases = all.filter((c) => options.caseIds.includes(c.id));
  }
} catch (err) {
  fail(err instanceof Error ? err.message : `cannot load cases in ${options.casesDir}`);
}

// the ledger: every run of this text, whoever started it, in one file the worktrees of a repository share
const gitOut = (...cmd: string[]): string => {
  const proc = Bun.spawnSync({ cmd: ["git", ...cmd], stdout: "pipe", stderr: "pipe" });
  return proc.exitCode === 0 ? new TextDecoder().decode(proc.stdout).trim() : "";
};
const ledgerFile = options.ledger ?? join(gitOut("rev-parse", "--path-format=absolute", "--git-common-dir") || process.cwd(), "probe-runs.jsonl");
const ledgerName = options.path ?? basename(options.candidateFile as string);
const key = ledgerKey(fullBase, fullCandidate);
const gitHead = gitOut("rev-parse", "HEAD");
const history = historyOf(existsSync(ledgerFile) ? parseLedger(readFileSync(ledgerFile, "utf8")) : [], key);
const gate = roundGate(history, options.extendRounds);
const record = (r: RunRecord): void => {
  mkdirSync(dirname(ledgerFile), { recursive: true });
  appendFileSync(ledgerFile, `${JSON.stringify(r)}\n`);
};

/** Taking a round is one step: with the lock held, read the ledger, decide, and append `started`, so two runs that both saw two lost rounds cannot both start the third. The lock is a folder (`mkdir` is atomic); one older than LOCK_STALE_MS belongs to a dead process and is taken over. */
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 15_000;
const withLock = <T>(fn: () => T): T => {
  const lock = `${ledgerFile}.lock`;
  mkdirSync(dirname(ledgerFile), { recursive: true });
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // released between the two calls: try again
      }
      if (Date.now() > until) return fail(`the ledger lock ${lock} is held and not released after ${LOCK_WAIT_MS / 1000}s`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
};

const estimate = estimateSpend(baseText, candidateText, cases, options.runs);
console.log(`comparing ${textLabel(baseName, baseText)} with ${textLabel(candidateName, candidateText)}`);
console.log(formatEstimate(estimate, cases.length, options.runs));
if (baseText === candidateText) console.log("note: base and candidate are identical, expect ties");
if (history.rounds.length > 0) console.log(`ledger: ${history.rounds.length} earlier run${history.rounds.length === 1 ? "" : "s"} of this text, together ${history.wins} wins, ${history.losses} losses, ${history.ties} ties (${history.verdict}); this would be run ${history.rounds.length + 1}`);
if (!gate.ok) fail(gate.message, 3);
if (options.dryRun) {
  console.log(`dry run: cases ${cases.map((c) => c.id).join(", ")}; no model called`);
  process.exit(0);
}

const sandboxEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of ENV_KEEP) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  return env;
};

const spent = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

/** One sandboxed `claude -p` call. The prompt is an argument, not stdin; `--tools ""` goes last so it cannot swallow what follows. */
const ask = async (cwd: string, model: string, system: string, prompt: string): Promise<string> => {
  const proc = Bun.spawn({
    cmd: [
      "claude", "-p", prompt, "--output-format", "json", "--model", model, "--system-prompt", system,
      "--strict-mcp-config", "--setting-sources", "local", "--disable-slash-commands", "--no-session-persistence", "--tools", "",
    ],
    cwd,
    env: sandboxEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    throw new Error(`claude exited ${code}: ${(stderr || stdout).trim().slice(0, 200) || "no output"}`);
  }
  if (code !== 0 || parsed.is_error === true || typeof parsed.result !== "string") throw new Error(`claude failed: ${String(parsed.result ?? stderr).trim().slice(0, 200)}`);
  const usage = (parsed.usage ?? {}) as Record<string, number | undefined>;
  spent.inputTokens += (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  spent.outputTokens += usage.output_tokens ?? 0;
  spent.costUsd += typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : 0;
  return parsed.result.trim();
};

/** Run thunks with at most `limit` in flight, results in order. */
const pool = async <T>(jobs: readonly (() => Promise<T>)[], limit: number): Promise<T[]> => {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await (jobs[i] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return out;
};

const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const startedAt = new Date().toISOString();
const base: RunRecord = { id: runId, key, file: ledgerName, head: gitHead, time: startedAt, state: "started", wins: 0, losses: 0, ties: 0, errors: 0 };
const taken = withLock(() => {
  const g = roundGate(historyOf(existsSync(ledgerFile) ? parseLedger(readFileSync(ledgerFile, "utf8")) : [], key), options.extendRounds);
  if (g.ok) record(base);
  return g;
});
if (!taken.ok) fail(taken.message, 3);
const sandbox = mkdtempSync(join(tmpdir(), "jarvis-probe-"));
try {
  const jobs = cases.flatMap((c) =>
    Array.from({ length: options.runs }, (_, i) => async (): Promise<PairResult> => {
      const run = i + 1;
      try {
        const [base, candidate] = await Promise.all([
          ask(sandbox, options.model, baseText, c.message),
          ask(sandbox, options.model, candidateText, c.message),
        ]);
        const candidateWasA = candidateIsA(c.id, run);
        const [a, b] = candidateWasA ? [candidate, base] : [base, candidate];
        const reply = await ask(sandbox, options.judgeModel, "You compare two assistant answers and reply with one JSON object only.", judgePrompt(c, a, b));
        const verdict = parseVerdict(reply);
        if (!verdict) return { caseId: c.id, run, error: "the judge's reply held no verdict" };
        const outcome: Outcome = outcomeOf(verdict, candidateWasA);
        return { caseId: c.id, run, outcome, contrast: contrastOf(verdict, candidateWasA) };
      } catch (err) {
        return { caseId: c.id, run, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
  const results = await pool(jobs, CONCURRENCY);
  const report = buildReport({
    baseLabel: textLabel(baseName, baseText),
    candidateLabel: textLabel(candidateName, candidateText),
    model: options.model,
    judgeModel: options.judgeModel,
    runs: options.runs,
    results,
    usage: spent,
  });
  const mine = tally(results);
  record({ ...base, state: "done", wins: mine.candidate, losses: mine.base, ties: mine.tie, errors: mine.errors });
  const all = historyOf(parseLedger(readFileSync(ledgerFile, "utf8")), key);
  const ledgerBlock = `\n## Run ledger\n\nEvery run of this text is counted; the verdict is the sum, not the best run.\n\n${formatHistory(ledgerName, gitHead, key, all, options.extendRounds)}\n`;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const out = options.out ?? join(tmpdir(), `probe-${stamp}.md`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, report + ledgerBlock);
  console.log(`\n${report}${ledgerBlock}`);
  console.log(`report written to ${out}`);
  if (results.every((r) => "error" in r)) fail("every pair failed, so the report says nothing");
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
