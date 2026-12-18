/**
 * A turn that posted into its own thread does not send a closing reply.
 *
 * A turn may post into its own thread through the Slack proxy (`chat.postMessage`,
 * later `chat.update`). Its closing reply would then be a second copy of the
 * answer, usually reworded, and no comparison of words tells a reword from a
 * correction reliably. So the rule is one line: once the turn has put a message
 * into its own thread, its closing reply is dropped and the turn's last own post
 * carries the footer. A turn that wants to correct or add something uses
 * `chat.update` on its own post. A turn that posted nothing sends its reply as it is.
 *
 * Pure: no I/O. The record of what a turn posted lives in `application/selfPosts.ts`.
 */

/** One message the turn put into its own thread. */
export type SelfPost = {
  readonly ts: string;
};

/** The call a turn made, as the proxy saw it: the checked params and Slack's answer. */
export type SelfPostCall = {
  readonly method: string;
  readonly params: Readonly<Record<string, string>>;
  /** Slack's reply body; only a successful one counts. */
  readonly answer: string;
};

/** What the Slack handler does with the closing reply of a turn: `send` it as it is, or `drop` it. */
export const closingReply = (reply: string, posts: readonly SelfPost[]): { readonly kind: "send"; readonly text: string } | { readonly kind: "drop" } =>
  posts.length === 0 ? { kind: "send", text: reply } : { kind: "drop" };

/** How a turn's closing reply ended; one of these is logged for every turn (`closingLogLine`). */
export type ClosingOutcome = "posted" | "dropped-own-post" | "dropped-no-reply" | "dropped-silence-note" | "stream-rewritten";

/**
 * The one log line of a turn's closing-reply decision. The turn ticket is a bearer token for the turn's commands,
 * so only its first characters are logged: enough to tell turns apart, useless to redeem.
 */
export const closingLogLine = (f: {
  readonly outcome: ClosingOutcome;
  readonly channel: string;
  readonly thread: string | undefined;
  readonly ticket: string | undefined;
  readonly ownPosts: number;
  readonly replyLength: number;
  /** The turn ended silent on a message that owed an answer and was run once more. */
  readonly retried?: boolean;
}): string =>
  `closing reply outcome=${f.outcome} channel=${f.channel} thread=${f.thread ?? "-"} ticket=${f.ticket ? f.ticket.slice(0, 8) : "-"} own_posts=${f.ownPosts} reply_length=${f.replyLength}${f.retried ? " retried=1" : ""}`;

const answerOf = (raw: string): { ok: boolean; ts?: string } => {
  try {
    const body = JSON.parse(raw) as { ok?: unknown; ts?: unknown; message?: { ts?: unknown } };
    const ts = typeof body.ts === "string" ? body.ts : typeof body.message?.ts === "string" ? body.message.ts : undefined;
    return { ok: body.ok === true, ...(ts ? { ts } : {}) };
  } catch {
    return { ok: false };
  }
};

/**
 * What a turn's call did to its own thread's messages: the new list of posts.
 * A post counts only when it succeeded and landed in the turn's own thread
 * (`thread_ts` is the turn's thread, which the proxy fills in when omitted); an
 * update counts only for a message this turn posted there, since a ts alone
 * does not say which thread a message sits in. Anything else: the list as it was.
 */
export const applySelfPostCall = (posts: readonly SelfPost[], call: SelfPostCall, threadTs: string | undefined): readonly SelfPost[] => {
  if (!threadTs) return posts;
  const answer = answerOf(call.answer);
  if (!answer.ok) return posts;
  if (call.method === "chat.postMessage") {
    if (call.params.thread_ts !== threadTs || !answer.ts) return posts;
    return posts.some((p) => p.ts === answer.ts) ? posts : [...posts, { ts: answer.ts }];
  }
  if (call.method === "chat.update") {
    // an update of a message this turn posted counts as a change (a new list); any other ts says nothing about this turn
    return call.params.ts && posts.some((p) => p.ts === call.params.ts) ? [...posts] : posts;
  }
  return posts;
};
