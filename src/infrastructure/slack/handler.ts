/**
 * Message intake: `createHandler` turns an `Incoming` into a turn (access,
 * streaming or one-shot posting, status message, footer) and answers it.
 */
import { createLabelPicker } from "../../domain/thinkingLabels.ts";
import { respond } from "../../application/respond.ts";
import { commandLineOf } from "../../application/commands.ts";
import { annotateGroups, annotateMentions, extractGroupIds, extractMentionIds } from "../../domain/mentions.ts";
import { isTimeout } from "../../domain/threadSession.ts";
import { toMrkdwn } from "../../domain/slackFormat.ts";
import { endsInFence, type StyleFixPart } from "../../domain/styleFix.ts";
import { MAX_BLOCKS, readableText, toBlockMessage } from "../../domain/blockKit.ts";
import { formatBatchInput } from "../../domain/followGate.ts";
import { collapsedBlocks } from "../../domain/collapseSteps.ts";
import { usageFooter } from "../../domain/usageFooter.ts";
import { footerLine, footerUpdate, signedText, SIGNATURES, withFooter } from "../../domain/messageFooter.ts";
import { isSilenceNote, OWED_ANSWER_STEER, owedAnswerLost } from "../../domain/silence.ts";
import { closingLogLine, closingReply, type ClosingOutcome } from "../../domain/selfPost.ts";
import { createSlackStream, STREAM_CHAR_BUDGET, type Streamer } from "./stream.ts";
import { planClosing } from "../../domain/replyRender.ts";
import { sessionThreadKey } from "../../domain/agentSession.ts";
import { runRender, type RenderClient } from "./renderer.ts";
import type { StatusMessage } from "./statusMessage.ts";
import { createTurnStatus } from "./turnStatus.ts";
import { ignoreQuietly, logAndIgnore } from "../../application/ignoredError.ts";
import { GROUP_NAMES_TTL_MS, fetchDisplayName, fetchGroupHandles, idleSession, mutedAway, type Deps, type Incoming, type SlackAppConfig, type SlackClient } from "./appShared.ts";

/**
 * Build the transport-agnostic message handler. Exported so it can be tested
 * with fake clients/streamers without standing up a real Slack connection.
 */
