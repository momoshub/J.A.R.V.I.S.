/**
 * The single reply renderer's decisions (issue #265, step 1; `RENDERER_V2`): how a chat turn's closing reply reaches
 * Slack. Pure: it reads the structured turn output (the reply, what the turn posted itself, the footer) and what the
 * live stream left behind (its messages and whether it delivered), and answers a list of Slack actions - edit, delete,
 * post, foot the turn's own post - for `infrastructure/slack/renderer.ts` to run. No Slack client here, so every rule
 * is a unit test.
 *
 * The rules are the ones `slack/handler.ts` applies with the flag off (the self-post drop, silence, the quiet stream,
 * merge a rolled-over reply that fits, rewrite a dead stream, post whole), with two changes that remove the causes of
 * the errors in the log: every message body is cut to fit Slack (a markdown block over its 12,000 cap came back
 * `msg_too_long` on the end-of-turn rewrite), and the footer goes on exactly one message, the last.
 */
import { MAX_BLOCKS, readableText, splitBlockKit, toBlockMessage, type Block } from "./blockKit.ts";
import { collapsedBlocks } from "./collapseSteps.ts";
import { MARKDOWN_LIMIT, sectionChunks, signedSections, signedText, withFooter } from "./messageFooter.ts";
import { closingReply, type ClosingOutcome, type SelfPost } from "./selfPost.ts";
import { isSilenceNote } from "./silence.ts";
import { toMrkdwn } from "./slackFormat.ts";
import { endsInFence, type StyleFixPart } from "./styleFix.ts";

/**
 * Characters of text one reply message may carry: a live stream rolls over into a continuation past it, and the
 * renderer cuts every edit and post to it. Slack refuses a streamed message past 12,000 (measured: `msg_too_long` on
 * append and on stop) and all the `markdown` blocks of one message past 12,000 together (`MARKDOWN_LIMIT`); 11,000
 * leaves room for what `toSlackMarkdown` adds (`*x*` -> `**x**`).
 */
export const STREAM_CHAR_BUDGET = 11_000;

/** How a Slack Web API error reads for the renderer. */
export type SlackErrorKind =
  /** The stream is no longer open (`message_not_in_streaming_state`): Slack closed it, or a stop press did. */
  | "closed"
  /** The message or its channel is gone (`message_not_found`, `channel_not_found`): nothing to edit, stop or delete. */
  | "gone"
  /** Too long for Slack (`msg_too_long`). */
  | "too_long"
  /** Slack refused the blocks (`invalid_blocks`, `invalid_arguments`). */
  | "refused"
  | "other";

export const classifySlackError = (e: unknown): SlackErrorKind => {
  const m = e instanceof Error ? e.message : String(e);
  if (m.includes("message_not_in_streaming_state")) return "closed";
  if (/message_not_found|channel_not_found|thread_not_found/.test(m)) return "gone";
  if (m.includes("msg_too_long")) return "too_long";
  if (/invalid_blocks|invalid_arguments/.test(m)) return "refused";
  return "other";
};

/** One Slack message as sent: the notification text and, usually, its blocks. */
export type MessageBody = { readonly text: string; readonly blocks?: Block[] };

/** A message to send, and what to send instead when Slack refuses it, in order. */
export type RenderBody = { readonly primary: MessageBody; readonly fallbacks: readonly MessageBody[] };

const markdownChars = (blocks: readonly Block[]): number =>
  blocks.reduce((n, b) => n + (b.type === "markdown" && typeof b.text === "string" ? b.text.length : 0), 0);

/** Plain text (mrkdwn) cut into messages that each fit, the footer on the last only. */
const wordMessages = (raw: string, footer: string | undefined): RenderBody[] => {
  const chunks = sectionChunks(toMrkdwn(raw), STREAM_CHAR_BUDGET);
  return chunks.map((chunk, i) => {
    const line = i === chunks.length - 1 ? footer : undefined;
    return {
      primary: { text: chunk, blocks: collapsedBlocks(chunk, undefined, line) },
      fallbacks: [signedSections(chunk, line), { text: chunk }],
    };
  });
};

