/**
 * `runTurn`: a turn started from outside the Slack handler (a watch, a loop
 * fire, `tell`, the stale-promise sweep, an Orca question, `mindful`). It goes
 * through the ordinary respond path - same queue, same session, same role
 * checks - and posts what comes back, signed with the cost and with what
 * started it (`trigger`, named by the sender; never guessed from the text).
 */
import type { FooterUsage } from "../domain/usageFooter.ts";
import type { InternalKind } from "../domain/internalMessages.ts";
import type { WatchGrant } from "../domain/writeTargets.ts";
import { isSilenceNote } from "../domain/silence.ts";
import { syntheticTs } from "../domain/slackLinks.ts";
import type { HandleResult, InboundMessage } from "./handleMessage.ts";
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
  /** A fired watch the owner created in their own turn: where its turn may write (`domain/writeTargets.ts`). */
  watchGrant?: WatchGrant;
};

export const createTurnRunner =
  (d: {
    respond: (inbound: InboundMessage) => Promise<HandleResult>;
    post: SlackAdminPort["post"];
    clock: () => number;
    /** The model a loop's fire runs on. */
    loopModel: () => string | undefined;
  }) =>
  async ({ channelId, threadTs, slackUserId, text, keepSession, unprompted, loop, hold, reportRan, reportCut, inboxRowId, trigger, watchGrant }: TurnRequest) => {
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
      ...(watchGrant ? { watchGrant } : {}),
      // A loop's fire runs on Sonnet; replies a person types in its DM thread are ordinary turns.
      model: loop ? d.loopModel() : undefined,
    });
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
    }
    if (reportCut) return { text: "", ran: true, ...(result.kind === "reply" && result.acts ? { acts: result.acts } : {}) };
  };
