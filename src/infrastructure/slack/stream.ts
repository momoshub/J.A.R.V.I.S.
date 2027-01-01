/**
 * Slack streaming renderer.
 *
 * Bridges the bot's `LlmStreamSink` onto Slack's native text-streaming API. Slack
 * owns the message: we `append` text deltas and `stop` at the end - no manual
 * edits, so no edit rate limiting. The stream is started lazily on the first
 * TEXT, so non-streaming replies (e.g. `!commands`) never open one, and a turn
 * that only ran tools opens none.
 *
 * Tool steps are not part of that message. They go to a status message of their
 * own (see `statusMessage.ts`), so they neither share the answer's character
 * budget nor stay in it once the turn is over. Appends are serialised on a promise chain so they
 * never overlap; if any step fails (an append, a rollover's stop, the final
 * stop) `finish` answers false and the caller falls back to a plain post.
 *
 * The caller can arm a "thinking" line (`showThinkingAfter`), which appears in
 * the status message only if the turn is still silent when the delay is up and
 * goes as soon as real content arrives - so a quick answer never flashes a
 * placeholder.
 *
 * A ```blockkit fence in the text is lifted out and sent as a `blocks` chunk in
 * its place (see `domain/blockKit.ts`), so tables, alerts and cards stream
 * inline with the prose around them.
 */
import type { AnyChunk } from "@slack/types";
import { isHiddenAction } from "../../domain/toolVisibility.ts";
import { MAX_SILENCE_NOTE } from "../../domain/silence.ts";
import { toSlackMarkdown } from "../../domain/slackFormat.ts";
import { createEmphasisNormalizer } from "./emphasis.ts";
import { createFenceNormalizer } from "../../domain/fences.ts";
import type { StatusMessage } from "./statusMessage.ts";
import type { LlmUsage } from "../../application/ports.ts";
import { blocksToText, createBlockKitExtractor, type Block, type Segment } from "../../domain/blockKit.ts";
import type { LlmStreamEvent, LlmStreamSink } from "../../application/ports.ts";
import { classifySlackError, STREAM_CHAR_BUDGET } from "../../domain/replyRender.ts";

/** The slice of Slack's ChatStreamer we depend on (kept minimal for testing). */
/** One message of a streamed reply and what it showed. */
export type StreamPart = { readonly ts: string; readonly text: string };

export type Streamer = {
  append: (args: { markdown_text?: string; chunks?: AnyChunk[] }) => Promise<unknown>;
  stop: (args?: { markdown_text?: string }) => Promise<unknown>;
  /** ts of the streamed message; undefined until the first flush opens it. */
  readonly ts?: string;
};

/** How long a turn may stay silent before a "thinking" line is worth showing. */
export const THINKING_AFTER_MS = 5_000;

/**
 * Characters of text one streamed message may carry before it rolls over into a continuation (Slack refuses a
 * streamed message past 12,000: `msg_too_long`, a lost reply). Defined with the renderer, which cuts every edit and
 * post to the same size.
 */
export { STREAM_CHAR_BUDGET };

/**
 * Where to cut `text` so the piece fits in `room`: all of it when it fits,
 * else just after the last line break, else after the last space. A cut in
 * the middle of a word showed up as "I restart o" / "nce idle" across two
 * messages. With no break in reach it
 * answers 0 (roll over first, the whole room is then free), unless the
 * message is already fresh, where only a hard cut can make progress.
 */
export const rolloverCut = (text: string, room: number, fresh: boolean): number => {
  if (text.length <= room) return text.length;
  const head = text.slice(0, room);
  const line = head.lastIndexOf("\n");
  if (line > 0) return line + 1;
  const space = head.lastIndexOf(" ");
  if (space > 0) return space + 1;
  return fresh ? room : 0;
};