/**
 * A reply as the Slack messages that carry it, oldest first. A ```blockkit fence posts as its blocks with the prose
 * in markdown blocks around them (one message, when it fits Slack's caps; its words otherwise); anything else is
 * mrkdwn in markdown blocks, cut at `STREAM_CHAR_BUDGET` on a line break (a fence crossing a cut is closed and
 * reopened). The footer goes on the last message and nowhere else. Each body lists what to send if Slack refuses it:
 * the words, then sections, then bare text.
 */
export const replyMessages = (text: string, footer?: string): RenderBody[] => {
  if (!text.trim()) return [];
  const rich = toBlockMessage(text, toMrkdwn);
  // no fence that parses: a broken one shows as code (`splitBlockKit`), never as a raw ```blockkit fence
  if (!rich) return wordMessages(splitBlockKit(text).map((s) => (s.kind === "text" ? s.text : "")).join(""), footer);
  const blocks = withFooter(rich.blocks, footer);
  if (markdownChars(blocks) > MARKDOWN_LIMIT || rich.blocks.length > MAX_BLOCKS) return wordMessages(readableText(text), footer);
  return [{ primary: { text: rich.text, blocks }, fallbacks: [signedText(rich.plain, footer), signedSections(rich.plain, footer), { text: rich.plain }] }];
};

/** One Slack call of the closing, with what follows it. */
export type RenderAction =
  /** Edit a message. `then` runs when the edit landed, `orElse` when it could not (after the fallbacks). */
  | { readonly kind: "update"; readonly ts: string; readonly body: RenderBody; readonly then?: readonly RenderAction[]; readonly orElse?: readonly RenderAction[] }
  | { readonly kind: "delete"; readonly ts: string }
  /** A new message in the turn's thread. */
  | { readonly kind: "post"; readonly body: RenderBody }
  /** Put the footer under the turn's own post (its closing reply, which would have carried it, is dropped). */
  | { readonly kind: "footOwnPost"; readonly ts: string }
  /** From here on the closing ended this way (a fallback path that changes the logged outcome). */
  | { readonly kind: "outcome"; readonly outcome: ClosingOutcome };

/** One message the live stream left behind and exactly the text it was sent. */
export type RenderedPart = { readonly ts: string; readonly text: string };

export type ClosingInput = {
  /** What the turn answered: `reply` from the model, `denied` from the access gate. */
  readonly kind: "reply" | "denied";
  readonly text: string;
  /** What the turn posted into its own thread itself (`domain/selfPost.ts`). */
  readonly ownPosts: readonly SelfPost[];
  /** The stream closed with everything it was given on Slack (`finish()` true). */
  readonly streamed: boolean;
  /** The stream's messages that took an append, oldest first; a message that is gone is not listed. */
  readonly parts: readonly RenderedPart[];
  /** Messages the stream opened that never took an append. */
  readonly orphans: readonly string[];
  /** The signed footer line for the reply. */
  readonly footer: string;
  /** The persona's voice fix (`STYLE_FIX_RULES`), applied to every text put up here; identity when off. */
  readonly styled?: (text: string, part?: StyleFixPart) => string;
};

export type ClosingPlan = {
  readonly outcome: ClosingOutcome;
  /** The reply is not kept: the status message goes, failures included. */
  readonly discardStatus: boolean;
  readonly actions: readonly RenderAction[];
};

/** Nothing a reader would count as a reply: no words, or a note about not replying. */
export const isQuiet = (text: string): boolean => !text.trim() || isSilenceNote(text);

const deletes = (tss: readonly string[]): RenderAction[] => tss.map((ts) => ({ kind: "delete", ts }));
const posts = (bodies: readonly RenderBody[]): RenderAction[] => bodies.map((body) => ({ kind: "post", body }));

/**
 * Put the whole reply on the first message the stream opened and take the rest away; the part of a reply too long
 * for one message follows as posts. When that edit cannot land, every stream message goes and the reply is posted
 * whole, so no half copy is left above it.
 */
const rewriteOntoFirst = (parts: readonly RenderedPart[], bodies: readonly RenderBody[]): RenderAction[] => {
  const [first, ...rest] = parts;
  const [head, ...tail] = bodies;
  if (!first || !head) return posts(bodies);
  return [
    { kind: "outcome", outcome: "stream-rewritten" },
    {
      kind: "update",
      ts: first.ts,
      body: head,
      then: [...deletes(rest.map((p) => p.ts)), ...posts(tail)],
      orElse: [{ kind: "outcome", outcome: "posted" }, ...deletes(parts.map((p) => p.ts)), ...posts(bodies)],
    },
  ];
};

