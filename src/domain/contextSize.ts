// @feature context size warning | warns when a thread's session has grown so long that each turn gets expensive | more: docs/agents/usage-and-cost.md | find: tokens, cost, long thread, expensive, compact, new thread
/**
 * How big a thread's session context has grown, and what to say about it.
 *
 * Every API call of a resumed session re-reads the whole context from cache, so
 * a long thread's cost per call grows with its length (one ~500-reply thread hit
 * ~470k tokens: a turn of 18 calls read 8.5M cache tokens and cost about 22 USD).
 * Nothing used to warn about that. The CLI's result line sums a turn's calls, so
 * the per-call context is estimated as the prompt tokens (input + cache read +
 * cache write) divided by the turn's calls.
 */
import { compactTokens } from "./usageFooter.ts";

export const DEFAULT_CONTEXT_WARN_TOKENS = 250_000;

export type ContextUsage = {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd: number;
  /** API calls the turn made; absent on older figures, then counted as one. */
  readonly calls?: number;
};

/** Average prompt size of one API call of the turn, in tokens. */
export const contextTokens = (u: ContextUsage): number =>
  Math.round((u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens) / Math.max(1, u.calls ?? 1));

/** Whether the turn's context passed the limit. A limit of 0 turns the check off. */
export const overContextLimit = (u: ContextUsage, limit: number): boolean => limit > 0 && contextTokens(u) > limit;

/** The note to post under a reply of a thread whose context is over the limit. */
export const contextNotice = (u: ContextUsage, limit: number): string =>
  `_heads up: this thread's context is about ${compactTokens(contextTokens(u))} tokens (limit ${compactTokens(limit)}), and every call re-reads all of it. ` +
  `Say "move this to a fresh thread with a brief" and I will carry over only what matters, or ask me to compact it._`;

/** One line for a journey's trail: what the turn cost, and how big the context was. */
export const turnCostNote = (u: ContextUsage): string =>
  `turn $${u.costUsd.toFixed(2)} · ctx ${compactTokens(contextTokens(u))} · cache read ${compactTokens(u.cacheReadTokens)} · ${u.calls ?? 1} call${(u.calls ?? 1) === 1 ? "" : "s"}`;
