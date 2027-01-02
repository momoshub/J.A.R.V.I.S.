/**
 * Claude Code CLI adapter - the concrete `LlmPort` that wraps the local `claude`
 * binary instead of calling the Anthropic API directly.
 *
 * This is what gives the bot "full permissions from Claude": each turn runs through
 * Claude Code in print mode, so it can actually use tools (files, shell, MCP)
 * with whatever permissions the CLI is launched with. The bot remains the memory
 * owner - her SQLite window is rendered into each stateless invocation, so no
 * CLI session state is relied upon.
 *
 * Two modes:
 * - `complete` uses `--output-format json` and returns the whole reply.
 * - `stream` uses `--output-format stream-json --include-partial-messages` and
 *   forwards text deltas and tool-call progress to a sink as they arrive.
 */
import { join } from "node:path";
import type {
  BillingContext,
  LlmCompleteParams,
  LlmPort,
  LlmSession,
  LlmStreamSink,
  LlmUsage,
  ToolTrace,
  ToolTraceSink,
  TraceSpot,
  UsagePayer,
  UsageSink,
} from "../../application/ports.ts";
import { agentGuardSettings } from "../../domain/agentGuard.ts";
import { cliExitError, cliRefusalText } from "../../domain/cliFailure.ts";
import type { PromptMessage } from "../../domain/types.ts";
import type { ToolPolicy } from "../../domain/toolPolicy.ts";
import { claudeAuthError } from "../../domain/threadSession.ts";
import { runsOrcaWorkerStart } from "../../domain/threadBackground.ts";
import { isNoiseTool, redactPaths, redactSecrets } from "../../domain/toolVisibility.ts";
import { clearedTicketEnv, scrubSecretEnv } from "../../domain/turnEnv.ts";
import { containerRunArgs, containerTurnEnv, safeStateKey, turnMounts, turnSandboxFor } from "../../domain/turnSandbox.ts";
import { TURN_NAME_PREFIX, worktreeOf, type ContainerRuntime } from "../system/containerRuntime.ts";
import { PIPE_RELEASE_MS, releasable, stopProcess, trackGroup } from "./killTree.ts";
import { ignoreQuietly } from "../../application/ignoredError.ts";
import { restates } from "../../domain/restatement.ts";
import { turnMcpEnv } from "../../domain/mcpCodeMode.ts";
import { DEFAULT_MCP_SCHEMA_CACHE_DIR, NO_CLAUDEAI_CONNECTORS_ENV, SLACK_CONNECTOR_SERVER, createClaudeJsonReader, mcpConfigFor } from "./mcpConfig.ts";

export type ClaudeCliConfig = {
  /** Path or name of the claude binary. Default "claude". */
  binPath?: string;
  /**
   * Start every turn through the seatbelt wrapper (`bin/sandboxed-claude.sh`, the `SEATBELT=on` switch): the turn's
   * shell then holds no keychain, no `gh` login, no App key and no way out of the sandbox, and reaches GitHub and
   * Orca through the bot's proxy with its ticket. Absent: the turn runs as before.
   */
  seatbelt?: { wrapper: string };
  /**
   * `TURN_SANDBOX=container`: every NON-OWNER turn (no full access, not a host-login command) runs in its own
   * Apple `container` VM that sees only what is mounted, holds only its login and tickets, and reaches only the
   * broker (`domain/turnSandbox.ts`). The owner's turns are untouched. Fails closed: a turn that cannot be put in
   * the container does not run. Absent: nothing changes.
   */
  container?: {
    runtime: Pick<ContainerRuntime, "ensure" | "brokerUrl" | "killTurn" | "stateDirFor" | "featuresPageDir" | "image">;
    /** The `container` CLI, its host-only network and size. The image is the runtime's, read per spawn: it moves with the host's CLI. */
    bin: string;
    network: string;
    cpus: number;
    memory: string;
    /** The bot's checkout (its `bin/` is mounted read-only) and the home, for the mount rules. */
    checkout: string;
    home: string;
    stateRoot: string;
  };
  /** Model alias or id passed as --model (e.g. "opus"). Omitted when undefined. */
  model?: string;
  /**
   * The dashboard's default model (`default_model`), read once per run and laid between the policy's model and `model`.
   * Undefined or a blank answer: `model`.
   */
  modelOverride?: () => string | undefined;
  /**
   * The model catalog (`application/modelCatalog.ts`): what an alias means now, and what to run instead when the API refuses
   * that id. Absent: aliases go to the CLI as they are.
   */
  models?: {
    resolve: (model: string) => string;
    fallback: (asked: string) => { model: string; env: Readonly<Record<string, string | undefined>> } | undefined;
    onRefused?: (line: string) => void;
  };
  /** Context size at which a session auto-compacts (see `autocompactWindowEnv`). 0 or undefined: the CLI's default. */
  autocompactTokens?: number;
  /** Pass --dangerously-skip-permissions for full tool access. Default true. */
  skipPermissions?: boolean;
  /** Working directory the CLI runs in (scopes tool access). */
  cwd?: string;
  /** The host's `~/.claude.json`, read for the MCP server list. Default `~/.claude.json`; tests point it elsewhere. */
  claudeJsonPath?: string;
  /** Where the lazy MCP proxy keeps each stdio server's cached schema. Default `~/.jarvis/mcp-schema-cache`. */
  mcpSchemaCacheDir?: string;
  /** Hard timeout for a single invocation, ms. Default 120000. */
  timeoutMs?: number;
  /**
   * How long a streamed run may stay alive after the model ended its turn (a `result` event) before the turn is settled
   * and the CLI stopped, ms. Default `RESULT_GRACE_MS`. A background agent the model resumed keeps the process running; the turn
   * must not wait for it (it holds the thread queue and the inbox row). A new round within the grace keeps its text.
   */
  resultGraceMs?: number;
  /**
   * Told what each finished run consumed. The CLI reports its own token counts
   * and list-price cost on the final `result` line, which is the only place
   * that number exists - nothing downstream can reconstruct it.
   */
  onUsage?: UsageSink;
  /** Told every tool call and result in full, for the per-thread debug log. */
  onToolTrace?: ToolTraceSink;
  /**
   * Extra environment for every spawned turn, asked fresh each time. Carries the
   * bot's own Orca terminal handle; an undefined value removes an inherited one.
   */
  turnEnv?: () => Promise<Record<string, string | undefined>>;
  /**
   * Secret-shaped variable names a turn may still inherit (`TURN_ENV_PASSTHROUGH`).
   * Everything else credential-shaped is withheld from the spawn; see `domain/turnEnv.ts`.
   */
  envPassthrough?: readonly string[];
  /**
   * Mint the per-turn Slack ticket for a run. The ticket goes into the spawned
   * process's environment as `JARVIS_SLACK_TICKET` (the bot's Slack token does
   * not), and `end` runs when that process exits, so the ticket dies with the
   * turn. Nothing is minted when it returns undefined.
   */
  slackTicket?: (bill: BillingContext | undefined, turn: string | undefined) => { token: string; end: () => void } | undefined;
  /**
   * Mint the per-turn owner ticket for a run, or undefined when the bot's own record does not show the owner started it.
   * Its presence is what gives the spawn the host's interactive login and the claude.ai connectors (see `ownerAccess`);
   * it goes into the process's environment as `JARVIS_OWNER_TICKET` and `end` runs when that process exits.
   */
  ownerTicket?: (bill: BillingContext | undefined) => { token: string; end: () => void } | undefined;
  /** Where a child of the turn redeems the owner ticket (`JARVIS_OWNER_API_URL`). A loopback URL, no secret. */
  ownerApiUrl?: string;
  /** One line to the activity log when an owner turn falls back from the host login to the bot's token (see `OWNER_FALLBACK_LINE`). */
  ownerFallbackLog?: (line: string) => void;
  /** Milliseconds now; the cooldown after a refused host login is measured on it. Default `Date.now`. */
  clock?: () => number;
  /**
   * Agent definitions passed as `--agents`, asked fresh each turn. Replaces
   * built-in agents of the same name, e.g. to pin Explore and Plan's models.
   */
  agents?: () => Record<string, Record<string, unknown>>;
};

/** A tool_result's content as text: a string, or the text parts of a block list. */
export const toolOutput = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  return content
    .map((p) => {
      const part = p as { type?: string; text?: unknown };
      if (part.type === "text" && typeof part.text === "string") return part.text;
      return `[${part.type ?? "part"}]`;
    })
    .join("\n");
};

/** Marks a turn an allowlisted bot posted on a person's behalf, so it is not mistaken for the person. */
export const VIA_BOT_MARK = "via bot";

