/**
 * Listeners for the Block Kit the brain builds (`jv:` buttons, votes, modals),
 * the approval-card presses that share their plumbing, and `retireOpenKit`,
 * which closes a thread's open questions when someone answers in text.
 */
import { LOOP_ACTION_PREFIX } from "../../domain/loop.ts";
import { bugPressNotice, decideBugReportPress, type BugReportApprovalDeps } from "../../application/bugReportApproval.ts";
import { BUG_REPORT_ACTION_PREFIX } from "../../domain/bugReport.ts";
import { decideCoordinatorPress, coordinatorPressNotice, type CoordinatorApprovalDeps } from "../../application/coordinatorApproval.ts";
import { isCoordinatorAction } from "../../domain/coordinator.ts";
import { REVIEW_RUN_ACTION_PREFIX } from "../../domain/reviewIdentity.ts";
import { decideReviewRunPress, reviewRunPressNoticeOf, type ReviewRunApprovalDeps } from "../../application/reviewRunApproval.ts";
import { LEARNING_ACTION_PREFIX } from "../../domain/learning.ts";
import { HARVEST_ACTION_PREFIX } from "../../domain/harvest.ts";
import { CODE_ACTION_PREFIX } from "../../domain/cloudwatch.ts";
import { decodeKitMeta, describeAction, describeClosed, describeSubmission, elementValue, castVote, describeVote, hasLiveKit, isSettled, isSubmit, isVote, submitRefusal, voteSubmitters, locksOnPress, modalIdOf, pickedLabel, picksOf, pressedNote, repliedNote, retireKit, snapsBack, snapBackBlocks, submittedNote, voteLines, waitsForButton, prepareModal, stateLines, type KitBlock, type KitThread } from "../../domain/kitEvents.ts";
import type { InboxContext } from "./inboxReceiver.ts";
import { logAndIgnore } from "../../application/ignoredError.ts";
import { slackRefusal, syntheticTs, type Deps, type Incoming, type KitActionArgs, type KitClient, type KitViewArgs, type RawMessage, type SlackClient } from "./appShared.ts";

/**
 * Block Kit the brain built: any element with a `jv:` action id, and any
 * modal with a `jv:` callback id. Acked at once - Slack shows the person an
 * error after three seconds - and handed to the thread as a turn from
 * whoever pressed, so their role decides what it may do, as if they typed.
 */
