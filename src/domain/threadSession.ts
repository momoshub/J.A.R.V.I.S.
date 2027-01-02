// @feature thread memory | every Slack thread keeps one resumed session, so a follow-up still knows what was read and done before | more: docs/agents/turn-lifecycle.md | off: on by default; thread_sessions=off makes every turn start cold | find: context, remember, history, resume, conversation, forget
/**
 * One CLI session per Slack thread.
 *
 * A thread is one conversation. Running every turn of it as a cold CLI
 * invocation throws away what the model just read, just ran and just worked
 * out, and pays to replay a transcript instead. A durable session keeps the
 * context and the files between turns, so a follow-up costs a follow-up.
 *
 * Two rules make it safe rather than merely cheap:
 *
 * - a session belongs to an access tier, not just a thread. Full-access and
 *   sandboxed roles run in different working directories, and the CLI files a
 *   session under the directory it ran in, so they could not share one anyway -
 *   and sharing would hand a sandboxed user whatever a full-access session had
 *   read.
 * - a session that will not resume is not an error to show anyone. The CLI
 *   prunes its own history, a database outlives the machine it was written on,
 *   and a thread must not become permanently broken because a file went away.
 */

import { cliRefusalText } from "./cliFailure.ts";
import type { StoredMessage } from "./types.ts";

/** Which pool a turn's session comes from. Mirrors the two working directories. */
export type SessionTier = "full" | "sandbox";

export const tierOf = (policy?: { skipPermissions?: boolean }): SessionTier =>
  policy?.skipPermissions ? "full" : "sandbox";

/**
 * The display name a thread's session runs under: `jarvis-<channel>-<ts>`, the
 * same two ids a Slack thread link carries. Another thread's session can then
 * find this one by name and message it, instead of guessing between sessions
 * that are all named after the working directory.
 */
export const threadSessionName = (channelId: string, threadTs: string): string =>
  `jarvis-${channelId}-${threadTs}`;

/**
 * Did this run fail because the session it was told to resume is gone? Matched
 * on the CLI's own wording, loosely: the cost of a false positive is one cold
 * turn, the cost of a false negative is a thread that answers nothing until
 * somebody notices. A failed exit is judged on its stderr only: the json error
 * quoted in its message may say "session not found" about something else, and a
 * cold rerun would repeat what the turn already did.
 */
export const isMissingSession = (err: unknown): boolean => {
  const msg = cliRefusalText(err).toLowerCase();
  return (
    msg.includes("no conversation found") ||
    msg.includes("session not found") ||
    (msg.includes("session") && (msg.includes("does not exist") || msg.includes("not found")))
  );
};

/**
 * The CLI's refusal of `--resume` with an empty prompt: it reads a bare resume as "continue the deferred tool call" and,
 * finding none in the session, exits 1 with "No deferred tool marker found in the resumed session". The session itself is
 * fine; the turn simply had nothing to say to it, so the caller resumes it again with the turn's own text.
 */
export const isEmptyResume = (err: unknown): boolean =>
  /no deferred tool marker/i.test(cliRefusalText(err));

/** Whether a prompt would carry any text at all: a resume with none is the CLI's deferred-tool path (`isEmptyResume`). */
export const carriesText = (messages: readonly { content: string }[]): boolean => messages.some((m) => m.content.trim().length > 0);

/**
 * What a resumed session has not been shown yet: everything said after the turn
 * it last saw. A thread carries on while the bot is not being spoken to, so this
 * is how those messages still reach it without replaying the whole thread.
 *
 * When the marker cannot be found - stored memory with no Slack ts, a thread
 * edited underneath us - only the newest turn is sent. Handing the session a
 * little less beats handing it the conversation twice, which is what a full
 * replay into a session that already remembers it would be.
 */
export const unseenTurns = (
  history: readonly StoredMessage[],
  lastTs: string,
): StoredMessage[] => {
  if (history.length === 0) return [];
  const at = lastTs ? history.findIndex((m) => m.slackTs === lastTs) : -1;
  if (at === -1) return history.slice(-1);
  const after = history.slice(at + 1);
  return after.length > 0 ? after : history.slice(-1);
};

/**
 * Did this run get killed for taking too long? SIGTERM is how the adapter's own
 * timeout reaps a turn, so 143 means "out of time", not "broken".
 *
 * Worth telling apart: a turn that ran out of time while genuinely working -
 * reading logs, walking a repo - should say so, because "I hit an error" reads
 * as a bug and invites the same question again rather than a narrower one.
 * Only our own message's start counts: an error it quotes may mention a 143 too.
 */
export const isTimeout = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /^claude CLI exited with code 143\b/.test(msg);
};

/**
 * The error a run throws when the CLI reports that its credential was refused.
 *
 * Decided by the CLI's structured signal alone (`api_error_status: 401` on the
 * result, or `error: "authentication_failed"` on the assistant event) - never by
 * reading the answer's text or its length - and recognised by `code`, so no
 * caller matches message wording. The message is ours, never the CLI's raw text.
 */
export type ClaudeAuthError = Error & { readonly code: "auth_failed" };

export const claudeAuthError = (): ClaudeAuthError =>
  Object.assign(new Error("claude CLI rejected the credential (401 authentication_failed)"), { code: "auth_failed" as const });

export const isClaudeAuthError = (err: unknown): err is ClaudeAuthError =>
  err instanceof Error && (err as { code?: unknown }).code === "auth_failed";