export const createHandler =
  (config: SlackAppConfig, deps: Deps, log: (msg: string) => void) => {
  // Cache resolved display names across messages for this connection.
  const nameCache = new Map<string, string | undefined>();
  const resolveName = async (client: SlackClient, id: string): Promise<string | undefined> => {
    if (nameCache.has(id)) return nameCache.get(id);
    const name = await fetchDisplayName(client, id);
    nameCache.set(id, name);
    return name;
  };
  // User-group handles, one `usergroups.list` kept for GROUP_NAMES_TTL_MS (a failure too).
  let groups: { at: number; handles: ReadonlyMap<string, string> } | undefined;
  const groupHandles = async (client: SlackClient): Promise<ReadonlyMap<string, string>> => {
    if (groups && Date.now() - groups.at < GROUP_NAMES_TTL_MS) return groups.handles;
    const handles = await fetchGroupHandles(client, log);
    groups = { at: Date.now(), handles };
    return handles;
  };
  // Annotate every `<@ID>` and `<!subteam^ID>` in the text with the resolved name for the model.
  const annotate = async (client: SlackClient, text: string): Promise<string> => {
    await Promise.all(extractMentionIds(text).map((id) => resolveName(client, id)));
    const named = annotateMentions(text, (id) => nameCache.get(id));
    if (extractGroupIds(named).length === 0) return named;
    const handles = await groupHandles(client);
    return annotateGroups(named, (id) => handles.get(id));
  };

  return async (msg: Incoming): Promise<void> => {
    // Also here, not only at the intake: a batch the follow gate buffered
    // before the mute, a button press and a reaction all arrive this way.
    if (mutedAway(deps.mutes, config.commandPrefix, msg.channelId, msg.threadTs, msg.text)) {
      log(`mute drop channel=${msg.channelId} thread=${msg.threadTs} user=${msg.userId}`);
      return;
    }
    // The owner writing to the coordinator (a reply under one of its messages, or a message that opens with its name, in their
    // DM) is answered by the coordinator itself, on its own session and signed with its name, not by a normal thread turn.
    // Only what a person typed counts: no followed thread's chatter, no bot's message, no command line (a command typed there is a command).
    if (msg.typed && !msg.following && !msg.viaBot && !msg.batch?.length && deps.coordinator && commandLineOf(msg.text, config.commandPrefix) === undefined) {
      const took = await deps.coordinator
        .chat({ channelId: msg.channelId, userId: msg.userId, threadTs: msg.threadTs, messageTs: msg.messageTs, text: msg.text, ...(msg.inbox ? { inboxRowId: msg.inbox.rowId } : {}) })
        .catch((e: unknown) => {
          log(`coordinator chat failed, the message goes to the normal bot: ${e instanceof Error ? e.message : String(e)}`);
          return false;
        });
      if (took) {
        log(`coordinator chat user=${msg.userId} channel=${msg.channelId} thread=${msg.threadTs}`);
        return;
      }
    }
    const displayName = await resolveName(msg.client, msg.userId);
    const batched = msg.batch && msg.batch.length > 1 ? msg.batch : undefined;
    // One input for the whole batch, in order, each line under its author.
    const text = batched
      ? formatBatchInput(
          await Promise.all(
            batched.map(async (b) => ({
              author: (await resolveName(msg.client, b.userId)) ?? `<@${b.userId}>`,
              text: await annotate(msg.client, b.text),
            })),
          ),
        )
      : await annotate(msg.client, msg.text);

    // When following, held until the turn is plainly working: most of those
    // say nothing, and a stream opened up front is in the channel before
    // anyone can check it is not a note about staying quiet.
    let streamOpened = false;
    // True when the stream opened after this turn's run was already untracked,
    // so the registry never saw it and the finally below has to say so.
    let openedUntracked = false;
    // One picker per turn: each status update shows a random label, never the one just shown.
    const pickLabel = createLabelPicker(config.thinkingLabels);
    // The thinking line's own title (shown only when no status message carries the placeholder): its pick is independent.
    const pickThinking = createLabelPicker(config.thinkingLabels);
    // The turn's tool steps: one message of their own in the thread, apart from
    // the answer's stream. Posted when the first step is worth showing, deleted
    // (or collapsed to its failures) when the turn ends.
    // Posting it puts the session in `processing` (Slack draws its stop button), which a turn that only runs tools
    // would otherwise never be, as no stream opens for it (`turnStatus.ts`, shared with bot-started turns).
    const turnStatus = config.streamUpdates
      ? createTurnStatus({
          client: msg.client,
          channelId: msg.channelId,
          ...(msg.threadTs ? { threadTs: msg.threadTs } : {}),
          label: pickLabel,
          // A message that reached the handler is a person's (or another bot's post in the thread): plain `processing message…`.
          source: "person",
          ...(deps.statusMessages ? { statusMessages: deps.statusMessages } : {}),
          ...(config.statusDeleteDelayMs !== undefined ? { deleteDelayMs: config.statusDeleteDelayMs } : {}),
          ...(config.statusMinIntervalMs !== undefined ? { minIntervalMs: config.statusMinIntervalMs } : {}),
          log,
        })
      : undefined;
    const status: StatusMessage | undefined = turnStatus?.status;
    // The run ticket of this turn, known once it starts: what the turn posted into its thread is keyed by it.
    let runTicketOfTurn: string | undefined;
    const makeStream = () =>
      config.streamUpdates
      ? createSlackStream(
          () =>
            msg.client.chatStream({
              channel: msg.channelId,
              thread_ts: msg.threadTs,
              recipient_user_id: msg.userId,
              recipient_team_id: msg.teamId,
            }) as Streamer,
          log,
          {
            ...(status ? { status } : {}),
            // A turn that has posted into its own thread no longer streams its answer live: its closing reply
            // is dropped unless it keeps it, which only the end of the turn tells (see the decision below).
            bufferText: () => runTicketOfTurn !== undefined && (deps.selfPosts?.posts(runTicketOfTurn).length ?? 0) > 0,
            holdUntilWorking: msg.following === true,
            // `RENDERER_V2`: a stream Slack closed mid-turn carries on in a fresh message, never after a stop press
            // (which closes the stream the same way, after marking the run `stopping`); no registry, no carrying on.
            ...(config.rendererV2
              ? {
                  lifecycle: {
                    stopped: () =>
                      !deps.runs ||
                      deps.runs
                        .inThread(sessionThreadKey(msg.channelId, msg.threadTs ?? msg.messageTs))
                        .some((r) => r.messageTs === msg.messageTs && r.state === "stopping"),
                  },
                }
              : {}),
            // Remember where the reply is being written, so a crash mid-stream
            // can be tidied up by the next process instead of left half done.
            // And which turn it belongs to, so a stop press closes only the
            // stream of the turn it stopped.
            onOpen: (ts: string) => {
              streamOpened = true;
              if (msg.inbox && config.inbox) config.inbox.recordStream(msg.inbox.rowId, msg.channelId, ts);
              if (deps.runs && !deps.runs.streamOpened(msg.channelId, msg.messageTs, ts)) openedUntracked = true;
            },
          },
        )
      : undefined;
    // `let`: the owed-answer retry takes turn 1's stream back and runs turn 2 on a fresh one.
    let stream = makeStream();

    // Arm a thinking step for streamable, non-command messages. It only appears
    // if the turn is still silent a few seconds in - how long the answer takes
    // is the thing worth reassuring about, and message length never predicted it.
    // Not when following: nobody asked, so nobody is waiting, and a "thinking"
    // card in a channel announces a turn that is quite likely to say nothing.
    // Armed when the turn starts, not on arrival: a message queued behind a
    // running turn would otherwise open its reply above that turn's answer.
    const armThinking =
      stream && deps.llm.stream && !msg.following && commandLineOf(text, config.commandPrefix) === undefined
        ? () => stream?.showThinkingAfter(pickThinking(), config.thinkingAfterMs)
        : undefined;

    let turnTicket: string | undefined;
    // Set when the turn's reply is dropped or empty: its steps (failures too) are then deleted, not collapsed.
    let discardStatus = false;
    // How the closing reply ended, logged once in `finally` (set on every path past `respond`).
    let closingOutcome: ClosingOutcome | undefined;
    // The thread-too-long heads-up of a reply that really posts: its own message after the reply (never part of the
    // reply's text, which silence detection reads, and never lost to a reply that rolled over into several messages).
    let noticeDue: string | undefined;
    let closingPosts = 0;
    let closingLength = 0;
    let retried = false;
    try {
      const runTurn = (turnText: string, extra: { composed?: true } = {}) =>
        respond(
          deps,
          {
            channelId: msg.channelId,
            slackUserId: msg.userId,
            text: turnText,
            ...extra,
            displayName,
            threadTs: msg.threadTs,
            messageTs: msg.messageTs,
            viaSlash: false,
            following: msg.following === true,
            ...(msg.viaBot ? { viaBot: true } : {}),
            ...(msg.mentioned ? { mentioned: true } : {}),
            ...(batched ? { batched: true } : {}),
            // what people actually typed, for the linked-thread relay: the buffered batch item by item, else this message
            ...(msg.typed
              ? { humanMessages: msg.batch?.length ? msg.batch : [{ userId: msg.userId, text: msg.text, messageTs: msg.messageTs }] }
              : {}),
            interrupted: (msg.inbox?.attempt ?? 1) > 1,
            ...(msg.inbox ? { inboxRowId: msg.inbox.rowId } : {}),
          },
          stream?.sink,
          armThinking,
          (ticket) => {
            runTicketOfTurn = ticket;
          },
        );
      let result = await runTurn(text);
      // A turn that reacted and ended in NO_REPLY on a message that asks for something owes that person an answer, and
      // the sentinel is dropped below: ask once more, on the same session, for a real reply.
      if (
        result.kind === "reply" &&
        owedAnswerLost({
          reply: result.text,
          ownPosts: result.turn ? (deps.selfPosts?.posts(result.turn) ?? []).length : 0,
          addressed: msg.typed === true && !msg.following,
          text: msg.text,
        })
      ) {
        log(`owed answer lost to NO_REPLY, asking once more channel=${msg.channelId} thread=${msg.threadTs ?? "-"}`);
        // Turn 1's stream already shows its closing text (NO_REPLY, maybe after narration): take every message of it
        // back and run turn 2 on a fresh stream, so the closing code only ever sees turn 2.
        if (stream) {
          await stream.finish().catch(ignoreQuietly("finish stream before retry"));
          await dropQuiet(msg, [...stream.parts, ...stream.orphans.map((ts) => ({ ts }))], log);
          stream = makeStream();
        }
        retried = true;
        const again = await runTurn(OWED_ANSWER_STEER, { composed: true });
        if (again.kind === "reply") result = again;
      }
      log(`handled user=${msg.userId} channel=${msg.channelId} kind=${result.kind}`);
      if (result.kind === "reply") turnTicket = result.turn;
      if (result.kind === "ignored") {
        // Queued, dropped, or not for us. Returning here used to leave the
        // armed "thinking" timer to fire a few seconds later into a turn that
        // no longer existed - which is where a busy thread collected a row of
        // placeholder cards that never completed.
        const { emptyTs } = (await stream?.abandon()) ?? {};
        if (emptyTs) await deps.slack?.remove(msg.channelId, emptyTs).catch(ignoreQuietly("remove empty placeholder"));
        // A stopped turn that said nothing has no answer to keep, and a
        // message with no words reads as a blank reply.
        await dropQuiet(msg, stream?.parts.filter((p) => p.ts !== emptyTs && isQuiet(p.text)) ?? [], log);
        return;
      }

      // If the reply streamed successfully, Slack already has it; otherwise post.
      // An empty reply means the command already delivered itself into the thread
      // (e.g. review posts progress + result directly), so post nothing more.
      // Always finish, started or not: an unfired placeholder timer is still
      // armed, and only finishing cancels it.
      // A turn that ends here without a reply of its own (stopped, nothing to say) is `dropped-no-reply`.
      closingOutcome = "dropped-no-reply";
      const streamed = stream ? await stream.finish() : false;
      const parts = stream?.parts ?? [];
      // A stream that broke may have opened a message it never wrote into. That
      // one is blank, so it goes before the reply is rewritten or posted whole.
      // (`RENDERER_V2` plans that with the rest of the closing)
      if (!streamed && !config.rendererV2) await dropQuiet(msg, (stream?.orphans ?? []).map((ts) => ({ ts })), log);
      // A turn that posted its answer into this thread itself does not stream a closing reply: the stream stops
      // at its first post (`bufferText`, so nothing of the closing reply is ever shown only to be deleted), and
      // every stream message goes - the narration that streamed before the post - while the messages the turn
      // posted are never touched. Only the posts of THIS turn
      // count (keyed by its run ticket). Such a turn corrects or adds through chat.update on its own post.
      // A turn that closed with NO_REPLY is dropped too, even when its stream already shows some narration.
      const posted = result.kind === "reply" && result.turn ? (deps.selfPosts?.posts(result.turn) ?? []) : [];
      const closing = closingReply(result.text, posted);
      closingPosts = posted.length;
      closingLength = result.kind === "reply" ? result.text.length : 0;
      closingOutcome = result.kind === "reply" ? "posted" : "dropped-no-reply";
      // The reply goes into the turn's own thread, so it is signed.
      const footer = footerLine(
        (result.kind === "reply" ? result.by : undefined) ?? SIGNATURES.jarvis,
        stream?.usage ? usageFooter(stream.usage) : undefined,
        result.kind === "reply" ? result.trigger : undefined,
      );
      if (config.rendererV2) {
        // One renderer owns the closing (`domain/replyRender.ts` decides, `renderer.ts` runs it): every message is
        // cut to Slack's size, a message that is gone is never touched, and the reply is never lost.
        const plan = planClosing({
          kind: result.kind,
          text: result.text,
          ownPosts: posted,
          streamed,
          parts,
          orphans: stream?.orphans ?? [],
          footer,
          styled: (text, part) => deps.styleFix?.(text, part) ?? text,
        });
        closingOutcome = plan.outcome;
        discardStatus = plan.discardStatus;
        if (closing.kind !== "drop" && !isSilenceNote(result.text)) noticeDue = result.kind === "reply" ? result.contextNotice : undefined;
        const client: RenderClient = {
          update: (ts, body) => msg.client.chat.update({ channel: msg.channelId, ts, ...body }),
          remove: async (ts) => msg.client.chat.delete?.({ channel: msg.channelId, ts }),
          post: (body) => msg.say({ ...body, thread_ts: msg.threadTs }),
          footOwnPost: (ts) => footSelfPost(msg, ts, footer, log),
        };
        closingOutcome = (await runRender(client, plan.actions, log)) ?? plan.outcome;
        return;
      }
      if (closing.kind === "drop" || isSilenceNote(result.text)) {
        closingOutcome = isSilenceNote(result.text) ? "dropped-silence-note" : "dropped-own-post";
        discardStatus = true;
        // The footer would have gone on the closing reply: with the reply dropped, the turn's last own post carries it.
        const last = closing.kind === "drop" ? posted.at(-1) : undefined;
        if (last) await footSelfPost(msg, last.ts, footer, log);
        return dropQuiet(msg, parts, log);
      }
      const replyText = closing.text;
      noticeDue = result.kind === "reply" ? result.contextNotice : undefined;
      const fail = (e: unknown) => log(`collapse failed: ${e instanceof Error ? e.message : String(e)}`);
      // The voice rules (`STYLE_FIX_RULES`) on every message this rewrite puts up. Not mid-stream: a chunk can
      // cut a word, so the fix lands here, in the end-of-turn rewrite that already adds the footer.
      const styled = (text: string, part?: StyleFixPart) => deps.styleFix?.(text, part) ?? text;
      const tidy = (raw: string, withTail: boolean, asWords = false, part?: StyleFixPart) => {
        const text = styled(raw, part);
        const tailFooter = withTail ? footer : undefined;
        // `asWords`: Slack refused the blocks, so send what they said - never
        // the raw ```blockkit fence.
        const body = toMrkdwn(asWords ? readableText(text) : text);
        const rich = asWords ? undefined : toBlockMessage(text, toMrkdwn);
        const tail = collapsedBlocks("", undefined, tailFooter);
        // The fence may already hold Slack's 50; the tail must still fit.
        const blocks = rich?.blocks
          ? [...rich.blocks.slice(0, MAX_BLOCKS - tail.length), ...tail]
          : collapsedBlocks(body, undefined, tailFooter);
        return { text: rich?.text ?? body, blocks };
      };
      /**
       * Rewrite a message of this reply. Blocks Slack refuses are retried as
       * their words, so a refused block costs the block, not the footer or the
       * rewrite of the message.
       */
      const updateTidy = (ts: string, text: string, withTail: boolean, part?: StyleFixPart) =>
        msg.client.chat.update({ channel: msg.channelId, ts, ...tidy(text, withTail, false, part) }).catch((e: unknown) => {
          if (!/invalid_blocks|invalid_arguments/.test(e instanceof Error ? e.message : String(e))) throw e;
          log(`rewrite refused, retrying as words: ${e instanceof Error ? e.message : String(e)}`);
          return msg.client.chat.update({ channel: msg.channelId, ts, ...tidy(text, withTail, true, part) });
        });
      /** Put the whole answer on the first message the stream opened, and drop the rest. */
      const rewriteDeadStream = async (): Promise<boolean> => {
        const [first, ...rest] = parts;
        if (!first) return false;
        const rewritten = await updateTidy(first.ts, replyText, true)
          .then(() => true)
          .catch((e: unknown) => {
            log(`rewrite of dead stream failed: ${e instanceof Error ? e.message : String(e)}`);
            return false;
          });
        if (!rewritten) return false;
        for (const part of rest) {
          await msg.client.chat.delete?.({ channel: msg.channelId, ts: part.ts }).catch(fail);
        }
        return true;
      };
      // A stream that showed no words - only blocks that came to nothing, or only a note about not
      // replying - must not stay behind as a blank or a "No response
      // requested" message. With nothing worth saying it is taken back, and
      // a real answer that never streamed as text is written onto it instead.
      if (parts.length > 0 && isQuiet(parts.map((p) => p.text).join(""))) {
        if (isQuiet(replyText)) {
          closingOutcome = "dropped-no-reply";
          discardStatus = true;
          return dropQuiet(msg, parts, log);
        }
        if (await rewriteDeadStream()) {
          closingOutcome = "stream-rewritten";
          return;
        }
      }
      if (streamed) {
        // The tool steps are not in these messages (they have a status message
        // of their own, ended with the stream), so each message is rebuilt from
        // the part IT showed, and the footer goes on the last one with content.
        // Rewriting the last with the whole answer posted the reply twice.
        // A message left holding nothing is deleted.
        // A reply that rolled over is several messages, and `stream.ts` is
        // only the last. When the whole text fits in one again (a rollover
        // Slack forced early), it is put back together on the first message
        // and the continuations are deleted.
        const joined = parts.map((p) => p.text).join("");
        const [first, ...rest] = parts;
        const merged =
          parts.length > 1 &&
          first !== undefined &&
          joined.length <= STREAM_CHAR_BUDGET &&
          (await updateTidy(first.ts, joined, true)
            .then(() => true)
            .catch((e: unknown) => {
              fail(e);
              return false;
            }));
        if (merged) {
          for (const part of rest) {
            await msg.client.chat.delete?.({ channel: msg.channelId, ts: part.ts }).catch(fail);
          }
        } else if (parts.length === 1 && stream?.ts) {
          // Always rewritten now, not only when there is something to
          // collapse: every message carries its signature footer.
          await updateTidy(stream.ts, replyText, true)
            // A tidy-up that fails must leave the answer exactly as it was.
            .catch(fail);
        } else if (parts.length > 1) {
          const lastWithText = parts.map((p) => p.text.trim() !== "").lastIndexOf(true);
          for (const [i, part] of parts.entries()) {
            if (!part.text.trim()) {
              if (lastWithText >= 0) {
                await msg.client.chat.delete?.({ channel: msg.channelId, ts: part.ts }).catch(fail);
              }
              continue;
            }
            // A rollover part may start or end mid-line: the fixer is told, so it never takes a cut word for a paragraph start.
            const continues = i > 0 && !(parts[i - 1]?.text.endsWith("\n") ?? true);
            const continued = i < parts.length - 1 && !part.text.endsWith("\n");
            // The cut knows nothing of fences: a part may start inside a code block the one before opened.
            const inFence = endsInFence(parts.slice(0, i).map((p) => p.text).join(""));
            await updateTidy(part.ts, part.text, i === lastWithText, { continues, continued, inFence }).catch(fail);
          }
        }
      } else if (replyText.trim() && !isSilenceNote(replyText)) {
        // The stream died part way - Slack closes one left open for about ten
        // minutes, so a long turn finds it gone at the end - but its message
        // is still there, showing half the reply. Posting the answer as a new
        // message under it read as the reply twice, so it is rewritten instead.
        if (await rewriteDeadStream()) {
          closingOutcome = "stream-rewritten";
          return;
        }
        // The rewrite was refused (a reply past Slack's markdown cap, or a message it no longer
        // edits): the stream's messages hold a partial or blank copy, and the whole post below
        // replaces them - left in place they sit above it and repeat part of it.
        await dropQuiet(msg, parts, log);
        // Converted at the boundary, not merely asked for in the prompt: a rule
        // the model may ignore is not a guarantee, and what it ignores is the
        // one thing the reader sees.
        // A reply carrying a ```blockkit fence posts as blocks, its prose in
        // markdown blocks around them; anything else stays a plain text post.
        // Blocks Slack refuses (`invalid_blocks`) fall back to the plain post.
        // Either way it carries the signature footer.
        const styledReply = styled(replyText);
        const rich = toBlockMessage(styledReply, toMrkdwn);
        const extra = { thread_ts: msg.threadTs };
        // A refused signed post still gets the words out, bare.
        const words = rich?.plain ?? toMrkdwn(styledReply);
        const bare = () => msg.say({ text: words, ...extra });
        const plain = () => msg.say({ ...signedText(words, footer), ...extra }).catch(bare);
        if (rich) await msg.say({ text: rich.text, blocks: withFooter(rich.blocks, footer), ...extra }).catch(plain);
        else await plain();
      } else {
        // Nothing to say and nothing streamed: no reply, so no steps to explain either.
        closingOutcome = "dropped-no-reply";
        discardStatus = true;
      }
    } catch (err) {
      noticeDue = undefined;
      log(`respond failed: ${err instanceof Error ? err.message : String(err)}`);
      // Not `started`: an armed-but-unfired placeholder is the exact case that
      // leaves a stray card behind, and only finishing cancels its timer.
      if (stream) await stream.finish().catch(ignoreQuietly("finish stream after failure"));
      await dropQuiet(msg, stream?.parts.filter((p) => isQuiet(p.text)) ?? [], log);
      // A turn reaped for running long is not a bug, and saying "I hit an error"
      // invites the same question again rather than a narrower one.
      const text = isTimeout(err)
        ? "that one ran past my time limit for a single turn, so I lost it. it usually means I was digging through a lot - ask me again with a narrower scope, or hand it to an Orca worker, which has no such limit"
        : "Sorry, I hit an error handling that. Please try again in a moment.";
      await msg
        .say({ ...signedText(text, footerLine(SIGNATURES.jarvis)), thread_ts: msg.threadTs })
        .catch(() => msg.say({ text, thread_ts: msg.threadTs }))
        .catch(logAndIgnore("error reply to thread"));
    } finally {
      // However the turn ended (reply, failure, abort, ignored after its stream
      // opened): a streamed reply leaves the agent session in `processing`
      // unless told otherwise, and Slack keeps drawing a stop button on it. The
      // registry idles it when the last run of the thread ends (see
      // `onSessionIdle`), which this turn's own `done()` already did unless its
      // stream opened after that.
      // One line per turn, whatever path it took (a turn that threw has `respond failed` instead).
      if (closingOutcome) {
        log(closingLogLine({ outcome: closingOutcome, channel: msg.channelId, thread: msg.threadTs, ticket: turnTicket, ownPosts: closingPosts, replyLength: closingLength, retried }));
      }
      if (noticeDue) await msg.say({ text: toMrkdwn(noticeDue), thread_ts: msg.threadTs }).catch(logAndIgnore("context notice"));
      if (turnTicket) deps.selfPosts?.clear(turnTicket);
      // The one place the status message ends (`abandon` already discarded it on an ignored turn, and
      // ending twice does nothing): by now it is known whether the reply is kept.
      await status?.end({ discard: discardStatus });
      // Awaited before the session is idled, so the `processing` call can never land after it.
      await turnStatus?.settled();
      const statusBusy = turnStatus?.busy === true;
      // A stream whose first append failed never reported `onOpen`, yet Slack may
      // already have put the session in `processing` (startStream) and keeps the
      // stop button up: `started` covers that, so a broken stream cannot stick the thread.
      const touched = streamOpened || stream?.started === true || statusBusy;
      if (touched && !deps.runs) await idleSession(msg.client, msg.channelId, msg.threadTs, log);
      else if (openedUntracked || (touched && !streamOpened)) deps.runs?.sessionMayIdle(msg.channelId, msg.threadTs ?? msg.messageTs);
    }
  };
};