export const createKitListeners = (
  kitViews: Deps["kitViews"],
  handle: (msg: Incoming) => Promise<void>,
  log: (msg: string) => void,
  inboxOf: (context: InboxContext) => Incoming["inbox"] = () => undefined,
  bugReportApproval?: BugReportApprovalDeps,
  reviewRunApproval?: ReviewRunApprovalDeps,
  acceptedBotIds: readonly string[] = [],
  coordinatorApproval?: CoordinatorApprovalDeps,
) => {
  type Context = InboxContext & { teamId?: string };
  const kitTurn = async (client: unknown, context: Context | undefined, userId: string, thread: KitThread, text: string, composed = false) => {
    const web = client as KitClient;
    await handle({
      channelId: thread.channelId,
      userId,
      teamId: context?.teamId,
      inbox: context ? inboxOf(context) : undefined,
      text,
      // A text the bot built (a bug report's brief) is no one's typed message: the turn gets no owner bit.
      ...(composed ? { composed: true } : {}),
      threadTs: thread.threadTs,
      messageTs: syntheticTs(),
      client: client as SlackClient,
      say: (m) => web.chat.postMessage({ channel: thread.channelId, ...m }),
    });
  };

  // The blocks each vote message was last written with, and a queue per
  // message so concurrent picks do not overwrite each other.
  const latestBlocks = new Map<string, KitBlock[]>();
  const queues = new Map<string, Promise<void>>();
  const onMessage = (ts: string, job: () => Promise<void>): Promise<void> => {
    const next = (queues.get(ts) ?? Promise.resolve()).then(job, job);
    queues.set(ts, next);
    void next.finally(() => queues.get(ts) === next && queues.delete(ts));
    return next;
  };

  // Only the thread owner and the person asked may close a vote. Anyone else
  // is told so privately and the vote stays open. A failed lookup refuses too:
  // a vote closed by the wrong person cannot be reopened.
  const maySubmit = async (web: KitClient, by: string, channel: string, threadTs: string, voteTs: string) => {
    let allowed = new Set<string>();
    try {
      const res = await web.conversations?.replies({ channel, ts: threadTs, limit: 200 });
      allowed = voteSubmitters(res?.messages ?? [], threadTs, voteTs, acceptedBotIds);
    } catch (err) {
      log(`kit vote submit check on ${voteTs} failed: ${slackRefusal(err)}`);
    }
    if (allowed.has(by)) return true;
    log(`kit vote submit on ${voteTs} by ${by} refused`);
    await web.chat
      .postEphemeral?.({ channel, user: by, thread_ts: threadTs, text: submitRefusal(allowed) })
      .catch((err: unknown) => log(`kit vote refusal to ${by} failed: ${slackRefusal(err)}`));
    return false;
  };

  /**
   * Approve / Reject on a bug report the bot raised about itself. Decided HERE
   * and never handed to the model (`onKitAction` skips `BUG_REPORT_ACTION_PREFIX`):
   * an owner turn in the owner's DM would pass every check a command could make.
   * Only an approve starts the fix, in the notice's thread, as the owner.
   */
  const onBugReportPress = async ({ ack, body, action, client, context }: KitActionArgs) => {
    await ack();
    const by = body.user?.id;
    const value = action.value;
    if (!by || !value || !bugReportApproval) return;
    try {
      const outcome = await decideBugReportPress(bugReportApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
      });
      log(`bug report press ${outcome.kind} by ${by}`);
      const notice = bugPressNotice(outcome);
      const channel = body.channel?.id;
      if (notice && channel) {
        await (client as KitClient).chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("bug report press notice"));
      }
      if (outcome.kind === "approved") {
        await kitTurn(client, context, by, { channelId: outcome.channel, threadTs: outcome.threadTs }, outcome.brief, true);
      } else if (outcome.kind === "rejected" && outcome.stop) {
        await kitTurn(client, context, by, { channelId: outcome.stop.channel, threadTs: outcome.stop.threadTs }, outcome.stop.brief, true);
      }
    } catch (err) {
      log(`bug report press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /**
   * Approve / Reject on a coordinator blocker. Decided HERE and never handed to the model
   * (`onKitAction` skips `isCoordinatorAction`, the current and the legacy ids): only the owner's press on the latest
   * notice counts, checked in `decideCoordinatorPress`. An approval is stored and the coordinator's next tick acts on it; one about another person
   * (an unblock) is acted on here, in THEIR thread.
   */
  const onCoordinatorPress = async ({ ack, body, action, client, context }: KitActionArgs) => {
    await ack();
    const by = body.user?.id;
    const value = action.value;
    if (!by || !value) return;
    if (!coordinatorApproval) {
      // COORDINATOR=off: a press on a notice from before the switch says so, instead of vanishing.
      const off = body.channel?.id;
      if (off) {
        await (client as KitClient).chat
          .postEphemeral?.({ channel: off, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: "The coordinator is off (COORDINATOR=off). Nothing changed." })
          .catch(logAndIgnore("coordinator off press notice"));
      }
      return;
    }
    try {
      const outcome = await decideCoordinatorPress(coordinatorApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
      });
      log(`coordinator press ${outcome.kind} by ${by}`);
      const notice = coordinatorPressNotice(outcome);
      const channel = body.channel?.id;
      if (notice && channel) {
        await (client as KitClient).chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("coordinator press notice"));
      }
      // A blocker about another person: carry on in THEIR thread, as the owner who pressed (an approve),
      // or tell them no in one line (a reject, plain code, no turn).
      if (outcome.kind === "approved" && outcome.unblock) {
        const { channelId, threadTs, brief } = outcome.unblock;
        // The brief carries text a non-owner session wrote (the need and the plan): the turn is no one's typed message, so it runs without the owner bit.
        await kitTurn(client, context, by, { channelId, threadTs }, brief, true);
      } else if (outcome.kind === "rejected" && outcome.unblock) {
        const { channelId, threadTs, notice: text } = outcome.unblock;
        await (client as KitClient).chat
          .postMessage({ channel: channelId, thread_ts: threadTs, text })
          .catch(logAndIgnore("coordinator unblock reject post"));
      }
      // A watch-fired turn's extra post the owner decided: the exact stored text into the stored place (previews off, so a
      // private permalink in it does not unfold there), then one line in the watch's thread. Plain code, no turn.
      const wt = outcome.kind === "approved" || outcome.kind === "rejected" ? outcome.writeTarget : undefined;
      if (wt) {
        let posted = true;
        if (wt.post) {
          const { target, text } = wt.post;
          posted = await (client as KitClient).chat
            .postMessage({ channel: target.channel, ...(target.threadTs ? { thread_ts: target.threadTs } : {}), text, unfurl_links: false, unfurl_media: false })
            .then(() => true)
            .catch((e: unknown) => {
              log(`coordinator write-target post failed: ${e instanceof Error ? e.message : String(e)}`);
              return false;
            });
        }
        const { channelId, threadTs, text } = wt.notice;
        await (client as KitClient).chat
          .postMessage({ channel: channelId, thread_ts: threadTs, text: posted ? text : "The owner approved it, but Slack refused the post, so nothing was posted there." })
          .catch(logAndIgnore("coordinator write-target notice"));
      }
    } catch (err) {
      log(`coordinator press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /**
   * Approve / Reject on a review whose GitHub requester is unknown or unlinked. Decided HERE and
   * never handed to the model (`onKitAction` skips `REVIEW_RUN_ACTION_PREFIX`):
   * only the owner's press counts, checked in `decideReviewRunPress`.
   */
  const onReviewRunPress = async ({ ack, body, action, client }: KitActionArgs) => {
    await ack();
    const by = body.user?.id;
    const value = action.value;
    if (!by || !value || !reviewRunApproval) return;
    try {
      const outcome = await decideReviewRunPress(reviewRunApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
      });
      log(`review run press ${outcome.kind} by ${by}`);
      const notice = reviewRunPressNoticeOf(outcome);
      const channel = body.channel?.id;
      if (notice && channel) {
        await (client as KitClient).chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("review run press notice"));
      }
    } catch (err) {
      log(`review run press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onKitAction = async ({ ack, body, action, client, context }: KitActionArgs) => {
    await ack();
    const by = body.user?.id;
    const actionId = action.action_id ?? "";
    if (!by || !actionId) return;
    // Handled in code by their own listener, never a turn for the model.
    if (
      actionId.startsWith(CODE_ACTION_PREFIX) ||
      actionId.startsWith(LOOP_ACTION_PREFIX) ||
      actionId.startsWith(LEARNING_ACTION_PREFIX) ||
      actionId.startsWith(HARVEST_ACTION_PREFIX) ||
      actionId.startsWith(BUG_REPORT_ACTION_PREFIX) ||
      isCoordinatorAction(actionId) ||
      actionId.startsWith(REVIEW_RUN_ACTION_PREFIX)
    ) return;
    const modal = body.view;
    const thread: KitThread | undefined = modal
      ? decodeKitMeta(modal.private_metadata).thread
      : body.channel?.id && body.message?.ts
        ? { channelId: body.channel.id, threadTs: body.message.thread_ts ?? body.message.ts }
        : undefined;
    if (!thread) {
      log(`kit action ${actionId} by ${by}: no thread to route it to`);
      return;
    }

    const modalId = modalIdOf(actionId);
    if (modalId) {
      const stored = kitViews?.get(modalId);
      let refused = stored ? undefined : "that modal is not stored, so there was nothing to open";
      if (stored && body.trigger_id) {
        try {
          const view = prepareModal(stored, modalId, thread);
          // From inside a modal it stacks on top; from a message it opens fresh.
          const web = client as KitClient;
          const args = { trigger_id: body.trigger_id, view };
          await (modal ? web.views.push(args) : web.views.open(args));
          log(`kit modal ${modalId} opened for ${by}`);
          return;
        } catch (err) {
          refused = `Slack refused to open it: ${slackRefusal(err)}`;
        }
      }
      refused ??= "the click carried no trigger_id";
      log(`kit modal ${modalId} for ${by} failed: ${refused}`);
      // Back to the thread, so whoever built it can fix it rather than the
      // person who pressed staring at a button that does nothing.
      await kitTurn(client, context, by, thread, `${describeAction({ userId: by, actionId })} - but ${refused}`);
      return;
    }

    const pressed = body.message;
    const channel = body.channel?.id;
    if (!modal && isSettled(actionId)) {
      // An answered question: the press means nothing now, but a box ticked
      // or unticked on screen has to go back to what was settled.
      if (snapsBack(action.type) && pressed?.ts && pressed.blocks && channel) {
        try {
          await (client as KitClient).chat.update?.({
            channel,
            ts: pressed.ts,
            text: pressed.text ?? "",
            blocks: snapBackBlocks(pressed.blocks),
          });
          log(`kit snap back ${actionId} on ${pressed.ts}`);
        } catch (err) {
          log(`kit snap back ${actionId} on ${pressed.ts} failed: ${slackRefusal(err)}`);
        }
      }
      return;
    }

    // A vote: picks only change the tally on the message, and the turn waits
    // for submit. Presses on one message run one after another, each on the
    // blocks the last one wrote, so two people picking at once both count.
    if (!modal && pressed?.ts && pressed.blocks && channel && isVote(latestBlocks.get(pressed.ts) ?? pressed.blocks)) {
      const ts = pressed.ts;
      const blockId = action.block_id;
      const submit = isSubmit(actionId);
      if (!submit && (action.type !== "button" || !blockId)) return;
      if (submit && !(await maySubmit(client as KitClient, by, channel, thread.threadTs, ts))) return;
      let lines: string[] = [];
      await onMessage(ts, async () => {
        const current = latestBlocks.get(ts) ?? pressed.blocks ?? [];
        const blocks = submit
          ? retireKit(current, submittedNote(by), actionId, picksOf(body.state?.values))
          : castVote(current, blockId ?? "", by, pickedLabel(action) ?? elementValue(action) ?? actionId);
        if (submit) lines = voteLines(current);
        latestBlocks.set(ts, blocks);
        try {
          await (client as KitClient).chat.update?.({
            channel,
            ts,
            text: pressed.text ?? "",
            blocks,
          });
        } catch (err) {
          log(`kit vote ${actionId} on ${ts} failed: ${slackRefusal(err)}`);
        }
      });
      if (submit) {
        latestBlocks.delete(ts);
        await kitTurn(client, context, by, thread, describeVote(by, actionId, lines));
      }
      return;
    }

    // A tick on a checkbox next to a button is not an answer yet: the button
    // is, and its turn reads every pick from the message state.
    if (!modal && waitsForButton(action.type, pressed?.blocks)) return;

    // Settle the question before the turn starts: a turn takes seconds, and a
    // button still live in that gap gets pressed again.
    if (!modal && pressed?.ts && pressed.blocks && channel && locksOnPress(action.type, actionId)) {
      try {
        await (client as KitClient).chat.update?.({
          channel,
          ts: pressed.ts,
          text: pressed.text ?? "",
          blocks: retireKit(pressed.blocks, pressedNote(by, pickedLabel(action)), actionId, picksOf(body.state?.values)),
        });
      } catch (err) {
        log(`kit lock ${actionId} on ${pressed.ts} failed: ${slackRefusal(err)}`);
      }
    }

    await kitTurn(
      client,
      context,
      by,
      thread,
      describeAction({
        userId: by,
        actionId,
        type: action.type,
        value: elementValue(action),
        blockId: action.block_id,
        inModal: modal ? (modal.title?.text ?? "untitled") : undefined,
        state: !modal && action.type === "button" ? stateLines(body.state?.values) : undefined,
      }),
    );
  };

  const onKitView = async ({ ack, body, view, client, context }: KitViewArgs) => {
    await ack();
    const by = body.user?.id;
    const callbackId = view.callback_id ?? "";
    const { thread, own } = decodeKitMeta(view.private_metadata);
    if (!by || !thread) {
      log(`kit view ${callbackId}: no ${by ? "thread" : "user"} to route it to`);
      return;
    }
    const title = view.title?.text;
    const text =
      body.type === "view_closed"
        ? describeClosed({ userId: by, callbackId, title })
        : describeSubmission({ userId: by, callbackId, title, own, fields: stateLines(view.state?.values) });
    await kitTurn(client, context, by, thread, text);
  };

  return { onKitAction, onKitView, onBugReportPress, onReviewRunPress, onCoordinatorPress };
};

/** The calls retiring open questions makes. */
type RetireClient = {
  conversations: {
    replies: (a: Record<string, unknown>) => Promise<{ messages?: (RawMessage & { ts?: string; blocks?: KitBlock[] })[] }>;
  };
  chat: { update: (a: Record<string, unknown>) => Promise<unknown> };
};

/**
 * Someone answered in text instead of pressing: every question of ours still
 * open in the thread is retired, so nobody presses a stale button later.
 * Best effort - a failure here never touches the turn.
 */
export const retireOpenKit = async (
  client: unknown,
  botUserId: string | undefined,
  m: { channel: string; ts: string; thread_ts?: string; user?: string },
  log: (msg: string) => void,
): Promise<number> => {
  if (!botUserId || !m.user || !m.thread_ts || m.thread_ts === m.ts) return 0;
  const web = client as RetireClient;
  try {
    const res = await web.conversations.replies({ channel: m.channel, ts: m.thread_ts, limit: 200 });
    const open = (res.messages ?? []).filter(
      (x) => x.user === botUserId && x.ts && Number(x.ts) < Number(m.ts) && hasLiveKit(x.blocks) && !isVote(x.blocks),
    );
    for (const x of open) {
      await web.chat.update({
        channel: m.channel,
        ts: x.ts,
        text: x.text ?? "",
        blocks: retireKit(x.blocks ?? [], repliedNote(m.user)),
      });
    }
    if (open.length) log(`kit retired ${open.length} open question(s) in ${m.channel}/${m.thread_ts}: answered in text`);
    return open.length;
  } catch (err) {
    log(`kit retire in ${m.channel}/${m.thread_ts} failed: ${slackRefusal(err)}`);
    return 0;
  }
};