export type SlackStream = {
  sink: LlmStreamSink;
  /** Show a "thinking" line in the status message now; it goes with the first content. */
  showThinking: (title: string) => void;
  /**
   * Show that line only if nothing has arrived yet after `delayMs`. A turn that
   * answers quickly never shows one at all.
   */
  showThinkingAfter: (title: string, delayMs?: number) => void;
  /** True once the underlying stream has been opened. */
  readonly started: boolean;
  /** ts of the streamed message, once Slack has assigned one. */
  readonly ts: string | undefined;
  /** What the run cost, once the CLI has reported it. Undefined until then. */
  readonly usage: LlmUsage | undefined;
  /**
   * Every message the reply was spread across, oldest first, with the text
   * each one actually carried (a Block Kit chunk as its ```blockkit fence).
   * More than one means it rolled over, and `ts` is only the LAST of them - so
   * rewriting that one with the whole answer posts it twice. Each message is
   * tidied with its own part instead. Only messages Slack actually took an
   * append for are listed: one whose first append failed never existed.
   */
  readonly parts: readonly StreamPart[];
  /**
   * ts of messages Slack opened but never took an append for: blank, and never
   * part of the reply. The caller removes them when it falls back to a post, so
   * the thread does not keep an empty message next to the answer.
   */
  readonly orphans: readonly string[];
  /**
   * Await pending appends and close the stream. The status message is left to
   * the caller, which ends it once it knows whether the reply is kept. False if the stream
   * broke or showed no content - which a turn that only ran tools never does:
   * it has no stream, and the caller posts its reply.
   */
  finish: () => Promise<boolean>;
  /**
   * Give up on this turn: cancel an armed placeholder, delete the status message
   * and close anything that was already opened. Returns the ts of a message left behind that holds no
   * real content, so the caller can take it away again.
   *
   * A turn that is queued or dropped used to return without touching the
   * stream at all, leaving the armed timer to fire a few seconds later into a
   * turn that no longer existed - which is where the stray "thinking" lines in
   * a busy thread came from.
   */
  abandon: () => Promise<{ emptyTs?: string }>;
};

/**
 * The log pointer a tool event carries in `details`: `log at: <file> - line <n>`.
 * The status line shows the line number; the file is the same for the whole
 * thread and is not repeated on every line.
 */
const LOG_POINTER = /^log at: .+? - line (\d+)$/;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type SlackStreamOptions = {
  /**
   * Where the turn's tool steps are shown. Without one they are not shown
   * anywhere: the answer streams on its own either way.
   */
  status?: StatusMessage;
  /**
   * Open nothing until the turn is plainly doing something: a visible tool
   * call, or more text than a silence note could be. Text before that is held
   * and sent when the stream opens.
   *
   * For a followed thread. Most of those turns say nothing, and a stream opened
   * at the start leaves a message behind for each of them - or shows "nothing
   * to add" to the channel before the boundary can drop it. Not streaming at
   * all was the other failure: a turn asked to fix something worked for
   * minutes with no sign it had heard. A turn that never opens is posted
   * plainly by the caller, which is where the silence check runs.
   */
  holdUntilWorking?: boolean;
  /**
   * Called once per message the reply opens, with its ts. Lets the caller
   * remember where a half-written reply is, so it can be tidied up if the
   * process dies before the stream is closed.
   */
  onOpen?: (ts: string) => void;
  /**
   * Asked before each piece of answer text. Once it says yes, the answer stops streaming: what the turn says
   * from then on is only counted, never shown, and the caller decides at the end what becomes of it. For a turn
   * that posted into its own thread (`domain/selfPost.ts`), whose closing reply is dropped - a stream
   * that fills up and is then deleted is worse than no stream. Sticky: asked no more once it said yes.
   * Text that streamed before that stays shown (the caller's tidy-up deletes or rewrites it), and `finish`
   * then answers false, since the reply as a whole never reached Slack through the stream.
   * Thinking and tool steps are not affected.
   */
  bufferText?: () => boolean;
  /**
   * The renderer's stream lifecycle (`RENDERER_V2`; absent: as before). Once Slack says a message is no longer
   * streaming (`message_not_in_streaming_state`) or is gone (`message_not_found`), that message takes no more calls:
   * no append, no stop, and nothing is appended after the stream broke. After a `closed` message the text carries on
   * in a fresh message - the piece that failed re-sent first, so nothing is lost - unless the run was aborted or
   * `stopped()` says the turn was stopped (a stop press closes the stream the same way, and a stopped turn must never
   * open a new message), and at most `maxContinuations` times. Otherwise the stream counts as not delivered and the
   * closing renders the full reply. A gone message is left out of `parts` and `orphans`: nothing may touch it.
   */
  lifecycle?: { readonly stopped: () => boolean; readonly maxContinuations?: number };
};