/** Nothing a reader would count as a reply: no words, or a note about not replying. */
const isQuiet = (text: string): boolean => !text.trim() || isSilenceNote(text);

/**
 * Put the turn's footer under a message the turn posted itself, when its closing reply (which would have carried
 * it) was dropped. The message is read back for its blocks, so the update keeps them. Nothing here may break the
 * turn: a missing client method, a message that is gone, a footer already there or a refused update is logged and left.
 */
const footSelfPost = async (msg: Incoming, ts: string, line: string, log: (m: string) => void): Promise<void> => {
  const where = `channel=${msg.channelId} thread=${msg.threadTs} ts=${ts}`;
  try {
    const replies = msg.client.conversations?.replies;
    if (!replies) return log(`footer for the turn's own post skipped, no way to read it ${where}`);
    const res = await replies({ channel: msg.channelId, ts: msg.threadTs, latest: ts, oldest: ts, inclusive: true, limit: 10 });
    // `replies` starts at the thread's parent whatever the bounds, so the post is matched by its exact ts, never `messages[0]`
    const post = res.messages?.find((m) => m.ts === ts);
    if (!post) return log(`footer for the turn's own post skipped, message not found ${where}`);
    const update = footerUpdate(post, line);
    if (!update) return log(`footer for the turn's own post skipped, already there or nothing to build on ${where}`);
    await msg.client.chat.update({ channel: msg.channelId, ts, ...update });
    log(`footer added to the turn's own post ${where}`);
  } catch (e) {
    log(`footer for the turn's own post failed: ${e instanceof Error ? e.message : String(e)} ${where}`);
  }
};

/** Delete stream messages that ended up saying nothing. */
const dropQuiet = async (msg: Incoming, parts: readonly { ts: string }[], log: (m: string) => void): Promise<void> => {
  for (const part of parts) {
    await msg.client.chat.delete?.({ channel: msg.channelId, ts: part.ts }).catch((e: unknown) => {
      log(`delete of quiet stream message failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }
};