/** `<@U1:Kai>`, or the bare `<@U1>` when no name was found. A reply tag is the bare form: the outbound formatter strips `:Name`. */
const taggedSpeaker = (id: string, name?: string): string => `<@${id}${name ? `:${name}` : ""}>`;

const speakerLabel = (m: PromptMessage, assistantName: string): string =>
  m.role === "assistant"
    ? assistantName
    : m.speakerId
      ? `${taggedSpeaker(m.speakerId, m.speakerName)}${m.viaBot ? ` (${VIA_BOT_MARK})` : ""}`
      : "User";

/**
 * Render the conversation window into a single print-mode prompt.
 *
 * The window ends with the user's newest turn; earlier turns are supplied as a
 * labelled transcript (speakers tagged by Slack id and name) so Claude Code has full
 * continuity and knows exactly who to address and tag.
 */
export const renderPrompt = (
  messages: readonly PromptMessage[],
  assistantName = "Assistant",
): string => {
  if (messages.length === 0) return "";

  const history = messages.slice(0, -1);
  const latest = messages[messages.length - 1]!;
  const from = latest.speakerId ? ` (from ${taggedSpeaker(latest.speakerId, latest.speakerName)}${latest.viaBot ? `, ${VIA_BOT_MARK}` : ""})` : "";

  if (history.length === 0) {
    return `Respond to this message${from}:\n${latest.content}`;
  }

  const transcript = history.map((m) => `${speakerLabel(m, assistantName)}: ${m.content}`).join("\n");
  return [
    "Recent conversation for context:",
    transcript,
    "",
    `Respond to this newest message${from}:`,
    latest.content,
  ].join("\n");
};

const truncate = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

/**
 * True for a Bash call that does nothing but run the react helper
 * (`.../bin/slack-react.sh <channel> <ts> <emoji>`), possibly chained with
 * `&&` / `;` / newlines. The model reacts to close a thread right after writing
 * its answer in the same message, so such a message's text is the answer, not
 * self-talk. Anything else (another tool, a chained real command, unreadable
 * input) is not a react call.
 */
