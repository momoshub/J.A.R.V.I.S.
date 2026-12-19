/**
 * `reaction_added`: the owner's message reactions, unfollow by reaction and
 * the access-request decision.
 */
import { decideAccessRequest, type ReplayRequest } from "../../application/accessRequests.ts";
import { actOnMessageReaction, messageActionFor } from "../../application/messageReactions.ts";
import { unfollowOnReaction } from "../../application/followReaction.ts";
import { logAndIgnore } from "../../application/ignoredError.ts";
import { syntheticTs, type ListenerContext } from "./appShared.ts";

/** Registers the `reaction_added` listener. */
export const registerReactionHandlers = ({ app, deps, log, handle, asClient }: ListenerContext): void => {
  // The owner reacting on an access-request notice decides it; the owner
  // reacting on one of the bot's messages moves or deletes it.
  app.event("reaction_added", async ({ event, client, context }) => {
    const e = event as {
      user?: string;
      reaction?: string;
      item?: { type?: string; channel?: string; ts?: string };
    };
    if (!e.user || !e.reaction || e.item?.type !== "message" || !e.item.channel || !e.item.ts) return;
    if (messageActionFor(e.reaction)) {
      try {
        const outcome = await actOnMessageReaction(deps, {
          slackUserId: e.user,
          reaction: e.reaction,
          channel: e.item.channel,
          ts: e.item.ts,
        });
        if (outcome.kind === "format_flagged") {
          const channelId = e.item.channel;
          await handle({
            channelId,
            userId: e.user,
            teamId: context.teamId,
            text: outcome.prompt,
            threadTs: outcome.threadTs,
            messageTs: syntheticTs(),
            client: asClient(client),
            say: (m) =>
              client.chat.postMessage({
                channel: channelId,
                text: m.text,
                thread_ts: m.thread_ts ?? outcome.threadTs,
                ...(m.blocks ? { blocks: m.blocks } : {}),
              }),
          });
        }
        if (outcome.kind === "notice_skipped") {
          await client.chat
            .postEphemeral({ channel: e.item.channel, user: e.user, thread_ts: outcome.threadTs, text: outcome.notice })
            .catch(logAndIgnore("format fix notice skipped"));
        }
        log(`message reaction ${e.reaction} on ${e.item.channel}/${e.item.ts}: ${outcome.kind}${outcome.kind === "ignored" ? ` (${outcome.why})` : ""}`);
      } catch (err) {
        log(`message reaction failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    try {
      const unfollow = await unfollowOnReaction(deps, {
        slackUserId: e.user,
        reaction: e.reaction,
        channel: e.item.channel,
        ts: e.item.ts,
      });
      if (unfollow.kind === "unfollowed") {
        log(`follow off by reaction channel=${e.item.channel} thread=${unfollow.threadTs}`);
        return;
      }
    } catch (err) {
      log(`follow-off reaction failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      // An approved person's original message is answered through the same
      // intake an allowed user's message takes, fetched by ts so it is the
      // whole text and not the excerpt the owner was shown.
      const replay: ReplayRequest = async (req) => {
        const original = req.messageTs ? await deps.slack?.lookup?.(req.channelId, req.messageTs) : undefined;
        if (original?.userId && original.userId !== req.slackUserId) throw new Error("original message is not theirs");
        const text = original?.text.trim() || req.text;
        if (!text) throw new Error("nothing stored to answer");
        const messageTs = req.messageTs || syntheticTs();
        await handle({
          channelId: req.channelId,
          userId: req.slackUserId,
          teamId: context.teamId,
          text,
          threadTs: req.threadTs || messageTs,
          messageTs,
          client: asClient(client),
          say: (m) =>
            client.chat.postMessage({
              channel: req.channelId,
              text: m.text,
              thread_ts: m.thread_ts ?? (req.threadTs || messageTs),
              ...(m.blocks ? { blocks: m.blocks } : {}),
            }),
        });
      };
      const outcome = await decideAccessRequest(
        deps,
        { slackUserId: e.user, reaction: e.reaction, channel: e.item.channel, ts: e.item.ts },
        replay,
      );
      if (outcome.kind !== "ignored") {
        log(`access ${outcome.kind} for ${outcome.request.slackUserId}${outcome.kind === "approved" ? (outcome.replayed ? ", original message answered" : ", replay fell back to the ack") : ""}`);
      }
    } catch (err) {
      log(`access request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
};