/** Fresh messages a `lifecycle` stream may open after Slack closed one under it. */
export const MAX_STREAM_CONTINUATIONS = 2;

export const createSlackStream = (
  makeStreamer: () => Streamer,
  log: (msg: string) => void = () => {},
  options: SlackStreamOptions = {},
): SlackStream => {
  let streamer: Streamer | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  let broke = false;
  /**
   * A rollover could not close its message. What it buffered may never have
   * reached Slack, so the stream cannot claim to have delivered the reply.
   */
  let lost = false;
  let thinkingShown = false;
  let thinkingDone = false;
  let contentShown = false;
  const status = options.status;
  /** Characters appended to the CURRENT message, for the rollover. */
  let used = 0;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const fences = createFenceNormalizer();
  // After the fences: markdown_text is standard Markdown, where mrkdwn `*x*` is italic.
  const emphasis = createEmphasisNormalizer();
  /** Prose out of the fence normaliser, as the Markdown Slack parses. */
  const prose = (text: string): string => emphasis.push(text);
  const proseFlush = (text: string): string => emphasis.push(text) + emphasis.flush();
  const kit = createBlockKitExtractor();

  const cancelPending = (): void => {
    if (pending === undefined) return;
    clearTimeout(pending);
    pending = undefined;
  };

  const v2 = options.lifecycle;
  /** `lifecycle`: the run was aborted (a stop), so no fresh message may open. */
  let aborted = false;
  let continuations = 0;
  /**
   * `lifecycle`: the stream gave up on a dead message. Set before the failure even reaches the chain, so a delta
   * arriving meanwhile opens nothing: a streamer made then and stopped later would open a fresh, empty message
   * (the SDK's `stop()` starts the stream it never flushed), after a stop press too.
   */
  let gaveUp = false;
  /** `lifecycle`: no new message may open once the stream broke or gave up. */
  const mayOpen = (): boolean => !v2 || !(broke || gaveUp);
  const enqueue = (fn: () => Promise<unknown>): void => {
    // `lifecycle`: a broken stream takes no more calls (each delta used to be one more failing append)
    chain = chain.then(v2 ? () => (broke || gaveUp ? undefined : fn()) : fn).catch((e) => {
      if (!broke) log(`stream step failed: ${errMsg(e)}`);
      broke = true;
    });
  };

  /** Per opened message: the streamer, and the text it was sent. */
  const opened: { streamer: Streamer; text: string; live: boolean; gone?: boolean }[] = [];
  /** Message ts already reported through `onOpen`. */
  const announced = new Set<string>();
  const ensure = (): Streamer => {
    if (!streamer) {
      streamer = makeStreamer();
      opened.push({ streamer, text: "", live: false });
    }
    return streamer;
  };

  /**
   * `lifecycle`: the current message takes no more calls. A gone one is also dropped from `parts` and `orphans`;
   * a closed one keeps what it showed (a finished stream message can still be edited).
   */
  const markDead = (kind: "closed" | "gone"): void => {
    const current = opened[opened.length - 1];
    if (current && kind === "gone") current.gone = true;
    streamer = undefined;
    used = 0;
  };

  /**
   * `lifecycle`: whether stopping the current streamer is safe. One that took no append has opened nothing yet, and
   * its `stop()` would open a message (the SDK starts the stream first), so it is dropped instead.
   */
  const stoppable = (): boolean => {
    if (!v2) return true;
    const current = opened[opened.length - 1];
    return current !== undefined && current.streamer === streamer && current.live;
  };

  const isDead = (e: unknown): boolean => {
    const kind = classifySlackError(e);
    return kind === "closed" || kind === "gone";
  };

  /**
   * `lifecycle`: the current message died under an append. Carry on in a fresh message, the failed piece first -
   * again if that one dies too, up to the bound - or, when the turn was stopped, the message is gone or the bound is
   * reached, give up: the piece never reached Slack, so the stream is not delivered and the closing renders it whole.
   */
  const carryOn = async (
    lifecycle: NonNullable<SlackStreamOptions["lifecycle"]>,
    first: unknown,
    args: Parameters<Streamer["append"]>[0],
    cost: number,
  ): Promise<void> => {
    let e = first;
    for (;;) {
      const kind = classifySlackError(e) === "gone" ? "gone" : "closed";
      markDead(kind);
      const may = kind === "closed" && !aborted && !lifecycle.stopped() && continuations < (lifecycle.maxContinuations ?? MAX_STREAM_CONTINUATIONS);
      if (!may) {
        lost = true;
        gaveUp = true;
        throw e;
      }
      continuations += 1;
      log(`stream closed by Slack, carrying on in a fresh message (${continuations})`);
      used = cost;
      try {
        await ensure().append(args);
      } catch (next) {
        if (!isDead(next)) throw next;
        e = next;
        continue;
      }
      record(args);
      announce();
      return;
    }
  };

  /** Close the current message so the next append opens a fresh one. */
  const rollover = async (): Promise<void> => {
    if (!streamer) return;
    try {
      await streamer.stop();
    } catch (e) {
      if (v2 && classifySlackError(e) === "gone") {
        const current = opened[opened.length - 1];
        if (current) current.gone = true;
      }
      // The continuation still goes out, but this message may be blank:
      // `finish` reports the reply as not delivered, so the caller rewrites or posts it whole.
      log(`stream rollover stop failed: ${errMsg(e)}`);
      lost = true;
    }
    streamer = undefined;
    used = 0;
  };

  /**
   * Append to the current message, rolling over first when `cost` would not
   * fit. If Slack still says `msg_too_long` - its accounting is not ours - roll
   * over and try once more rather than breaking the stream for the whole turn.
   */
  const send = async (args: Parameters<Streamer["append"]>[0], cost: number): Promise<void> => {
    if (used > 0 && used + cost > STREAM_CHAR_BUDGET) await rollover();
    used += cost;
    try {
      await ensure().append(args);
    } catch (e) {
      if (v2 && isDead(e)) return carryOn(v2, e, args, cost);
      if (!errMsg(e).includes("msg_too_long") || used === cost) throw e;
      await rollover();
      used = cost;
      await ensure().append(args);
    }
    record(args);
    announce();
  };

  /** Report a message the reply opened, once. */
  const announce = (): void => {
    const ts = streamer?.ts;
    if (ts && !announced.has(ts)) {
      announced.add(ts);
      try {
        options.onOpen?.(ts);
      } catch (e) {
        log(`onOpen failed: ${errMsg(e)}`);
      }
    }
  };

  /** Note what the current message now shows, so it can be rebuilt from its parts. */
  const record = (args: Parameters<Streamer["append"]>[0]): void => {
    const current = opened[opened.length - 1];
    if (!current) return;
    current.live = true;
    if (args.markdown_text) current.text += args.markdown_text;
    for (const c of args.chunks ?? []) {
      const blocks = (c as { type?: string; blocks?: unknown }).type === "blocks" ? (c as { blocks: unknown }).blocks : undefined;
      if (blocks) current.text += `\n\`\`\`blockkit\n${JSON.stringify(blocks)}\n\`\`\`\n`;
    }
  };

  /**
   * Append text, rolling over to a fresh message before Slack would refuse it.
   *
   * The length check happens INSIDE the chain so it sees the real running
   * total: appends are serialised, and deciding outside would race with
   * whatever is still in flight.
   */
  const queueText = (text: string) => {
    if (mayOpen()) ensure();
    enqueue(async () => {
      let rest = text;
      while (rest) {
        if (used >= STREAM_CHAR_BUDGET) await rollover();
        const cut = rolloverCut(rest, STREAM_CHAR_BUDGET - used, used === 0);
        if (cut === 0) {
          await rollover();
          continue;
        }
        const piece = rest.slice(0, cut);
        rest = rest.slice(cut);
        await send({ markdown_text: piece }, piece.length);
      }
    });
  };

  /** Whether any text or block has been queued: until then, blank text opens nothing. */
  let queued = false;
  /** Blank text between two pieces of content, kept to join them and never sent on its own. */
  let blank = "";

  /**
   * Blank text never goes out alone. A "\n" before the first word, or one between two tool
   * steps, opened a message that showed nothing (empty posts in the thread). Before any content it is dropped;
   * after it, it waits and is sent in front of the next piece, so paragraph breaks survive.
   */
  const appendText = (text: string) => {
    if (!text.trim()) {
      if (queued) blank += text;
      return;
    }
    const joined = blank + text;
    blank = "";
    queued = true;
    queueText(joined);
  };

  /**
   * Send a run of blocks as one chunk, in order with the text around it.
   *
   * Slack refuses a block it does not support in a message (`alert` is
   * rejected with `invalid_blocks` even though the SDK types it) or one that
   * breaks its schema (an empty table cell came back `invalid_arguments`), and a
   * refusal would otherwise break the stream for the whole turn: the reply
   * split in two and the table vanished. So a refused chunk is shown as the
   * words it holds instead (its JSON in a code block when it holds none): the
   * content survives, and the rest of the reply keeps streaming.
   */
  const appendBlocks = (blocks: Block[]) => {
    if (blank) queueText(blank);
    blank = "";
    queued = true;
    if (mayOpen()) ensure();
    const chunk = { type: "blocks", blocks } as AnyChunk;
    enqueue(async () => {
      try {
        await send({ chunks: [chunk] }, JSON.stringify(chunk).length);
      } catch (e) {
        if (!/invalid_blocks|invalid_arguments/.test(errMsg(e))) throw e;
        // A refused chunk was never shown, so it is not part of the allowance.
        used = Math.max(0, used - JSON.stringify(chunk).length);
        log(`blocks refused, shown as text: ${errMsg(e)}`);
        const words = blocksToText(blocks);
        const shown = words ? `\n${toSlackMarkdown(words)}\n\n` : `\n\`\`\`\n${JSON.stringify(blocks, null, 2)}\n\`\`\`\n`;
        await send({ markdown_text: shown }, shown.length);
      }
    });
  };

  /**
   * Route extracted segments: prose through the fence normaliser, blocks as a
   * chunk. Whatever the normaliser held back goes out first, or a block would
   * overtake the end of the sentence that introduced it.
   */
  const emitSegments = (segs: Segment[]) => {
    for (const seg of segs) {
      if (seg.kind === "text") {
        const text = prose(fences.push(seg.text));
        if (text) appendText(text);
        continue;
      }
      const held = proseFlush(fences.flush());
      if (held) appendText(held);
      appendBlocks(seg.blocks);
    }
  };

  const completeThinking = () => {
    if (!thinkingShown || thinkingDone) return;
    thinkingDone = true;
    status?.thinking(undefined);
  };

  const showThinking = (title: string) => {
    if (thinkingShown) return;
    thinkingShown = true;
    status?.thinking(title);
  };

  const showThinkingAfter = (title: string, delayMs = THINKING_AFTER_MS) => {
    cancelPending();
    pending = setTimeout(() => {
      pending = undefined;
      // Content beat the timer, so there is nothing to reassure anyone about.
      if (!contentShown) showThinking(title);
    }, delayMs);
    // Never hold the process open for a placeholder.
    (pending as { unref?: () => void }).unref?.();
  };

  /** Push out what the normalisers still hold, so the text shown so far is complete. */
  const flushPipeline = (): void => {
    emitSegments(kit.flush());
    const tail = proseFlush(fences.flush());
    if (tail) appendText(tail);
  };

  /** Set once the answer stopped streaming (`bufferText`): later text is not shown. */
  let buffering = false;
  let bufferedAny = false;

  const forward = (event: LlmStreamEvent): void => {
    cancelPending(); // something arrived, so no placeholder is needed
    completeThinking(); // first real content ends the thinking line
    if (event.type === "text") {
      if (!buffering && options.bufferText?.()) {
        buffering = true;
        // whatever streamed so far ends cleanly where it is
        flushPipeline();
      }
      if (buffering) {
        if (event.delta) bufferedAny = true;
        return;
      }
      const delta = event.delta;
      if (delta) {
        // blank text is no content: it neither counts as shown nor opens a message
        if (delta.trim()) contentShown = true;
        emitSegments(kit.push(delta));
      }
      return;
    }
    // An aborted run is the caller's to narrate (it knows what was at stake);
    // there is no step to draw for it.
    if (event.type === "aborted") return;
    if (event.type === "usage") return;
    contentShown = true;
    const pointer = event.details ? LOG_POINTER.exec(event.details) : null;
    // The status message, not the answer's stream: steps never open it.
    status?.step({
      id: event.id,
      title: event.title,
      state: event.status,
      ...(pointer?.[1] ? { logLine: pointer[1] } : {}),
      ...(event.detail ? { detail: event.detail } : {}),
      ...(event.target || event.command ? { command: event.target ?? event.command } : {}),
      ...(event.output ? { output: event.output } : {}),
    });
  };

  /**
   * Repeats of the same step share one line. A turn that runs the same query
   * five times showed five identical lines; now it shows one, titled
   * "... (5 runs)", that completes when the last of them does.
   *
   * "The same" means the whole input, not the title: titles are clipped,
   * and an MCP call's title is only the tool name, so grouping on it merged
   * five different SQL queries into one line that showed just the first.
   */
  type Group = {
    id: string;
    title: string;
    details?: string;
    detail?: string;
    target?: string;
    command?: string;
    count: number;
    open: number;
    failed: boolean;
  };
  const groups = new Map<string, Group>();
  const groupOf = new Map<string, Group>();
  /**
   * What the run cost. It arrives once, at the very end, and is NOT content:
   * it must never open a stream, end the thinking step, or count as something
   * to show - it is written into the footer after the turn is over.
   */
  let usage: LlmUsage | undefined;
  const runsLabel = (title: string, count: number): string => `${title} (${count} runs)`;
  const groupStep = (g: Group, state: "in_progress" | "complete" | "error", output?: string): LlmStreamEvent => ({
    type: "tool",
    id: g.id,
    title: runsLabel(g.title, g.count),
    status: state,
    ...(g.details ? { details: g.details } : {}),
    ...(g.detail ? { detail: g.detail } : {}),
    ...(g.target ? { target: g.target } : {}),
    ...(g.command ? { command: g.command } : {}),
    ...(output ? { output } : {}),
  });

  /** The event to show for a tool step, or undefined when its group's line already covers it. */
  const grouped = (event: Extract<LlmStreamEvent, { type: "tool" }>): LlmStreamEvent | undefined => {
    if (event.status === "in_progress") {
      if (groupOf.has(event.id)) return event;
      // details is a log pointer that differs per call, so it is no part of the key
      const key = event.command ?? event.title;
      const g = groups.get(key);
      if (!g) {
        const fresh = {
          id: event.id,
          title: event.title,
          details: event.details,
          detail: event.detail,
          target: event.target,
          command: event.command,
          count: 1,
          open: 1,
          failed: false,
        };
        groups.set(key, fresh);
        groupOf.set(event.id, fresh);
        return event;
      }
      groupOf.set(event.id, g);
      g.count += 1;
      g.open += 1;
      return groupStep(g, "in_progress");
    }
    const g = groupOf.get(event.id);
    if (!g) return event;
    g.open = Math.max(0, g.open - 1);
    g.failed ||= event.status === "error";
    if (g.count === 1) return event;
    if (g.open > 0) return undefined;
    return groupStep(g, g.failed ? "error" : "complete", event.output);
  };

  let holding = options.holdUntilWorking === true;
  let held = "";

  const sink: LlmStreamSink = (event: LlmStreamEvent) => {
    if (event.type === "aborted") aborted = true;
    // Kept for the footer and nothing else: it must not open a stream, end the
    // thinking line, or count as content, all of which `forward` would do.
    if (event.type === "usage") {
      usage = event.usage;
      return;
    }
    // Hidden actions (reacting, remembering, anything on the local host) leave no
    // trace here: no line, and they do not count as content or end the thinking line.
    if (event.type === "tool" && isHiddenAction(event.command)) return;
    if (event.type === "tool") {
      const shown = grouped(event);
      if (!shown) return;
      event = shown;
    }
    if (holding) {
      if (event.type === "aborted") return;
      if (event.type === "text") {
        held += event.delta;
        if (held.trim().length <= MAX_SILENCE_NOTE) return;
      }
      holding = false;
      const text = held;
      held = "";
      if (event.type === "text") {
        forward({ type: "text", delta: text });
        return;
      }
      if (text) forward({ type: "text", delta: text });
    }
    forward(event);
  };

  return {
    sink,
    showThinking,
    showThinkingAfter,
    get started() {
      // `lifecycle` lets go of a dead message's streamer, yet Slack opened it
      return v2 ? opened.length > 0 : streamer !== undefined;
    },
    get ts() {
      return streamer?.ts;
    },
    get usage() {
      return usage;
    },
    get parts() {
      return opened.flatMap((o) => (o.live && !o.gone && o.streamer.ts ? [{ ts: o.streamer.ts, text: o.text }] : []));
    },
    get orphans() {
      const kept = new Set(opened.flatMap((o) => (o.live && o.streamer.ts ? [o.streamer.ts] : [])));
      return opened.flatMap((o) => (!o.live && !o.gone && o.streamer.ts && !kept.has(o.streamer.ts) ? [o.streamer.ts] : []));
    },
    abandon: async () => {
      cancelPending();
      completeThinking();
      // A queued, dropped or stopped turn says nothing, so its steps go with it, failures too.
      await status?.end({ discard: true });
      if (!streamer) return {};
      try {
        await chain;
      } catch {
        // already swallowed into `broke`
      }
      // `lifecycle`: a message Slack closed was let go while the chain ran, and is never stopped
      const current = streamer;
      if (!current || !stoppable()) return {};
      const ts = current.ts;
      try {
        await current.stop();
      } catch {
        // closing a stream nobody will read is not worth reporting
      }
      return contentShown ? {} : { emptyTs: ts };
    },
    finish: async () => {
      cancelPending();
      completeThinking();
      // The status message is NOT ended here: whether a failed step is worth keeping depends on
      // whether the reply survives, which the caller decides (see `app.ts`).
      if (!buffering) flushPipeline();
      try {
        await chain;
      } catch {
        // chain already swallows errors into `broke`
      }
      if (!streamer) return false;
      if (!stoppable()) return false;
      try {
        await streamer.stop();
      } catch (e) {
        const kind = v2 ? classifySlackError(e) : "other";
        if (kind === "gone") markDead(kind);
        // `lifecycle`: Slack closing the stream first is expected and handled (the closing rewrites from the full reply)
        log(kind === "closed" ? "stream already closed by Slack at stop, the reply is rewritten whole" : `stream stop failed: ${errMsg(e)}`);
        return false;
      }
      // text held back by `bufferText` never reached Slack, so the stream did not deliver the reply
      return contentShown && !broke && !lost && !bufferedAny;
    },
  };
};
