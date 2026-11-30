/**
 * Keeping a thread's turn from blocking on a foreground Agent call.
 *
 * A thread holds one turn at a time, and a foreground `Agent` tool call keeps
 * that turn busy until the helper returns. A PR writer that ran
 * `gh pr checks --watch` as one (up to ten minutes) left the owner's next
 * message unread for six. The parallel guide says PR, CI and review-loop work
 * goes to an Orca worker, but nothing enforced it, so the turn picked an Agent.
 *
 * This is the enforcement: a `PreToolUse` hook (`bin/agent-guard-hook.ts`,
 * passed with `--settings` by `claudeCli`) refuses an Agent call that is not in
 * the background and whose job reads as a writer, a PR, CI waiting or a review
 * loop, and the refusal names the Orca worker path. Detection is words in the
 * call's description and prompt, nothing smarter: a short read-only search never
 * matches and goes through.
 */

/** What the CLI hands a `PreToolUse` hook on stdin (only the fields used here). */
export type HookCall = { tool_name?: unknown; tool_input?: unknown };

/** The tool names an Agent call goes by (`Task` is the older one). */
export const AGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** The tools the hook is attached to, as the matcher of the settings entry. */
export const AGENT_GUARD_MATCHER = "Agent|Task";

/** Words that make a helper's job a writer's, a PR's, CI's or a review loop's. */
const LONG_JOB: readonly { name: string; re: RegExp }[] = [
  { name: "git push", re: /\bgit\s+(?:-C\s+\S+\s+)?push\b/i },
  { name: "gh pr create/checks/merge/review", re: /\bgh\s+pr\s+(?:create|checks|merge|review|ready)\b/i },
  { name: "pr-create", re: /\bpr-create\b|\bgithub-app\.sh\b|\bmerge-when-green\b/i },
  { name: "open a PR", re: /\b(?:open|opens|opening|create|creates|creating|raise|file)\s+(?:a|the|an)?\s*(?:new\s+)?(?:PR|pull request)\b/i },
  { name: "watching checks", re: /\b(?:wait(?:ing)?\s+(?:for|on)|watch(?:ing)?|poll(?:ing)?)\b[^.\n]{0,40}\b(?:CI|checks|pipeline|workflow run|build)\b/i },
  { name: "CI green", re: /\bCI\b[^.\n]{0,40}\b(?:green|pass(?:es|ing)?|finish(?:es)?|complete[sd]?)\b/ },
  { name: "--watch", re: /--watch\b/ },
  { name: "review loop", re: /\breview[\s-]+(?:loop|rounds?)\b/i },
  { name: "PR writer", re: /\b(?:PR|pull request)\s+writer\b|\bwriter\b[^.\n]{0,30}\b(?:PR|pull request)\b/i },
];

/** Why an Agent call is a long job, or undefined when it reads as a short one. */
export const longJobReason = (description: string, prompt: string): string | undefined =>
  LONG_JOB.find((j) => j.re.test(`${description}\n${prompt}`))?.name;

/** What the turn is told when its call is refused: the reason and the way to do it. */
export const foregroundAgentRefusal = (reason: string): string =>
  `Refused: a foreground Agent call blocks this thread until it returns, and this one reads as long-running work (${reason}) - while it runs, the owner's next message sits unread. PR, CI and review-loop work goes to an Orca worker: take the claim, run "$BOT_WORKER_MCP_TRIM" --role writer, start it with orca orchestration worker-start --worktree path:$BOT_WORKER_HOME-writer, and set watch worker <dispatchId> (read the parallel guide). A short read-only search can stay an Agent call; anything else that must be an Agent runs with run_in_background: true.`;

export type GuardDecision = { decision: "allow" } | { decision: "deny"; reason: string };

/** Decide one hook call: allow everything but a not-backgrounded Agent call whose job is long. */
export const guardAgentCall = (call: HookCall): GuardDecision => {
  if (typeof call.tool_name !== "string" || !AGENT_TOOLS.has(call.tool_name)) return { decision: "allow" };
  const input = (call.tool_input && typeof call.tool_input === "object" ? call.tool_input : {}) as Record<string, unknown>;
  if (input.run_in_background === true) return { decision: "allow" };
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  // Asked to only read: a question about how `git push` fails is research, not a push.
  if (input.subagent_type === "Explore" || /\bread[- ]only\b/i.test(`${text(input.description)} ${text(input.prompt)}`)) return { decision: "allow" };
  const reason = longJobReason(text(input.description), text(input.prompt));
  return reason === undefined ? { decision: "allow" } : { decision: "deny", reason: foregroundAgentRefusal(reason) };
};

/** The JSON a `PreToolUse` hook prints to refuse a call, or undefined to let it through. */
export const hookOutput = (d: GuardDecision): string | undefined =>
  d.decision === "allow"
    ? undefined
    : JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.reason },
      });

/** The `--settings` JSON that attaches the hook: `command` is the full shell command that runs it. */
export const agentGuardSettings = (command: string): string =>
  JSON.stringify({ hooks: { PreToolUse: [{ matcher: AGENT_GUARD_MATCHER, hooks: [{ type: "command", command }] }] } });