export const isReactCall = (name: string, inputJson: string): boolean => {
  if (name !== "Bash") return false;
  let command: unknown;
  try {
    command = (JSON.parse(inputJson) as Record<string, unknown>).command;
  } catch {
    return false;
  }
  if (typeof command !== "string") return false;
  const segments = command
    .split(/&&|\|\||;|\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  return segments.length > 0 && segments.every((x) => /^(?:\w+=\S*\s+)*(?:bash\s+)?\S*slack-react\.sh(?:\s|$)/.test(x));
};

/** Built-in tools whose name alone says little: [emoji, plain-English step]. */
const TOOL_STEPS: Record<string, readonly [string, string]> = {
  Read: ["📖", "Reading a file"],
  Edit: ["✏️", "Editing a file"],
  MultiEdit: ["✏️", "Editing a file"],
  Write: ["✏️", "Editing a file"],
  NotebookEdit: ["✏️", "Editing a notebook"],
  Grep: ["🔎", "Searching the code"],
  Glob: ["🔎", "Looking for files"],
  WebFetch: ["🌐", "Fetching a page"],
  WebSearch: ["🌐", "Searching the web"],
};

/** `mcp__claude_ai_Slack__slack_read_thread` -> "Slack slack_read_thread". */
const mcpStep = (name: string): string => {
  const [, server = "", ...tool] = name.split("__");
  const label = [server.replace(/^claude_ai_/, ""), tool.join("__")].filter(Boolean).join(" ");
  return label || "a connected tool";
};

/** The model's own one-line description of a step, scrubbed for a channel. */
const describedStep = (input: Record<string, unknown>): string | undefined => {
  const d = input.description;
  return typeof d === "string" && d.trim() ? redactPaths(redactSecrets(d.trim().replace(/\s+/g, " "))) : undefined;
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Programs whose name says the step: [program, plain-English step]. */
const PROGRAM_STEPS: Record<string, string> = {
  git: "Running git",
  gh: "Using the GitHub CLI",
  curl: "Calling a URL",
  wget: "Calling a URL",
  grep: "Searching files",
  rg: "Searching files",
  find: "Searching files",
  fd: "Searching files",
  cat: "Reading a file",
  head: "Reading a file",
  tail: "Reading a file",
  ls: "Listing files",
  tsc: "Checking types",
};

const ENV_ASSIGNMENT = /^\w+=(?:"[^"]*"|'[^']*'|\S*)\s+/;
const SCRIPT_NAME = /^[\w.+-]{1,40}$/;

/**
 * Quoted text with its separators and spaces blanked to `_`, so a `;`, `|` or
 * newline inside a quoted value can never split the command and surface the
 * value's tail as a program, and a `# comment` is dropped to the end of its line.
 * Undefined when a quote is left open, or on a `$(...)`/backtick substitution
 * outside single quotes (`TOKEN="$(op read x)" gh`).
 */
const blankQuoted = (command: string): string | undefined => {
  let out = "";
  let quote = "";
  const chars = [...command];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? "";
    // A backslash escapes the next char everywhere but inside single quotes.
    if (ch === "\\" && quote !== "'") {
      // A backslash-newline joins the lines, as bash does; any other escape is blanked.
      if (chars[i + 1] !== "\n") out += `_${i + 1 < chars.length ? "_" : ""}`;
      i++;
    } else if (quote) {
      // Inside double quotes a substitution opens its own quoting: give up.
      if (quote === '"' && (ch === "`" || (ch === "$" && chars[i + 1] === "("))) return undefined;
      if (ch === quote) quote = "";
      out += ch === quote || !/[\s;&|]/.test(ch) ? ch : "_";
    } else {
      // An unquoted `$(...)` or backtick substitution runs its own words: give up.
      if (ch === "`" || (ch === "$" && chars[i + 1] === "(")) return undefined;
      // A `#` that starts a word (after a space or an operator such as `&`) comments out the rest of the line: drop it.
      if (ch === "#" && (i === 0 || /[\s;&|()<>]/.test(chars[i - 1] ?? ""))) {
        while (i + 1 < chars.length && chars[i + 1] !== "\n") i++;
        continue;
      }
      if (ch === "'" || ch === '"') quote = ch;
      out += ch;
    }
  }
  return quote ? undefined : out;
};

const WRAPPERS = ["bash", "sh", "zsh", "sudo", "env", "time", "nohup", "exec"];

/**
 * A plain-English label for a Bash call that came without a description, from
 * the PROGRAM it runs and never its arguments (those carry paths and secrets).
 * Skips `cd X &&`, env assignments and `bash`/`sudo`-style wrappers; a wrapper
 * with an option (`sudo -u bob`) gives up rather than guess which word is the
 * option's value. Quoted text never splits a segment, and an unclosed quote
 * gives up, as does any program word that is really an assignment, a brace
 * redirect or a comment. A script is named by its basename without extension,
 * `"$BOT_SLACK_CALL"` by its variable. Undefined when nothing sensible can be read.
 */
const bashStep = (command: string): string | undefined => {
  const blanked = blankQuoted(command);
  // An array assignment `a=(x y z)` and ANSI-C `$'...'` quoting are not modelled: give up.
  // Whitespace bash does not split on (a non-breaking space) would misplace a word: give up too.
  if (blanked === undefined || /=\(/.test(blanked) || blanked.includes("$'") || /[^\S \t\n]/.test(blanked)) {
    return undefined;
  }
  // A heredoc body is data, never commands: read only up to the end of the line that opens it.
  const heredoc = /<<(?!<)/.exec(blanked);
  const lineEnd = heredoc ? blanked.indexOf("\n", heredoc.index) : -1;
  const segments = (lineEnd >= 0 ? blanked.slice(0, lineEnd) : blanked)
    .replace(/>\|/g, ">")
    .split(/&&|\|\||;|\||\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  for (const segment of segments) {
    let rest = segment;
    while (ENV_ASSIGNMENT.test(rest)) rest = rest.replace(ENV_ASSIGNMENT, "");
    let [program = "", ...args] = rest.split(/\s+/);
    if (!program || program === "cd" || /^\w+=/.test(program)) continue;
    // `bash script.sh`, `sudo git ...`, `env A=1 git`: the program is the next word.
    while (WRAPPERS.includes(program) && args.length > 0) {
      if (args[0]?.startsWith("-")) return undefined;
      [program = "", ...args] = args;
      while (/^\w+=/.test(program) && args.length > 0) [program = "", ...args] = args;
    }
    // `>/x/y.log`, `2>err`, `&>out`: a redirect target is an argument, never the program.
    if (/^(?:\d*[<>]|&>)/.test(program)) return undefined;
    const variable = /^"?\$\{?(\w+)\}?"?$/.exec(program)?.[1];
    if (variable !== undefined) return /SLACK/i.test(variable) ? "Calling Slack" : undefined;
    // `a[0]=x`, `PATH+=:x`, `{fd}>x`, a trailing `env` assignment, a `#` comment: not a program.
    if (/[=()[\]{}]/.test(program) || program.startsWith("#")) return undefined;
    const name = program.replace(/^["']|["']$/g, "").split("/").pop() ?? "";
    const bare = name.replace(/\.(sh|bash|zsh|py|js|ts|rb)$/, "");
    if (bare in PROGRAM_STEPS) return PROGRAM_STEPS[bare];
    if (bare === "sed") return args.includes("-n") ? "Reading a file" : "Running sed";
    if (bare === "bun" || bare === "npm" || bare === "pnpm" || bare === "yarn") {
      const [sub = "", script = ""] = args;
      const target = sub === "run" || sub === "x" ? script : sub;
      if (target === "test") return "Running tests";
      if (target === "typecheck") return "Checking types";
      return `Running ${bare}`;
    }
    if (!SCRIPT_NAME.test(bare)) return undefined;
    return redactPaths(redactSecrets(`Running ${bare}`));
  }
  return undefined;
};

/** A memory write or read: the notes folder of the adapter, or the learnings API. */
const touchesMemory = (name: string, input: Record<string, unknown>): boolean =>
  name === "Bash"
    ? /\/api\/learnings\b/i.test(str(input.command))
    : /\/memory\//.test(str(input.file_path)) && ["Read", "Edit", "MultiEdit", "Write"].includes(name);

/** What a non-Bash step touched, for its status card: a path, a pattern or query, a url. Never the model's free text. */
const stepTarget = (name: string, input: Record<string, unknown>): string | undefined => {
  const pick = (...keys: string[]): string =>
    keys
      .map((k) => str(input[k]).trim())
      .filter(Boolean)
      .join(" ");
  const found =
    name === "Read" || name === "Edit" || name === "Write" || name === "NotebookEdit"
      ? pick("file_path", "notebook_path")
      : name === "Grep" || name === "Glob"
        ? pick("pattern", "path")
        : name === "WebFetch"
          ? pick("url")
          : name === "WebSearch"
            ? pick("query")
            : "";
  return found ? found.slice(0, 1000) : undefined;
};

/**
 * Turn a tool_use name + accumulated input JSON into a card: a title in the
 * shape `<Name>: <emoji> <what>` that says the step in plain English, and
 * `details` that says where the full record is (`log at: <file> - line <n>`,
 * the per-thread trace, when the sink reported one). The title never carries the command; the status card
 * shows it (and `target`, `detail`) after `scrubStatusText` - see domain/statusSteps.ts.
 *
 * Names: Run (Bash), Agent (background, the default), FAgent (foreground), WAgent (an Orca worker or
 * a Workflow agent), Memory, Skill, MCP, and Tool for every other built-in.
 *
 * `command` carries the Bash command in full: never in the title, but consumers
 * that match on what ran (the review command's progress lines, the stream's
 * grouping and hidden-action check) need the whole thing - a `gh pr review` can
 * sit past 200 chars, after a heredoc body.
 */
export const summarizeTool = (
  name: string,
  jsonStr: string,
  spot?: TraceSpot,
): { title: string; details?: string; command?: string; detail?: string; target?: string } => {
  let input: Record<string, unknown> = {};
  try {
    input = jsonStr ? (JSON.parse(jsonStr) as Record<string, unknown>) : {};
  } catch {
    // partial/invalid json - fall back to the name only
  }
  const described = describedStep(input);
  let label: string;
  const command = name === "Bash" && typeof input.command === "string" ? input.command : undefined;
  if (command !== undefined && runsOrcaWorkerStart(command)) {
    label = `WAgent: 👷 ${described ?? "Starting a worker agent"}`;
  } else if (touchesMemory(name, input)) {
    label = `Memory: 🧠 ${described ?? (name === "Read" ? "Reading a memory note" : "Updating memory")}`;
  } else if (name === "Bash") {
    label = `Run: 🏃 ${described ?? (command !== undefined ? bashStep(command) : undefined) ?? "Running a command"}`;
  } else if (name === "Agent" || name === "Task") {
    // Foreground (run_in_background: false) is an FAgent; background, the default, a plain Agent.
    label =
      input.run_in_background === false
        ? `FAgent: 🍴 ${described ?? "Running a foreground agent"}`
        : `Agent: 🧩 ${described ?? "Running a helper agent"}`;
  } else if (name === "Workflow") {
    label = `WAgent: 👷 ${described ?? "Running a workflow"}`;
  } else if (name === "Skill") {
    label = `Skill: 📘 ${str(input.skill).trim() || "Using a skill"}`;
  } else if (name.startsWith("mcp__")) {
    label = `MCP: 🔌 ${mcpStep(name)}`;
  } else {
    const [emoji, what] = TOOL_STEPS[name] ?? ["🔧", `Using ${name}`];
    label = `Tool: ${emoji} ${what}`;
  }
  const target = stepTarget(name, input);
  return {
    title: truncate(label, 200),
    ...(spot ? { details: `log at: ${spot.file} - line ${spot.line}` } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(described ? { detail: described } : {}),
    ...(target ? { target } : {}),
  };
};

type CliResult = { subtype?: string; is_error?: boolean; result?: string };

/** The usage fields of the CLI's final `result` line (verified against it). */
type ResultUsage = {
  total_cost_usd?: number;
  duration_ms?: number;
  num_turns?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  modelUsage?: Record<string, unknown>;
};

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * What the thread is told when a run ended with background work still going.
 * Names each task so whoever asked knows what to have picked back up.
 */
export const backgroundCutOffNotice = (tasks: readonly string[]): string => {
  const names = tasks.map((t) => `\`${t.replace(/\s+/g, " ").slice(0, 80)}\``).join(", ");
  const what = tasks.length === 1 ? "a background job was" : `${tasks.length} background jobs were`;
  return `_heads up: my run ended while ${what} still going, so it stopped before finishing: ${names}. ask me to pick it up again_`;
};

/**
 * The `modelUsage` key that names the model the turn was asked to run on: the
 * requested id exactly, else the key containing the requested alias
 * (`sonnet` -> `claude-sonnet-5-5`), else the first key. `modelUsage` can list
 * a subagent's model (a plan agent on opus) or an older model of a resumed
 * thread first, so its order says nothing about what the turn ran on, and
 * token counts would stick to the old model after a switch.
 */
const modelKeyOf = (keys: readonly string[], requested?: string): string => {
  const want = requested?.trim().toLowerCase();
  const hit = want ? keys.find((k) => k.toLowerCase() === want) ?? keys.find((k) => k.toLowerCase().includes(want)) : undefined;
  return hit ?? keys[0] ?? "";
};

/**
 * What a finished run consumed, or undefined when the line carries no usage at
 * all. The model name comes from `modelUsage`: the key of the model the turn
 * was asked for (`requested`, the `--model` value), the first key when that is
 * not given or matches none.
 */
export const usageOf = (result: Record<string, unknown>, requested?: string): LlmUsage | undefined => {
  const r = result as ResultUsage;
  if (!r.usage && r.total_cost_usd === undefined) return undefined;
  const u = r.usage ?? {};
  return {
    model: modelKeyOf(Object.keys(r.modelUsage ?? {}), requested),
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
    costUsd: num(r.total_cost_usd),
    durationMs: num(r.duration_ms),
    ...(num(r.num_turns) > 0 ? { calls: num(r.num_turns) } : {}),
  };
};

/** Whose credential paid for a run. */
type OwnerTicket = { token: string; end: () => void };

/**
 * The owner ticket for this run, or undefined. Only a full-access turn, on the bot's own credential, started by the owner's own
 * message (the config's call decides that from the bot's record): a preset host-login run has its own
 * credential already, and a restricted turn has nothing to gain from every connector loading.
 */
const ownerTicketFor = (config: ClaudeCliConfig, bill: BillingContext | undefined, policy: ToolPolicy | undefined, useHostLogin?: boolean): OwnerTicket | undefined =>
  useHostLogin || !skipsPermissions(config, policy) ? undefined : config.ownerTicket?.(bill);

/** How long a run may linger after the model ended its turn before the turn settles without it. */
export const RESULT_GRACE_MS = 60_000;

/** How long an owner turn skips the host login after it was refused, so each turn does not pay a failed spawn. */
export const OWNER_FALLBACK_COOLDOWN_MS = 10 * 60_000;

/** The activity line written when the host login was refused and the turn went on with the bot's token. */
export const OWNER_FALLBACK_LINE = "owner ticket: host login refused, fell back to the bot token";

/** The CLI's refusal to reuse a `--session-id` whose transcript exists (the retry then resumes it instead). */
const SESSION_IN_USE = /already in use/i;

/** The turn's policy with the owner-access denials added. */
const withOwnerDenials = (policy?: ToolPolicy): ToolPolicy => ({
  skipPermissions: policy?.skipPermissions ?? true,
  ...policy,
  disallowedTools: [...new Set([...(policy?.disallowedTools ?? []), SLACK_CONNECTOR_SERVER])],
});

export const payerOf = (useHostLogin?: boolean): UsagePayer => (useHostLogin ? "host" : "bot");

/**
 * The model a turn is asked to run on: the policy's (role, channel, task), else the dashboard default, else the adapter's.
 * Called once per run: `--model` and the usage record take this one value, so a save mid-run cannot make them disagree.
 */
const requestedModel = (config: ClaudeCliConfig, policy?: ToolPolicy): string | undefined =>
  policy?.model ?? (config.modelOverride?.()?.trim() || undefined) ?? config.model;

/** What one spawn runs on: `--model`, and the alias variables laid over the turn's own when it is not the first try. */
type RunModel = { readonly model: string | undefined; readonly env?: Readonly<Record<string, string | undefined>>; readonly asked?: string };

/** The setting read once, its alias resolved by the catalog. `asked` is set only when the catalog chose the id: an outright id is never swapped. */
const runModelOf = (config: ClaudeCliConfig, policy?: ToolPolicy): RunModel => {
  const asked = requestedModel(config, policy);
  const model = asked && config.models ? config.models.resolve(asked) : asked;
  return model !== asked && asked ? { model, asked } : { model };
};

/** The API has no such model for this login: the CLI's structured 404 (`terminal_reason: api_error`), never its text. */
const isRefusedModel = (result: Record<string, unknown> | undefined): boolean =>
  result?.is_error === true && result.api_error_status === 404 && result.terminal_reason === "api_error";

const buildArgs = (
  config: ClaudeCliConfig,
  stream: boolean,
  model: string | undefined,
  policy?: ToolPolicy,
  session?: LlmSession,
): string[] => {
  const args = stream
    ? ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]
    : ["-p", "--output-format", "json"];
  // A policy may name its own model - a cheaper one for roles whose chat does
  // not warrant the expensive default. Resolved by the caller (`requestedModel`).
  if (model) args.push("--model", model);
  if (policy?.effort) args.push("--effort", policy.effort);
  const agents = config.agents?.();
  if (agents && Object.keys(agents).length > 0) args.push("--agents", JSON.stringify(agents));
  // A thread keeps one CLI session alive across turns: claim the id on the
  // first call, resume it on every later one, and the model keeps its context.
  if (session) args.push(session.resume ? "--resume" : "--session-id", session.id);
  if (session?.name) args.push("--name", session.name);

  // A per-call policy overrides the adapter default. skipPermissions -> full
  // access; otherwise sandbox with an explicit allow/deny tool list.
  const skip = skipsPermissions(config, policy);
  if (skip) {
    args.push("--dangerously-skip-permissions");
  } else {
    // `dontAsk` refuses whatever is not on the allow-list straight away. A turn
    // has no one to answer a prompt, so the alternative to a refusal is a hang.
    args.push("--permission-mode", "dontAsk");
    if (policy?.allowedTools && policy.allowedTools.length > 0) {
      args.push("--allowedTools", ...policy.allowedTools);
    }
  }
  // Denials apply either way. `--disallowedTools` is honoured alongside
  // `--dangerously-skip-permissions` (verified), so a full-access role can still
  // be kept off a tool that is wrong for it rather than merely asked not to.
  if (policy?.disallowedTools && policy.disallowedTools.length > 0) {
    args.push("--disallowedTools", ...policy.disallowedTools);
  }
  return args;
};

/** A per-call policy overrides the adapter default. */
const skipsPermissions = (config: ClaudeCliConfig, policy?: ToolPolicy): boolean => (policy ? policy.skipPermissions : config.skipPermissions !== false);

/** Which wrapper THIS turn gets: the one decision spawnClaude and containerReady both follow. */
const sandboxFor = (config: ClaudeCliConfig, policy: ToolPolicy | undefined, useHostLogin: boolean | undefined) =>
  turnSandboxFor({
    mode: config.container ? "container" : config.seatbelt ? "seatbelt" : "off",
    seatbelt: !!config.seatbelt,
    fullAccess: skipsPermissions(config, policy),
    hostLogin: !!useHostLogin,
  });

/**
 * TURN_SANDBOX=container: the broker must be up before a turn that really gets a container is spawned (rejects, so that turn fails
 * closed, when it cannot be). A turn with no box (the owner's, a host-login command) never touches the broker: an outage must not fail it.
 */
const containerReady = async (config: ClaudeCliConfig, policy: ToolPolicy | undefined, useHostLogin: boolean | undefined): Promise<void> => {
  if (config.container && sandboxFor(config, policy, useHostLogin) === "container" && !config.container.runtime.brokerUrl()) await config.container.runtime.ensure();
};

const spawnClaude = (
  config: ClaudeCliConfig,
  args: string[],
  prompt: string,
  policy?: ToolPolicy,
  useHostLogin?: boolean,
  signal?: AbortSignal,
  runTicket?: string,
  session?: LlmSession,
  extraEnv: Record<string, string | undefined> = {},
  bill?: BillingContext,
  ownerTicket?: OwnerTicket,
) => {
  const slackTicket = config.slackTicket?.(bill, runTicket);
  // The claude.ai Slack connector acts as the human who authorised it: never in an owner turn, whatever else the connectors hold.
  const turnPolicy = ownerTicket ? withOwnerDenials(policy) : policy;
  const sandbox = sandboxFor(config, policy, useHostLogin);
  if (policy?.requireContainer && (sandbox !== "container" || !config.container)) {
    // The owner's playground: never fall back to the host as if contained.
    slackTicket?.end();
    ownerTicket?.end();
    throw new Error("playground turn refused: it must run in the container sandbox and this spawn would not (TURN_SANDBOX is not container, or a host-login spawn)");
  }
  const box = sandbox === "container" ? config.container : undefined;
  const claudeCmd = [
    config.binPath ?? "claude",
    ...args,
    // Chat turns only.
    // In the container the hook runs with the image's own bun, on the bot's bin/ mounted read-only.
    ...(bill?.kind === "chat" ? (box ? agentGuardArgs("bun", join(box.checkout, "bin", "agent-guard-hook.ts")) : agentGuardArgs()) : []),
    ...(ownerTicket ? ["--disallowedTools", SLACK_CONNECTOR_SERVER] : []),
    // No MCP server in a container: a stdio one is a host process, a remote one needs the internet (follow-up: brokered MCP).
    ...(box ? ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'] : connectorArgs(config, turnPolicy, useHostLogin, !!ownerTicket)),
  ];
  // The environment the turn would have had: in the container only an allow-list of it crosses.
  const turnEnvFull: Record<string, string | undefined> = {
    ...hostLoginEnv(useHostLogin, config.envPassthrough, !!ownerTicket),
    // A ticket is never borrowed from the parent (a turn, or a shell that inherited one): the spawn holds only what it is given below (bug #108).
    ...clearedTicketEnv(),
    ...autocompactWindowEnv(config.autocompactTokens),
    ...extraEnv,
    // A turn's proxy standing is its ticket (and its role), never a bare session: the wrapper must not mint one.
    ...(config.seatbelt ? { JARVIS_CLAUDE_BIN: config.binPath ?? "claude", SEATBELT_NO_SESSION: "1" } : {}),
    // What the `mcp` code-mode CLI needs to hold a call to the turn's role (full access, disallowed servers).
    ...turnMcpEnv({ skipPermissions: skipsPermissions(config, policy), disallowedTools: turnPolicy?.disallowedTools }),
    // undefined removes one a caller's env set: the owner and Slack tickets (and the owner URL) come only from this spawn
    JARVIS_OWNER_TICKET: ownerTicket?.token,
    JARVIS_OWNER_API_URL: ownerTicket ? config.ownerApiUrl : undefined,
    ...(runTicket ? { JARVIS_RUN_TICKET: runTicket } : {}),
    JARVIS_SLACK_TICKET: slackTicket?.token,
    BOT_SESSION_ID: session?.id,
  };
  let cmd: string[] = config.seatbelt && sandbox === "seatbelt" ? [config.seatbelt.wrapper, ...claudeCmd.slice(1)] : claudeCmd;
  let spawnEnv: Record<string, string | undefined> = turnEnvFull;
  let containerName: string | undefined;
  if (box) {
    const brokerUrl = box.runtime.brokerUrl();
    const cwd = policy?.cwd ?? config.cwd;
    if (!brokerUrl) throw new Error("container sandbox unavailable: the broker is not up");
    if (!cwd) throw new Error("container sandbox: the turn has no working folder to mount");
    const worktree = worktreeOf(cwd, box.checkout);
    const key = safeStateKey(session?.id);
    const featuresDir = box.runtime.featuresPageDir(box.checkout);
    containerName = `${TURN_NAME_PREFIX}${crypto.randomUUID()}`;
    const { env, inheritEnv } = containerTurnEnv({ host: turnEnvFull, brokerUrl, checkout: box.checkout, ...(worktree ? { worktree } : {}) });
    const ctx = { home: box.home, checkout: box.checkout, stateRoot: box.stateRoot };
    cmd = [
      box.bin,
      ...containerRunArgs(
        {
          bin: box.bin,
          image: box.runtime.image(),
          name: containerName,
          network: box.network,
          cpus: box.cpus,
          memory: box.memory,
          workdir: cwd,
          mounts: turnMounts({ cwd, checkout: box.checkout, ...(key ? { stateDir: box.runtime.stateDirFor(key) } : {}), ...(featuresDir ? { featuresDir } : {}), ...(worktree ? { worktree } : {}) }),
          env,
          inheritEnv,
          command: ["claude", ...claudeCmd.slice(1)],
        },
        ctx,
      ),
    ];
    // The `container` client itself holds only what it must pass on: the login and the tickets, by name, never on its command line.
    spawnEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG,
      ...Object.fromEntries(inheritEnv.map((n) => [n, turnEnvFull[n]])),
    };
  }
  const proc = Bun.spawn({
    // Sandboxed: the wrapper takes the real claude from JARVIS_CLAUDE_BIN and the login from the env or its token file.
    cmd,
    stdin: Buffer.from(prompt),
    stdout: "pipe",
    stderr: "pipe",
    // Its own process group, so a stop reaches every process the turn started (`killTree.ts`, bug #60).
    detached: true,
    // a container turn's folder is mounted, the client itself runs where the bot does
    cwd: box ? undefined : policy?.cwd ?? config.cwd,
    // The environment is the bot's MINUS its secrets (`hostLoginEnv`): the turn's
    // Bash tool is driven by a model that reads untrusted text, so a token in
    // here is one curl from leaving. Slack goes through the ticket below instead.
    // The session id lets a turn recognise its own process: a long turn that
    // lists processes otherwise finds `claude -p --resume <id>` working in its
    // repo and reports itself as a second writer. A one-shot run has no
    // session, and an inherited id from a parent turn must not leak into it.
env: spawnEnv,
  });
  trackGroup(proc);
  // A pipe a stray descendant still holds never reaches EOF: after a stop the turn lets go of its streams instead of
  // waiting for that process to finish by itself.
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  // Killing the `container run` client leaves its VM running (measured): a stop also stops the VM by name.
  const stopTurn = (): void => {
    stopProcess(proc);
    setTimeout(release, PIPE_RELEASE_MS).unref?.();
    if (box && containerName) void box.runtime.killTurn(containerName);
  };
  // Stopping kills the whole TREE, not just the CLI: the model's shell commands
  // are its children, and a turn wedged inside one of them ignores a signal to
  // the parent entirely. SIGTERM first so the session file is flushed, SIGKILL
  // after a grace period for anything still standing.
  if (signal) {
    const stop = stopTurn;
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  }
  // The time limit goes the same way, not through Bun's own spawn timeout:
  // that one sends a single SIGTERM to the CLI, and a CLI stuck inside a tool
  // call shrugs it off. A background investigate ran on like that for over an
  // hour, never settled, and never told its thread anything.
  const limit = setTimeout(stopTurn, policy?.timeoutMs ?? config.timeoutMs ?? 120_000);
  limit.unref?.();
  void proc.exited.then(() => clearTimeout(limit));
  // A CLI that dies on its own (a SIGTERM from outside, a crash) leaves a background process holding its pipes: the
  // read never reaches EOF and the turn never settles. Whatever ended it, the pipes are let go of shortly after.
  void proc.exited.then(() => setTimeout(release, PIPE_RELEASE_MS).unref?.());
  // The Slack ticket belongs to this process alone.
  if (slackTicket) void proc.exited.then(() => slackTicket.end());
  if (ownerTicket) void proc.exited.then(() => ownerTicket.end());
  return { proc, stdout: releasable(proc.stdout, released), stderr: releasable(proc.stderr, released), stop: stopTurn };
};

/** The PreToolUse hook that refuses a foreground Agent call doing a writer's, PR's or CI's work (`domain/agentGuard.ts`). */
const AGENT_GUARD_SCRIPT = join(import.meta.dir, "..", "..", "..", "bin", "agent-guard-hook.ts");

/** `--settings` for a turn: the agent guard, as a command the CLI runs with this process's own bun. */
export const agentGuardArgs = (bun: string = process.execPath, script: string = AGENT_GUARD_SCRIPT): string[] => [
  "--settings",
  agentGuardSettings(`${JSON.stringify(bun)} ${JSON.stringify(script)}`),
];

const LAZY_PROXY_SCRIPT = join(import.meta.dir, "..", "..", "..", "bin", "mcp-lazy-proxy.ts");

const claudeJsonReaders = new Map<string, () => unknown>();

/**
 * Keeps unauthenticated MCP servers out of a bot turn (see
 * `UNAUTHENTICATED_MCP_SERVERS`) and every server the role's `disallowedTools`
 * names whole. Every other configured server is passed explicitly under
 * `--strict-mcp-config`, which is what drops the rest; each stdio one runs behind
 * the lazy proxy, so it only starts when a tool of it is called. A
 * host-login spawn is left alone: its commands (read, ticket, note, close) use
 * the account's connectors. An OWNER-ACCESS spawn gets the same servers behind the
 * lazy proxy but WITHOUT `--strict-mcp-config`: strict mode drops the claude.ai
 * connectors (measured 2.1.285), which is the whole point of that spawn, and the
 * unauthenticated servers are stubbed instead of dropped (`UNAUTHENTICATED_STUB`).
 * Goes last because `--mcp-config` is variadic and the flag after it ends the list.
 */
const connectorArgs = (config: ClaudeCliConfig, policy?: ToolPolicy, useHostLogin?: boolean, ownerAccess?: boolean): string[] => {
  if (useHostLogin) return [];
  const key = config.claudeJsonPath ?? "";
  let read = claudeJsonReaders.get(key);
  if (!read) {
    read = createClaudeJsonReader(config.claudeJsonPath);
    claudeJsonReaders.set(key, read);
  }
  const json = mcpConfigFor(read(), policy?.cwd ?? config.cwd, undefined, {
    lazy: {
      runtime: process.execPath,
      script: LAZY_PROXY_SCRIPT,
      cacheDir: config.mcpSchemaCacheDir ?? DEFAULT_MCP_SCHEMA_CACHE_DIR,
    },
    disallowedTools: policy?.disallowedTools,
    ...(ownerAccess ? { stubDenied: true } : {}),
  });
  if (!json) return [];
  return ownerAccess ? ["--mcp-config", json] : ["--mcp-config", json, "--strict-mcp-config"];
};

/**
 * The environment the CLI is spawned with: the bot's, without its secrets
 * (`scrubSecretEnv`), apart from the CLI's own login and whatever
 * `TURN_ENV_PASSTHROUGH` names.
 *
 * `useHostLogin` REMOVES the token rather than merely omitting it: the bot's own
 * credential is in `process.env`, so leaving it there would win and the run
 * would once again have no connectors. The same goes for an inherited
 * `ENABLE_CLAUDEAI_MCP_SERVERS=false`. An owner-access spawn (`ownerAccess`) is
 * treated the same way: it runs on the host login, so its claude.ai connectors load.
 */
const hostLoginEnv = (
  useHostLogin?: boolean,
  passthrough: readonly string[] = [],
  ownerAccess?: boolean,
): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = {
    ...scrubSecretEnv(process.env, new Set(passthrough)).env,
    IS_SANDBOX: "1",
  };
  if (useHostLogin || ownerAccess) {
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    // a parent that is itself a bot turn carries the connector switch-off; drop it too
    delete env.ENABLE_CLAUDEAI_MCP_SERVERS;
    return env;
  }
  // The account's claude.ai connectors are never wanted in a bot turn.
  Object.assign(env, NO_CLAUDEAI_CONNECTORS_ENV);
  return env;
};

/** How far below its window the CLI (2.1.x) starts an auto-compaction; read from its bundle and checked against a real session. */
const AUTOCOMPACT_BUFFER_TOKENS = 13_000;
/** The CLI accepts a compaction window between these (it caps the value at the model's own window). */
const AUTOCOMPACT_WINDOW_MIN = 100_000;
const AUTOCOMPACT_WINDOW_MAX = 1_000_000;

/**
 * The env that makes a session auto-compact once it holds about `tokens`. The CLI takes a window, not a threshold
 * (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`), and compacts `AUTOCOMPACT_BUFFER_TOKENS` below it. For 0 or unset the variable is removed (undefined), so an inherited one never reaches the turn: the CLI's default.
 */
export const autocompactWindowEnv = (tokens: number | undefined): Record<string, string | undefined> => {
  if (!tokens || tokens <= 0) return { CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined };
  const window = Math.min(AUTOCOMPACT_WINDOW_MAX, Math.max(AUTOCOMPACT_WINDOW_MIN, Math.round(tokens) + AUTOCOMPACT_BUFFER_TOKENS));
  return { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) };
};

/** A result the CLI itself marks as a 401 - the one structured sign of a refused token. */
const isRefusedResult = (r: Record<string, unknown> | undefined): boolean =>
  r?.is_error === true && r.api_error_status === 401;

export const createClaudeCliLlm = (config: ClaudeCliConfig = {}): LlmPort => {
  const now = config.clock ?? Date.now;
  // Until when owner turns skip the host login (it was refused). In memory: a restart tries it again.
  let hostLoginRefusedUntil = 0;

  /** The owner ticket for a run, unless the host login was refused moments ago. */
  const ticketFor = (bill: BillingContext | undefined, policy: ToolPolicy | undefined, useHostLogin?: boolean): OwnerTicket | undefined =>
    now() < hostLoginRefusedUntil ? undefined : ownerTicketFor(config, bill, policy, useHostLogin);

  /** An owner spawn was refused (its ticket ended with the process): remember it for a while and say so once. */
  const hostLoginRefused = (): void => {
    hostLoginRefusedUntil = now() + OWNER_FALLBACK_COOLDOWN_MS;
    try {
      config.ownerFallbackLog?.(OWNER_FALLBACK_LINE);
    } catch {
      // a log line is never worth the answer
    }
  };

  // Whatever goes wrong asking for it, the turn still runs - without it, and saying so: an inherited
  // handle from the pane that launched the bot is removed, never borrowed.
  const turnEnv = async (): Promise<Record<string, string | undefined>> => {
    try {
      return config.turnEnv ? await config.turnEnv() : {};
    } catch {
      return { ORCA_TERMINAL_HANDLE: undefined, ORCA_TERMINAL_STATUS: "unavailable: the turn environment could not be built; use the Agent tool instead of `orca orchestration`" };
    }
  };

  const report = (
    result: Record<string, unknown>,
    useHostLogin: boolean | undefined,
    bill: LlmCompleteParams["bill"],
    requested?: string,
  ): void => {
    if (!config.onUsage) return;
    const usage = usageOf(result, requested);
    if (!usage) return;
    // Accounting must never be able to take a turn down with it.
    try {
      config.onUsage(usage, payerOf(useHostLogin), bill);
    } catch {
      // nothing here is worth the answer
    }
  };

  /** Hand the caller its run's usage; like accounting, never at the turn's expense. */
  const tell = (onUsage: LlmCompleteParams["onUsage"], usage: LlmUsage | undefined): void => {
    if (!onUsage || !usage) return;
    try {
      onUsage(usage);
    } catch {
      // the caller's problem, not the run's
    }
  };

  /** Hand the caller the live background list; its failure is never the run's. */
  const tellTasks = (cb: LlmCompleteParams["onBackgroundTasks"], tasks: readonly string[]): void => {
    try {
      cb?.(tasks);
    } catch {
      // the caller's problem, not the run's
    }
  };

  /** The run to try when `from` was refused, or undefined: nothing to fall back on, or this was the fallback. */
  const afterRefusal = (from: RunModel): RunModel | undefined => {
    const next = from.asked ? config.models?.fallback(from.asked) : undefined;
    if (!next || next.model === from.model) return undefined;
    try {
      config.models?.onRefused?.(`model ${from.model} was refused, the turn ran on ${next.model} instead`);
    } catch {
      // a log line is never worth the answer
    }
    return { model: next.model, env: next.env };
  };

  const completeOneShot = async (params: LlmCompleteParams, asOwner = true, run: RunModel = runModelOf(config, params.policy)): Promise<string> => {
    const { system, messages, assistantName, policy, session, useHostLogin, signal, runTicket, bill, onUsage, env } = params;
    const ownerTicket = asOwner ? ticketFor(bill, policy, useHostLogin) : undefined;
    await containerReady(config, policy, useHostLogin);
    const requested = run.model;
    const { proc, stdout: procOut, stderr: procErr } = spawnClaude(config, [...buildArgs(config, false, requested, policy, session), "--append-system-prompt", system], renderPrompt(messages, assistantName), policy, useHostLogin, signal, runTicket, session, { ...(await turnEnv()), ...run.env, ...env }, bill, ownerTicket);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(procOut).text(),
      new Response(procErr).text(),
      proc.exited,
    ]);
    // A refused token can arrive on a failing exit, so its structured 401 is read first.
    let refused = false;
    let modelRefused = false;
    try {
      const result = JSON.parse(stdout) as Record<string, unknown>;
      refused = isRefusedResult(result);
      modelRefused = isRefusedModel(result);
    } catch {
      // not json: not a refusal either
    }
    /** The same request again; the refused run may have left the transcript behind, so a session id in use is resumed. */
    const again = async (owner: boolean, next: RunModel): Promise<string> => {
      try {
        return await completeOneShot(params, owner, next);
      } catch (err) {
        if (session && !session.resume && SESSION_IN_USE.test(cliRefusalText(err))) {
          return completeOneShot({ ...params, session: { ...session, resume: true } }, owner, next);
        }
        throw err;
      }
    };
    if (refused) {
      if (!ownerTicket) throw claudeAuthError();
      // The host login lapsed: nothing was said yet, so run the request again on the bot's token, without connectors.
      hostLoginRefused();
      return again(false, run);
    }
    const next = modelRefused ? afterRefusal(run) : undefined;
    if (next) return again(asOwner, next);
    if (exitCode !== 0) {
      throw cliExitError({ exitCode, stderr, stdout });
    }
    let parsed: CliResult;
    try {
      parsed = JSON.parse(stdout) as CliResult;
    } catch {
      throw new Error(`claude CLI returned non-JSON output: ${stdout.slice(0, 500)}`);
    }
    report(parsed as Record<string, unknown>, useHostLogin || !!ownerTicket, bill, requested);
    tell(onUsage, usageOf(parsed as Record<string, unknown>, requested));
    if (parsed.is_error || parsed.subtype !== "success") {
      throw new Error(`claude CLI error (${parsed.subtype ?? "unknown"}): ${parsed.result ?? ""}`);
    }
    return (parsed.result ?? "").trim();
  };

  /**
   * Run the CLI in stream-json mode and read it to the end. Shared by `stream`
   * and by `complete` when tool calls are being traced: the one-shot json
   * output carries only the final answer, so a run made that way left no
   * record of what it ran.
   */
  const runStreamingOnce = async ({ system, messages, assistantName, policy, session, useHostLogin, signal, runTicket, bill, onUsage, onBackgroundTasks, onBackgroundCutOff, onBashCommand, env }: LlmCompleteParams, sink: LlmStreamSink, asOwner: boolean, run: RunModel) => {
    const ownerTicket = asOwner ? ticketFor(bill, policy, useHostLogin) : undefined;
    await containerReady(config, policy, useHostLogin);
    const requested = run.model;
    const { proc, stdout: procOut, stderr: procErr, stop: stopTurn } = spawnClaude(config, [...buildArgs(config, true, requested, policy, session), "--append-system-prompt", system], renderPrompt(messages, assistantName), policy, useHostLogin, signal, runTicket, session, { ...(await turnEnv()), ...run.env, ...env }, bill, ownerTicket);
    const stderrPromise = new Response(procErr).text();

    /**
     * Emit to the caller without ever letting it break the read loop.
     *
     * The sink posts to Slack, and Slack fails - `msg_too_long` alone shows up
     * dozens of times in the log. A throw from here used to escape the loop
     * below, which abandoned the child's stdout. A pipe nobody drains fills
     * after ~64KB and the CLI blocks writing to it FOREVER: 0% CPU, no
     * children, alive. That is what a wedged turn looked like in production,
     * and it ignored SIGTERM. Reporting a hiccup is never worth a stuck turn.
     */
    // Did the caller get anything it could show (text, a tool card)? A run refused before that can be run again.
    let visible = false;
    const emit = (ev: Parameters<LlmStreamSink>[0]): void => {
      if (ev.type !== "usage") visible = true;
      try {
        const r = sink(ev) as unknown;
        if (r && typeof (r as Promise<void>).catch === "function") (r as Promise<void>).catch(ignoreQuietly("llm stream sink"));
      } catch {
        // the transport's problem, not the run's
      }
    };

    // The full record, for the thread's debug log. Like `emit`, a logger that
    // throws must never cost the run its stdout.
    const trace = (t: ToolTrace): TraceSpot | undefined => {
      if (!config.onToolTrace) return undefined;
      try {
        return config.onToolTrace(t, bill) || undefined;
      } catch {
        // a debug log is never worth the answer
        return undefined;
      }
    };

    // index -> in-flight tool_use block; id -> resolved card, replayed on the result.
    const toolByIndex = new Map<number, { id: string; name: string; json: string }>();
    const cardById = new Map<string, { title: string; command?: string; detail?: string; target?: string }>();
    let finalText = "";
    let lastResult = "";
    let streamedText = "";
    // Text the model writes in a message that goes on to call a tool is it
    // talking to itself ("Partial work exists. Resume the agent."), not the
    // answer - and it went straight into the Slack thread. So a message's text
    // is held until the message ends, sent if it ended the turn, and dropped
    // if a tool call followed. `held` keeps the last dropped piece, in case the
    // turn then ends with nothing to say: an answer written before a closing
    // tool call is still the answer.
    //
    // One tool call does not make the text self-talk: a message whose only
    // calls are `slack-react.sh` (the closing 🔥 on the thread) wrote the
    // ANSWER and then reacted. The command arrives through input_json_delta,
    // after the block started, so that is decided when the message ends.
    let pending: string[] = [];
    let held = "";
    // Text set aside at the first tool_use of the message, decided at its end.
    let candidate: string[] = [];
    // The tool calls of the message in flight (the json fills in as it streams).
    let messageTools: { name: string; json: string }[] = [];
    // Answers streamed because they preceded a react call. The result event
    // carries only the last round's text, so these are added back to the
    // finished text below.
    const reactAnswers: string[] = [];
    const streamOut = (parts: string[]): string => {
      const text = parts.join("");
      if (!text.trim()) return "";
      for (const d of parts) emit({ type: "text", delta: d });
      streamedText += text;
      held = "";
      return text;
    };
    const flush = (): void => {
      streamOut(pending);
      pending = [];
    };
    // The message ended on a tool call: its text is the answer when every call
    // was a react, self-talk otherwise.
    const settleToolMessage = (): void => {
      const parts = [...candidate, ...pending];
      candidate = [];
      pending = [];
      const calls = messageTools;
      messageTools = [];
      if (calls.length > 0 && calls.every((t) => isReactCall(t.name, t.json))) {
        const text = streamOut(parts);
        if (text) reactAnswers.push(text);
        return;
      }
      const text = parts.join("");
      if (text.trim()) held = text;
    };
    let resultEvent: Record<string, unknown> | undefined;
    // The CLI tags the synthetic assistant message of a refused token.
    let authRejected = false;
    // The background tasks the CLI says are still running, as of its latest
    // `background_tasks_changed`. Whatever is left here when the process exits
    // was killed with it.
    let backgroundTasks: string[] = [];

    // The model ended its turn but the process lives on (a resumed background agent keeps it running). After the grace
    // the turn settles: the CLI is stopped and whatever it still lists is reported as cut off, so the answer, the thread
    // queue and the inbox row are not held by it. Rounds within the grace keep their text.
    const graceMs = config.resultGraceMs ?? RESULT_GRACE_MS;
    let settledEarly = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let settleNow!: () => void;
    const settleSignal = new Promise<void>((resolve) => (settleNow = resolve));
    const disarmSettle = (): void => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = undefined;
    };
    const armSettle = (): void => {
      disarmSettle();
      settleTimer = setTimeout(() => {
        settledEarly = true;
        stopTurn();
        settleNow();
      }, graceMs);
      settleTimer.unref?.();
    };

    const handleEvent = (e: Record<string, unknown>): void => {
      if (e.type === "assistant" && e.error === "authentication_failed") authRejected = true;
      if (e.type === "stream_event") {
        const ev = (e.event ?? {}) as Record<string, unknown>;
        const index = ev.index as number | undefined;
        if (ev.type === "content_block_start") {
          const block = (ev.content_block ?? {}) as Record<string, unknown>;
          const sofar = streamedText + pending.join("");
          if (block.type === "text" && sofar.trim() && !sofar.endsWith("\n\n")) {
            // A fresh text block is a new paragraph: the model wrote it after a
            // tool call, not mid-sentence. Without this the deltas run together
            // and the message reads as one mangled line.
            pending.push(sofar.endsWith("\n") ? "\n" : "\n\n");
          }
          if (block.type === "tool_use") {
            candidate.push(...pending);
            pending = [];
          }
          if (block.type === "tool_use" && typeof index === "number") {
            const tb = {
              id: (block.id as string) ?? `t${index}`,
              name: (block.name as string) ?? "tool",
              json: "",
            };
            toolByIndex.set(index, tb);
            messageTools.push(tb);
          }
        } else if (ev.type === "content_block_delta") {
          const delta = (ev.delta ?? {}) as Record<string, unknown>;
          if (delta.type === "text_delta" && typeof delta.text === "string") {
            pending.push(delta.text);
          } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && typeof index === "number") {
            const tb = toolByIndex.get(index);
            if (tb) tb.json += delta.partial_json;
          }
        } else if (ev.type === "message_delta") {
          const stop = ((ev.delta ?? {}) as Record<string, unknown>).stop_reason;
          if (stop === "tool_use") settleToolMessage();
          else if (typeof stop === "string") flush();
        } else if (ev.type === "message_start") {
          candidate = [];
          messageTools = [];
        } else if (ev.type === "message_stop") {
          flush();
        } else if (ev.type === "content_block_stop" && typeof index === "number") {
          const tb = toolByIndex.get(index);
          const spot = tb ? trace({ kind: "call", id: tb.id, name: tb.name, input: tb.json }) : undefined;
          if (tb?.name === "Bash" && onBashCommand) {
            try {
              const command = (JSON.parse(tb.json) as Record<string, unknown>).command;
              if (typeof command === "string") onBashCommand(command);
            } catch {
              // unreadable input or a throwing observer: the run goes on
            }
          }
          if (tb && !isNoiseTool(tb.name)) {
            const { title, details, command, detail, target } = summarizeTool(tb.name, tb.json, spot);
            cardById.set(tb.id, { title, command, detail, target });
            emit({
              type: "tool",
              id: tb.id,
              title,
              details,
              command,
              ...(detail ? { detail } : {}),
              ...(target ? { target } : {}),
              status: "in_progress",
            });
          }
        }
      } else if (e.type === "assistant" && typeof e.parent_tool_use_id === "string") {
        // A subagent's own steps arrive whole rather than as stream deltas.
        // The main agent's come through `stream_event` above, so only these.
        const content = ((e.message as Record<string, unknown>)?.content ?? []) as Record<string, unknown>[];
        for (const c of content) {
          if (c.type === "tool_use" && typeof c.id === "string") {
            trace({
              kind: "call",
              id: c.id,
              name: typeof c.name === "string" ? c.name : "tool",
              input: JSON.stringify(c.input ?? {}),
              parent: e.parent_tool_use_id,
            });
          }
        }
      } else if (e.type === "user") {
        const content = ((e.message as Record<string, unknown>)?.content ?? []) as Record<string, unknown>[];
        for (const c of content) {
          if (c.type === "tool_result" && typeof c.tool_use_id === "string") {
            trace({
              kind: "result",
              id: c.tool_use_id,
              isError: c.is_error === true,
              output: toolOutput(c.content),
              ...(typeof e.parent_tool_use_id === "string" ? { parent: e.parent_tool_use_id } : {}),
            });
            // No card means nothing was shown for it: a plumbing tool, or a
            // subagent's own step. Closing it anyway drew a bare "tool" card.
            const card = cardById.get(c.tool_use_id);
            if (!card) continue;
            // Kept short: the status card clips and scrubs it again (the full output is in the tool log when a trace sink is wired).
            const output = toolOutput(c.content).trim().slice(0, 2000);
            emit({
              type: "tool",
              id: c.tool_use_id,
              title: card.title,
              command: card.command,
              ...(card.detail ? { detail: card.detail } : {}),
              ...(card.target ? { target: card.target } : {}),
              ...(output ? { output } : {}),
              status: c.is_error ? "error" : "complete",
            });
          }
        }
      } else if (e.type === "system" && e.subtype === "background_tasks_changed" && Array.isArray(e.tasks)) {
        backgroundTasks = (e.tasks as Record<string, unknown>[]).map((t) =>
          typeof t.description === "string" && t.description.trim() ? t.description.trim() : String(t.task_id ?? "a task"),
        );
        tellTasks(onBackgroundTasks, backgroundTasks);
      } else if (e.type === "result") {
        // Recorded even when the run errored: a turn that burned nine minutes
        // and then failed cost exactly as much as one that worked.
        report(e, useHostLogin || !!ownerTicket, bill, requested);
        // Also handed to the renderer, which puts it under the reply.
        const u = usageOf(e, requested);
        if (u) emit({ type: "usage", usage: u });
        tell(onUsage, u);
        // One run can end more than once. A background agent that reports after
        // the answer wakes the CLI for another round in the same process, and
        // that round ends with its own `result`. Keeping only the last one
        // swapped the answer to the person's question for a status update
        // about the background job. So every round's text is kept, in order.
        const text = typeof e.result === "string" ? e.result.trim() : "";
        if (text && text !== lastResult) {
          finalText = finalText ? `${finalText}\n\n${text}` : text;
          lastResult = text;
        }
        resultEvent = e;
        // The answer is delivered when the model ends its turn, not when the process ends. Text the stream never carried
        // (a round the CLI ran without stream events) goes out now; an errored result is never an answer.
        flush();
        if (text && e.is_error !== true && e.subtype === "success" && !streamedText.includes(text)) {
          emit({ type: "text", delta: streamedText.trim() ? `\n\n${text}` : text });
          streamedText += streamedText.trim() ? `\n\n${text}` : text;
          held = "";
        }
        armSettle();
      }
      // A new round of the MAIN agent after the answer is real activity; a subagent's own steps (the resumed background
      // agent working on) are exactly the lingering the grace is for.
      if (resultEvent && typeof e.parent_tool_use_id !== "string" && (e.type === "stream_event" || e.type === "assistant" || e.type === "user")) disarmSettle();
    };

    const reader = procOut.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const consume = (chunk: string): void => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          try {
            handleEvent(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore non-json lines
          }
        }
        nl = buffer.indexOf("\n");
      }
    };

    // Whatever happens in here - a parse blowing up, the caller unwinding, an
    // abort - the child gets stopped and the reader released on the way out.
    // Leaving either behind is how a turn survives its own stream call.
    try {
      while (true) {
        const next = await Promise.race([reader.read(), settleSignal.then(() => ({ done: true, value: undefined }))]);
        if (next.done) break;
        consume(decoder.decode(next.value, { stream: true }));
      }
      if (settledEarly) await reader.cancel().catch(() => undefined);
      if (buffer.trim()) consume("\n");
      // A run cut off mid-message still hands back what it had said.
      flush();
      if (!streamedText.trim() && held.trim()) {
        emit({ type: "text", delta: held });
        streamedText = held;
      }
    } catch (err) {
      stopProcess(proc);
      throw err;
    } finally {
      disarmSettle();
      try {
        reader.releaseLock();
      } catch {
        // a read still pending on a stream that was cancelled
      }
    }

    // A run settled after its answer was stopped by us: that is a finished turn, not a kill.
    const exited = await proc.exited;
    const exitCode = settledEarly ? 0 : exited;
    // Whatever was still listed died with the process. Said at once and out of
    // band: the reply's own stream is usually closed by now. A run its caller
    // aborted (`stop`) already told the caller everything.
    const cutOff = signal?.aborted ? [] : backgroundTasks;
    if (cutOff.length > 0 && onBackgroundCutOff) tellTasks(onBackgroundCutOff, cutOff);
    else tellTasks(onBackgroundTasks, []);
    // finalText is the last round's text only; an answer streamed before a
    // react call belongs in front of it.
    // Not when the last round restates it in other words (answer, react, then the answer again): the reply
    // would hold the same paragraph twice.
    const lead = reactAnswers.map((t) => t.trim()).filter((t) => t && !finalText.includes(t) && !restates(t, finalText));
    const finished = (finalText ? [...lead, finalText].join("\n\n") : streamedText).trim();
    const refused = authRejected || isRefusedResult(resultEvent);
    return { exitCode, finished, finalText, resultEvent, refused, stderr: stderrPromise, emit, backgroundTasks, tellsCutOff: !!onBackgroundCutOff, ownerTicket, visible };
  };

  /**
   * One streamed run, with the owner fallback: an owner spawn refused (the structured signals only) before anything visible
   * went out is run again once as a normal token spawn, so a lapsed host login never fails the turn.
   */
  const runOnModel = async (params: LlmCompleteParams, sink: LlmStreamSink, run: RunModel) => {
    const first = await runStreamingOnce(params, sink, true, run);
    if (!first.refused || !first.ownerTicket || first.visible) return first;
    hostLoginRefused();
    return resumed(params, sink, false, run, await runStreamingOnce(params, sink, false, run));
  };

  /** `retry`, or the same run once more as a resume: the refused run may have left the transcript behind under this session id. */
  const resumed = async (params: LlmCompleteParams, sink: LlmStreamSink, asOwner: boolean, run: RunModel, retry: Awaited<ReturnType<typeof runStreamingOnce>>) => {
    const { session } = params;
    if (session && !session.resume && retry.exitCode !== 0 && !retry.finished && SESSION_IN_USE.test(await retry.stderr)) {
      return runStreamingOnce({ ...params, session: { ...session, resume: true } }, sink, asOwner, run);
    }
    return retry;
  };

  /** The same for a model the API refuses: run again once on the catalog's last good id, and only before anything visible went out. */
  const runStreaming = async (params: LlmCompleteParams, sink: LlmStreamSink) => {
    const run = runModelOf(config, params.policy);
    const first = await runOnModel(params, sink, run);
    const next = !first.visible && isRefusedModel(first.resultEvent) ? afterRefusal(run) : undefined;
    return next ? resumed(params, sink, true, next, await runOnModel(params, sink, next)) : first;
  };

  const stream = async (params: LlmCompleteParams, sink: LlmStreamSink) => {
    const { exitCode, finished: answer, resultEvent, refused, stderr, emit, backgroundTasks, tellsCutOff } = await runStreaming(params, sink);
    // A refused token ends as an `is_error` result (often exit 0), not as a failed
    // exit. Returning it would hand the raw CLI error to the caller as the answer,
    // so throw the typed auth error, whatever the text or exit code was.
    if (refused) throw claudeAuthError();
    if (exitCode !== 0 && !answer) {
      throw cliExitError({ exitCode, stderr: await stderr, result: resultEvent });
    }
    // Background work still listed when the CLI exited died with it. The run
    // settles `resultGraceMs` after the answer and stops the CLI (the CLI's own
    // cap, about ten minutes, is only the upper bound) - and nothing said so,
    // so a long job just stopped and somebody had to ask "???" to find out.
    // Say it in the reply itself: streamed if the message is still open, and
    // in the returned text for a caller that posts or rewrites it.
    const notice = backgroundTasks.length > 0 && !tellsCutOff ? backgroundCutOffNotice(backgroundTasks) : "";
    if (notice) emit({ type: "text", delta: `\n\n${notice}` });
    const finished = notice ? `${answer}\n\n${notice}` : answer;
    // Killed after it had already said something. What we hold is a fragment of
    // a run, not its answer - 143 (or 137 after the hard kill) is the timeout reaping it. Say so rather than
    // letting a caller hand the fragment over as the finished work.
    if (exitCode !== 0) {
      emit({
        type: "aborted",
        reason: exitCode === 143 || exitCode === 137 ? "it ran out of time" : `it exited with code ${exitCode}`,
      });
    }
    return finished;
  };

  /** `complete`'s contract - throw unless it finished cleanly - over a streamed run. */
  const completeTraced = async (params: LlmCompleteParams): Promise<string> => {
    // `onEvent` only watches: the contract below is the same with or without it.
    const { exitCode, finalText, resultEvent, refused, stderr } = await runStreaming(params, params.onEvent ?? (() => {}));
    // Before the exit check: a refused token on a failing exit is still the auth error.
    if (refused) throw claudeAuthError();
    if (exitCode !== 0) {
      throw cliExitError({ exitCode, stderr: await stderr, result: resultEvent });
    }
    if (!resultEvent) throw new Error("claude CLI ended without a result");
    if (resultEvent.is_error || resultEvent.subtype !== "success") {
      // The result's own text only (finalText is the whole answer); it is for the log, never matched.
      const detail = resultEvent.is_error === true && typeof resultEvent.result === "string" && resultEvent.result ? `: ${resultEvent.result}` : "";
      throw new Error(`claude CLI error (${String(resultEvent.subtype ?? "unknown")})${detail}`);
    }
    return finalText.trim();
  };

  // Traced runs go through the stream so their tool calls are on record.
  const complete = (params: LlmCompleteParams): Promise<string> =>
    config.onToolTrace ? completeTraced(params) : completeOneShot(params);

  return { complete, stream };
};