/** Each rolled-over message rebuilt from the part it showed, the footer on the last one with text, empty ones deleted. */
const tidyParts = (parts: readonly RenderedPart[], footer: string, styled: NonNullable<ClosingInput["styled"]>): RenderAction[] => {
  const lastWithText = parts.map((p) => p.text.trim() !== "").lastIndexOf(true);
  return parts.flatMap((part, i): RenderAction[] => {
    if (!part.text.trim()) return lastWithText >= 0 ? [{ kind: "delete", ts: part.ts }] : [];
    const continues = i > 0 && !(parts[i - 1]?.text.endsWith("\n") ?? true);
    const continued = i < parts.length - 1 && !part.text.endsWith("\n");
    const inFence = endsInFence(parts.slice(0, i).map((p) => p.text).join(""));
    const [head, ...tail] = replyMessages(styled(part.text, { continues, continued, inFence }), i === lastWithText ? footer : undefined);
    return head ? [{ kind: "update", ts: part.ts, body: head, then: posts(tail) }] : [];
  });
};

/**
 * The closing of a chat turn that ran (not queued, stopped or dropped): what happens to its reply and to the
 * messages its stream left behind.
 */
export const planClosing = (i: ClosingInput): ClosingPlan => {
  const styled = i.styled ?? ((t: string) => t);
  const replied = i.kind === "reply";
  // a broken stream may have opened a message it never wrote into: blank, so it goes first
  const orphanDrops = i.streamed ? [] : deletes(i.orphans);
  const closing = closingReply(i.text, replied ? i.ownPosts : []);
  const silent = isSilenceNote(i.text);
  if (closing.kind === "drop" || silent) {
    const last = closing.kind === "drop" ? i.ownPosts.at(-1) : undefined;
    return {
      outcome: silent ? "dropped-silence-note" : "dropped-own-post",
      discardStatus: true,
      actions: [...orphanDrops, ...(last ? [{ kind: "footOwnPost", ts: last.ts } as const] : []), ...deletes(i.parts.map((p) => p.ts))],
    };
  }
  const replyText = closing.text;
  const outcome: ClosingOutcome = replied ? "posted" : "dropped-no-reply";
  const whole = () => replyMessages(styled(replyText), i.footer);
  // A stream that showed no words (blocks that came to nothing, or a note about not replying) is taken back; a
  // real answer that never streamed as text is written onto it instead.
  if (i.parts.length > 0 && isQuiet(i.parts.map((p) => p.text).join(""))) {
    if (isQuiet(replyText)) return { outcome: "dropped-no-reply", discardStatus: true, actions: [...orphanDrops, ...deletes(i.parts.map((p) => p.ts))] };
    return { outcome, discardStatus: false, actions: [...orphanDrops, ...rewriteOntoFirst(i.parts, whole())] };
  }
  if (i.streamed) {
    const joined = i.parts.map((p) => p.text).join("");
    const [first, ...rest] = i.parts;
    if (i.parts.length > 1 && first && joined.length <= STREAM_CHAR_BUDGET) {
      // a rollover Slack forced early: the whole reply fits one message again
      const merged = replyMessages(styled(joined), i.footer);
      const head = merged.length === 1 ? merged[0] : undefined;
      if (head) return { outcome, discardStatus: false, actions: [{ kind: "update", ts: first.ts, body: head, then: deletes(rest.map((p) => p.ts)), orElse: tidyParts(i.parts, i.footer, styled) }] };
    }
    if (i.parts.length === 1 && first) {
      // every message carries its footer; a reply longer than one message continues in posts after it
      const [head, ...tail] = whole();
      return { outcome, discardStatus: false, actions: head ? [{ kind: "update", ts: first.ts, body: head, then: posts(tail) }] : [] };
    }
    return { outcome, discardStatus: false, actions: tidyParts(i.parts, i.footer, styled) };
  }
  if (replyText.trim() && !isSilenceNote(replyText)) {
    // the stream died part way (or never opened): its message is rewritten with the reply, else the reply is posted
    return { outcome, discardStatus: false, actions: [...orphanDrops, ...(i.parts.length > 0 ? rewriteOntoFirst(i.parts, whole()) : posts(whole()))] };
  }
  return { outcome: "dropped-no-reply", discardStatus: true, actions: orphanDrops };
};
