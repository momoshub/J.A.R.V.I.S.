/**
 * Forwarded Slack messages: the forward lives in the event's `attachments`.
 *
 * A person who forwards an alert and types "check this" sends an event whose
 * `text` is only that short line; the forwarded message is in `attachments`
 * (`is_share` / `is_msg_unfurl`, with `author_name`, `fallback`, `text`,
 * `pretext` and nested `message_blocks`). The turn only got `text`, took it for
 * a greeting and answered without reading the forward.
 *
 * Pure. Wiring is in `slack/app.ts`.
 */

/** A message nested inside a forward's `message_blocks`: only the text of its blocks matters here. */
export type RawForwardedBlock = {
  readonly message?: { readonly text?: string; readonly blocks?: readonly RawBlockNode[] };
};

/** A Block Kit node, enough to collect its text (rich text elements nest under `elements`). */
export type RawBlockNode = {
  readonly text?: string | { readonly text?: string };
  readonly elements?: readonly RawBlockNode[];
};

/** The slice of a Slack attachment this needs. */
export type RawAttachment = {
  readonly is_share?: boolean;
  readonly is_msg_unfurl?: boolean;
  readonly author_name?: string;
  readonly author_subname?: string;
  readonly channel_name?: string;
  readonly from_url?: string;
  readonly ts?: string | number;
  readonly pretext?: string;
  readonly text?: string;
  readonly fallback?: string;
  readonly message_blocks?: readonly RawForwardedBlock[];
};

/** Marks the injected block, so the model (and history) can tell it from typed words. */
export const FORWARD_MARKER = "[forwarded message]";

/** Longest body kept per forward; the rest is cut and says so. */
export const FORWARD_BODY_CAP = 3000;

/** Most forwards listed on one message. */
export const FORWARD_MAX = 5;

/** Tells the turn the typed line is about the forward, so it reads it before replying. */
export const FORWARD_READ_NOTE =
  "The person forwarded the message(s) above. Read the forwarded content before replying: the typed line is about it, not a greeting.";

/** Is this attachment a forwarded or unfurled Slack message? */
export const isForward = (a: RawAttachment): boolean => a.is_share === true || a.is_msg_unfurl === true;

const nodeText = (n: RawBlockNode): string[] => [
  ...(typeof n.text === "string" ? [n.text] : typeof n.text?.text === "string" ? [n.text.text] : []),
  ...(n.elements ?? []).flatMap(nodeText),
];

const blockText = (b: RawForwardedBlock): string =>
  [b.message?.text ?? "", ...(b.message?.blocks ?? []).flatMap(nodeText)].filter((s) => s.trim()).join("\n");

/** The words of one forward: its text, else its nested blocks, else its fallback. */
const bodyOf = (a: RawAttachment): string => {
  const own = [a.pretext, a.text].filter((s): s is string => !!s?.trim()).join("\n");
  if (own) return own;
  const nested = (a.message_blocks ?? []).map(blockText).filter(Boolean).join("\n");
  return nested || (a.fallback ?? "");
};

const cap = (s: string): string => (s.length > FORWARD_BODY_CAP ? `${s.slice(0, FORWARD_BODY_CAP)}\n[... forward cut at ${FORWARD_BODY_CAP} characters]` : s);

/** Slack's attachment `ts` is epoch seconds, as a number or a string; anything else is left out. */
const stamp = (ts: string | number | undefined): string => (ts === undefined || ts === "" ? "" : String(ts));

/**
 * The message text for a turn: what was typed, then a block per forwarded
 * message (author, channel, ts when present, then the body, capped), then the
 * instruction to read it. No forward in the attachments: `typed` unchanged.
 */
export const withForwards = (typed: string, attachments?: readonly RawAttachment[]): string => {
  const forwards = (attachments ?? []).filter(isForward).slice(0, FORWARD_MAX);
  const blocks = forwards.flatMap((a) => {
    const body = bodyOf(a).trim();
    if (!body) return [];
    const from = [
      a.author_name || a.author_subname ? `from ${a.author_name ?? a.author_subname}` : "",
      a.channel_name ? `in #${a.channel_name}` : "",
      stamp(a.ts) ? `ts ${stamp(a.ts)}` : "",
    ].filter(Boolean);
    return [`${FORWARD_MARKER}${from.length ? ` ${from.join(", ")}` : ""}:\n${cap(body)}`];
  });
  if (blocks.length === 0) return typed;
  const head = typed.trim();
  return `${head}${head ? "\n\n" : ""}${blocks.join("\n\n")}\n\n${FORWARD_READ_NOTE}`;
};
