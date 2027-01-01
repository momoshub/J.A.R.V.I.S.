/**
 * `runTurn`: a turn started from outside the Slack handler (a watch, a loop
 * fire, `tell`, the stale-promise sweep, an Orca question, `mindful`). It goes
 * through the ordinary respond path - same queue, same session, same role
 * checks - and posts what comes back, signed with the cost and with what
 * started it (`trigger`, named by the sender; never guessed from the text).
 *
 * While it runs it shows the same status message a typed turn does (its tool steps) and puts the thread's agent
 * session in `processing`, so Slack draws its stop button (`turnStatus`). Its answer is still posted once at the
 * end, never streamed. A loop's fire and a held turn show none: their reply goes back to the caller, which may post
 * nothing at all.
 */
import type { FooterUsage } from "../domain/usageFooter.ts";
import type { InternalKind } from "../domain/internalMessages.ts";
import type { TurnKind } from "../domain/turnRouting.ts";
import type { WatchGrant } from "../domain/writeTargets.ts";
import { turnSourceOf, type TurnSource } from "../domain/statusSteps.ts";
import { isSilenceNote } from "../domain/silence.ts";
import { syntheticTs } from "../domain/slackLinks.ts";
import type { HandleResult, InboundMessage } from "./handleMessage.ts";
import type { LlmStreamSink } from "./ports.ts";
import { logAndIgnore } from "./ignoredError.ts";
import { loopReplyOf } from "./loops.ts";
import type { SlackAdminPort } from "./slackAdmin.ts";

export type TurnRequest = {
  channelId: string;
  threadTs: string;
  slackUserId: string;
  text: string;
  keepSession?: boolean;
  unprompted?: boolean;
  loop?: boolean;
  hold?: boolean;
  /**
   * With `hold`: answer `{ text, ran, usage }` always, where `ran` says the turn really ran (a reply, a silent NO_REPLY
   * included) and not that it was ignored or cut for a restart, which `hold` alone reports as nothing, like a silence, `cut` that a restart cut it (its inbox row is run again by the next process), and `usage` is what the turn cost when the model reported it.
   */
  reportRan?: boolean;
  /**
   * Answer `{ cut: true }` when a restart cut the turn (it is run again by the next process); otherwise, once the reply is posted
   * as usual, `{ text: "", ran, acts? }`: whether the turn really ran, and what it did that picks its thread back up (for the stall guard).
   */
  reportCut?: boolean;
  /** The gateway inbox row the turn answers, so a restart can cut it and the next process runs the message again. */
  inboxRowId?: number;
  /** What the bot's own sender is, for the reply's footer. */
  trigger?: InternalKind;
  /** The turn's kind when no trigger names it (the background-cut hand-back: `background`), for turn routing. */
  turnKind?: TurnKind;
  /** A fired watch the owner created in their own turn: where its turn may write (`domain/writeTargets.ts`). */
  watchGrant?: WatchGrant;
  /** A `watch worker` hand-back (set by the watcher): its status message says `processing message from worker…`. */
  worker?: boolean;
};

/**
 * One bot-started turn's live status: `sink` takes the turn's stream events (only its tool steps are shown, never
 * its text) and `end` lands the final state and puts the session back to idle. `discard`: the turn posted no reply
 * (stopped, silent, failed), so its steps go with it, failures too. Undefined when there is nowhere to show it.
 */
export type TurnStatusPort = (where: { channelId: string; threadTs: string; source?: TurnSource }) =>
  | { sink: LlmStreamSink; end: (opts: { discard: boolean }) => Promise<void> }
  | undefined;

export const createTurnRunner =
  (d: {
    respond: (inbound: InboundMessage, sink?: LlmStreamSink) => Promise<HandleResult>;
    post: SlackAdminPort["post"];
    clock: () => number;
    /** The model a loop's fire runs on. */
    loopModel: () => string | undefined;
    /** The status message and stop button of a turn nobody typed; absent, it runs with neither. */
    turnStatus?: TurnStatusPort;
  }) =>
  async ({ channelId, threadTs, slackUserId, text, keepSession, unprompted, loop, hold, reportRan, reportCut, inboxRowId, trigger, turnKind, watchGrant, worker }: TurnRequest) => {
    // Not for a loop's fire or a held turn: the caller decides whether anything is posted at all.
    // The footer says what started it (`processing message from watch…`), from what the sender named.
    const source = turnSourceOf({ trigger, turnKind, worker });
    const live = loop || hold ? undefined : d.turnStatus?.({ channelId, threadTs, ...(source ? { source } : {}) });
    // Whether the turn's steps go with it: only a reply that is really posted keeps them (collapsed to failures).
    // Deliberately true on a throw too: the failure is logged and reported elsewhere, and a status message left
    // standing in the thread with no answer under it reads as a turn still running.
    let discard = true;
    try {
      const result = await d.respond({
        channelId,
        slackUserId,
        text,
        threadTs,
        messageTs: syntheticTs(d.clock()),
        viaSlash: false,
        following: false,
        keepSession,
        unprompted,
        ...(inboxRowId !== undefined ? { inboxRowId } : {}),
        trigger,
        ...(turnKind ? { turnKind } : {}),
        ...(watchGrant ? { watchGrant } : {}),
        // A loop's fire runs on Sonnet; replies a person types in its DM thread are ordinary turns.
        model: loop ? d.loopModel() : undefined,
        // The status only watches the run: its answer is still `complete`'s, posted below, never a stream's fragment.
        ...(live ? { observeOnly: true as const } : {}),
      }, live?.sink);
      // A turn nobody watched live can still answer with a note about not
      // answering; posted, it reads as the whole reply.
      // A loop's fire: the runner posts it (with its header and its own
      // `triggered by loop`) or not at all.
      if (hold && reportRan) {
        const usage: FooterUsage | undefined = result.kind === "reply" ? result.usage : undefined;
        return {
          text: result.kind === "ignored" ? "" : (loopReplyOf(result.text)?.text ?? ""),
          ran: result.kind !== "ignored",
          ...(result.kind === "ignored" && result.cut ? { cut: true } : {}),
          ...(usage ? { usage } : {}),
        };
      }
      if (hold) return result.kind === "ignored" ? undefined : loopReplyOf(result.text);
      if (reportCut && result.kind === "ignored" && result.cut) return { text: "", cut: true };
      if (reportCut && result.kind === "ignored") return { text: "", ran: false };
      if (result.kind !== "ignored" && result.text.trim() && !isSilenceNote(result.text)) {
        // Signed with what the turn cost, as a reply streamed live would be.
        await d.post(
          channelId,
          result.text,
          threadTs,
          result.kind === "reply" ? result.by : undefined,
          result.kind === "reply" ? result.usage : undefined,
          result.kind === "reply" ? result.trigger : undefined,
        );
        discard = false;
      }
      if (reportCut) return { text: "", ran: true, ...(result.kind === "reply" && result.acts ? { acts: result.acts } : {}) };
    } finally {
      // Every path ends it: a reply, a silence, a stopped or cut turn, and a turn that threw.
      await live?.end({ discard }).catch(logAndIgnore("end the status of a bot-started turn"));
    }
  };
