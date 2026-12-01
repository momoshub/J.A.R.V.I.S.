/**
 * Top-level responder that Slack (or any transport) calls with one inbound
 * message. It routes command lines (the configured prefix, or legacy `!`) to the
 * command registry and everything else to the chat use case, so the transport
 * adapter stays dumb.
 */
import type { ReviewGuard } from "./reviewGuard.ts";
import { decideAccess } from "../domain/access.ts";
import { disabledRoleReason } from "../domain/rolePolicy.ts";
import { cleanInboundText } from "../domain/conversation.ts";
import { hasContent } from "../domain/mentions.ts";
import { bookOf, commandLineOf, dispatchCommand, mayRun, notifiesOwner } from "./commands.ts";
import { runFrontTurn, runWorkflowTurn } from "./workflow.ts";
import { afterFailedStep, afterWorkflowTurn, steerWorker } from "./workflowContinue.ts";
import { frontDigest, type FrontDeps } from "./workflowFront.ts";
import { frontKeyOf, steeredMessage } from "../domain/workflowFront.ts";
import { SIGNATURES } from "../domain/messageFooter.ts";
import { requestAccess } from "./accessRequests.ts";
import { reviewRequestIn } from "../domain/reviewRequest.ts";
import { nameOfRequest } from "../domain/runControl.ts";
import { coalesceKind, queuedInput } from "../domain/queuedBatch.ts";
import { sessionThreadKey } from "../domain/agentSession.ts";
import { isRestartCut, OWNER_INTERRUPT_STOPPER, RESTART_STOPPER, type RunRegistry } from "./runRegistry.ts";
import type { ThreadQueue } from "./threadQueue.ts";
import type { PostedRef } from "./slackAdmin.ts";
import type { TurnOutcome } from "../infrastructure/db/turnLogRepo.ts";
import { handleMessage, writtenByPeople, type HandleMessageDeps, type HandleResult, type InboundMessage } from "./handleMessage.ts";
import type { BackgroundAgentsPort, LlmStreamSink } from "./ports.ts";

export type RespondDeps = HandleMessageDeps & Pick<FrontDeps, "workerCalls"> & {
  /**
   * Serialises the turns of one thread. Without it two messages sent a few
   * minutes apart run at once, doing the same work twice and resuming the same
   * CLI session from two processes. What a person types while a turn runs is
   * merged into one turn when it ends (`coalesce`), not one turn each.
   */
  threadQueue?: ThreadQueue;
  /**
   * The owner's own message into a thread whose turn is running ends that turn
   * (`OWNER_INTERRUPT`), so it is read at once instead of after the turn: a turn
   * blocked on a long tool call left an order unread for minutes. Same stop as
   * the button, so the queued message runs next on the resumed session. Only a turn the
   * owner typed is ended: a member's or a bot-started turn keeps running and the message queues.
   */
  ownerInterrupt?: boolean;
  /** Whether a message is a stored approval notice: the bug reaction leaves those alone (`messageReactions.ts`). */
  isNotice?: (channel: string, ts: string) => boolean;
  /** In-flight turns, so one can be stopped from a button or a command. */
  runs?: RunRegistry;
  /** Background agents a thread's turns left running, so `stop` ends them too. */
  backgroundAgents?: BackgroundAgentsPort;
  /** One review per PR at a time, across every `quick-review` ask. */
  reviewGuard?: ReviewGuard;
  /** True while a restart waits for running turns; pending workflow steps hold. */
  draining?: () => boolean;
  /** Failed workflow steps in a row, per workflow id, so a failure is retried once. */
  stepFailures?: Map<number, number>;
};

/** One inbound chat message waiting for, or taking, its turn - everything a turn needs from the call that asked for it. */
type PendingTurn = {
  inbound: InboundMessage;
  sink?: LlmStreamSink;
  onTurnStart?: () => void;
  onRunTicket?: (ticket: string) => void;
  tracked?: ReturnType<RunRegistry["track"]>;
  runId: string;
};

/** The footer's `trigger`, when the bot's own sender (not a person) named one on the inbound. */
const triggerPart = (inbound: InboundMessage) => (inbound.trigger ? { trigger: inbound.trigger } : {});

/**
 * The owner TYPED this message: a person-kind message (`coalesceKind`) of the owner's that the Slack intake marked as
 * typed (`humanMessages`, set only for a tag, a DM or a followed-thread message). A reaction's prompt (the bug 🐛 format-fix)
 * carries the owner's id and no marker, so it neither ends a running turn nor is a turn that one may end.
 */
const ownerTypedBy = (inbound: InboundMessage, owner: string): boolean =>
  coalesceKind(inbound) !== undefined && inbound.slackUserId === owner && !!inbound.humanMessages?.length;

export const respond = async (
  deps: RespondDeps,
  inbound: InboundMessage,
  sink?: LlmStreamSink,
  /**
   * Called when a chat turn actually starts, after any wait in the thread's
   * queue. The Slack layer arms its "thinking" card here: armed on arrival, a
   * queued turn opened its reply message while the turn ahead was still
   * running, so its answer sat above the earlier turn's and the thread read
   * out of order.
   */
  onTurnStart?: () => void,
  /** Called with the turn's run ticket as soon as it is minted, so the Slack layer can ask what the turn has posted while it still runs. */
  onRunTicket?: (ticket: string) => void,
): Promise<HandleResult> => {
  const line = commandLineOf(inbound.text, deps.commandPrefix);
  if (line === undefined) {
    // "@bot review <pr url>" and "@bot approve <pr url>" are the quick-review
    // command, not a conversation about it. Said in words they used to reach
    // the chat brain, which would describe a review rather than run one - and
    // describe the token rather than offer the box that takes it. `!` is the
    // legacy trigger and needs no configured prefix, so this works the same
    // whether or not the instance set one.
    // Only for a message a person tagged the bot in (`mentioned`: an
    // `app_mention`, or a DM that opens with the bot's tag), and never
    // for anything the bot or a thread's own flow started: a turn the bot
    // began itself (`unprompted`: tell, a watch hand-back, a worker question,
    // a drift nudge) carries an internal steer, a batch is pieced together from
    // several authors, an untagged follow-up was not addressed to it, a
    // workflow step or worker lane is the workflow talking, and a thread with
    // a workflow running is that workflow's. A quick review is somebody's
    // direct ask or it does not run.
    const humanAsk =
      inbound.mentioned === true &&
      !inbound.unprompted &&
      !inbound.batched &&
      !inbound.following &&
      !inbound.autoContinue &&
      !inbound.workerLane &&
      !(inbound.threadTs !== undefined && deps.workflows?.activeFor(inbound.channelId, inbound.threadTs) !== undefined);
    const asked = humanAsk ? reviewRequestIn(inbound.text) : undefined;
    if (asked) return respond(deps, { ...inbound, text: `!${asked}` }, sink);

    // One function, shared with the agent-session stop handler: if the two ever
    // built this string differently, Slack's stop button would silently find
    // nothing to stop and only the spinner would tell anyone.
    const threadKey = sessionThreadKey(inbound.channelId, inbound.threadTs ?? inbound.messageTs ?? "");
    // A workflow thread has two lanes. Its worker's steps run on the thread's
    // own key, as they always did, so the stop button and `stop` still reach
    // them. A person's message runs on the front's key, so it is answered
    // while a step is running instead of waiting behind it.
    const inWorkflow =
      !inbound.autoContinue && !inbound.workerLane && inbound.threadTs
        ? deps.workflows?.activeFor(inbound.channelId, inbound.threadTs) !== undefined
        : false;
    const key = inWorkflow ? frontKeyOf(threadKey) : threadKey;
    const what = nameOfRequest(inbound.text);
    // Track the turn so it can be stopped: a chat turn may run for the better
    // part of an hour, and waiting one out is not a way to correct course.
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // A thread driving a workflow is a worker carrying on by itself. Looked up
    // here rather than inside the turn because the restart needs to know
    // before the turn starts whether this one should hold it open.
    const workflowThread =
      inbound.threadTs !== undefined && deps.workflows?.activeFor(inbound.channelId, inbound.threadTs) !== undefined;
    const tracked = deps.runs?.track({
      id: runId,
      key,
      channelId: inbound.channelId,
      threadTs: inbound.threadTs,
      actor: inbound.slackUserId,
      what,
      messageTs: inbound.messageTs,
      startedAt: deps.clock(),
      ...(workflowThread ? { background: true } : {}),
      ...(ownerTypedBy(inbound, deps.ownerSlackId) ? { ownerTyped: true } : {}),
      ...(inbound.inboxRowId !== undefined ? { inboxRowId: inbound.inboxRowId } : {}),
    });
    const own: PendingTurn = { inbound, sink, onTurnStart, onRunTicket, tracked, runId };
    // `lead` is the message whose caller answers (its stream, its thinking
    // card, its run), `inbound` is what the turn reads: the lead's own message,
    // or everything a person queued behind the turn before it, folded into one.
    const chatTurn = async (lead: PendingTurn, inbound: InboundMessage): Promise<HandleResult> => {
      const { tracked, sink, onTurnStart, onRunTicket, runId } = lead;
      // Called off while it waited its turn, so it never spawns anything.
      if (tracked?.signal.aborted) {
        // Never reaches the `finally` below, so its run is closed here: a
        // stopped message left tracked would count as waiting for ever.
        tracked.done();
        return isRestartCut(tracked.signal) ? { kind: "ignored", cut: true } : { kind: "ignored" };
      }
      tracked?.running();
      onTurnStart?.();
      const startedAt = deps.clock();
      // How this ended, recorded whichever way it ends. Nothing used to write
      // this down: a failed chat turn left a line on stderr and an apology in
      // a thread, so "what broke this afternoon, and where" had no answer.
      const record = (outcome: TurnOutcome, error = ""): void => {
        deps.turns?.add({
          runId,
          channelId: inbound.channelId,
          threadTs: inbound.threadTs ?? inbound.messageTs ?? "",
          slackUserId: inbound.slackUserId,
          typed: writtenByPeople(inbound),
          kind: "chat",
          request: cleanInboundText(inbound.text),
          outcome,
          error,
          startedAt,
          endedAt: deps.clock(),
        });
      };
      // Cut at its budget while a restart waits. A streamed turn that had
      // already said something returns its fragment rather than throwing, so
      // this is checked after the call as well as in the catch: the fragment
      // is not the answer, and the next process picks the message up again.
      const restartCut = (): HandleResult => {
        record("stopped", "cut for a restart, picked up again after it");
        return { kind: "ignored", cut: true };
      };
      try {
        // A thread driving a workflow keeps talking to that session, not to the
        // ordinary chat brain - the session is the one holding the task.
        const workflow = inbound.threadTs
          ? deps.workflows?.activeFor(inbound.channelId, inbound.threadTs)
          : undefined;
        if (workflow) {
          const who = decideAccess(inbound.slackUserId, deps.ownerSlackId, deps.users.get);
          // Anyone below the workflow role can still chat in the thread; they just
          // do not get to steer the task.
          if (who.allowed && mayRun(bookOf(deps), who.user.role, "workflow")) {
            if (inbound.autoContinue) {
              // The worker's step. What people said meanwhile rides along with
              // it, and is only cleared once the step has run.
              const steers = workflow.steers;
              const text = steeredMessage(
                cleanInboundText(inbound.text),
                steers,
                (id) => deps.users.get(id)?.displayName,
              );
              const turn = await runWorkflowTurn(deps, workflow, who.user, text, false, sink, tracked?.signal);
              if (isRestartCut(tracked?.signal)) return restartCut();
              if (steers.length > 0) deps.workflows?.dropSteers(workflow.id, steers.length);
              record("ok");
              // Stopped part way: whatever it said, nobody wants the next step.
              if (!tracked?.signal.aborted) {
                await afterWorkflowTurn(deps, workflow, who.user.slackId, turn.wantsContinue, deps.commandPrefix);
              }
              return { kind: "reply", text: turn.text, by: SIGNATURES.workflowWorker, ...(turn.usage ? { usage: turn.usage } : {}), ...triggerPart(inbound) };
            }
            if (inbound.workerLane) {
              // Asked of the worker's own session (an Orca worker's question),
              // not a step: no steers taken, no next step scheduled.
              const turn = await runWorkflowTurn(deps, workflow, who.user, cleanInboundText(inbound.text), false, sink, tracked?.signal);
              if (isRestartCut(tracked?.signal)) return restartCut();
              record("ok");
              return { kind: "reply", text: turn.text, by: SIGNATURES.workflowWorker, ...triggerPart(inbound) };
            }
            if (key !== threadKey) {
              // The front: answer now, from a digest of where the worker is,
              // and pass on anything meant for the work.
              const digest = frontDigest(deps, workflow, threadKey);
              const text = cleanInboundText(inbound.text);
              const turn = await runFrontTurn(deps, workflow, who.user, text, digest, sink, tracked?.signal);
              if (isRestartCut(tracked?.signal)) return restartCut();
              record("ok");
              if (turn.steers.length > 0 && !tracked?.signal.aborted) {
                steerWorker(deps, workflow, who.user.slackId, turn.steers, threadKey);
              }
              return { kind: "reply", text: turn.text, by: SIGNATURES.workflowFront, ...(turn.usage ? { usage: turn.usage } : {}), ...triggerPart(inbound) };
            }
          }
        }
        // A step the bot queued for a workflow that has since ended, or for
        // someone who may no longer steer it, is not a chat message.
        if (inbound.autoContinue) return { kind: "ignored" };
        const result = await handleMessage(deps, inbound, sink, tracked?.signal, onRunTicket);
        if (isRestartCut(tracked?.signal)) return restartCut();
        // "ignored" is not a turn that happened - it was not for us, or it was
        // dropped before it began - so there is nothing to record about it.
        if (result.kind !== "ignored") record("ok");
        return result;
      } catch (err) {
        // A stopped run is killed exactly as the timeout kills one, so without
        // this it would be reported as a turn that ran out of time. The thread
        // has already been told it was stopped, by whoever stopped it.
        if (tracked?.signal.aborted) {
          // A restart's cut kills the CLI, so a held turn throws here instead of returning a fragment.
          if (isRestartCut(tracked.signal)) return restartCut();
          record("stopped", "stopped before it finished");
          return { kind: "ignored" };
        }
        const message = err instanceof Error ? err.message : String(err);
        record("failed", message);
        // A worker step has nobody waiting on its error: say so in the thread
        // and retry, or the notes queued for it are never delivered.
        const failedWorkflow =
          inbound.autoContinue && inbound.threadTs
            ? deps.workflows?.activeFor(inbound.channelId, inbound.threadTs)
            : undefined;
        if (failedWorkflow) {
          await afterFailedStep(deps, failedWorkflow, inbound.slackUserId, message, deps.commandPrefix);
          return { kind: "ignored" };
        }
        throw err;
      } finally {
        tracked?.done();
      }
    };

    // Everything one person typed while a turn was running, answered together:
    // the batch's messages are already in the thread, in order, so the turn
    // reads them from there and replies once. Only the newest live message's
    // caller answers; the others settle as ignored when the batch ends, so no
    // second reply and no stream is left open for them. Until then each keeps
    // its own run (state queued, so a stop never lands on it) and its inbox
    // row: a restart that cuts the turn cuts them all, and every one of them is
    // picked up again on its own. A message stopped by id while it queued is
    // left out of the batch.
    const runBatch = async (items: readonly PendingTurn[], leadAt: number): Promise<HandleResult> => {
      const lead = items[leadAt]!;
      const live = items.filter((i) => !i.tracked?.signal.aborted);
      const merged = items.filter((i) => i !== lead);
      // A restart's cut of this turn must hold every row folded into it.
      deps.runs?.fold(
        lead.runId,
        merged.map((i) => i.inbound.inboxRowId).filter((r): r is number => r !== undefined),
      );
      try {
        // A restart's cut of a folded message's row is a cut of the turn that
        // carries it.
        for (const i of merged) {
          i.tracked?.signal.addEventListener("abort", () => {
            if (isRestartCut(i.tracked?.signal)) deps.runs?.stop(lead.runId, RESTART_STOPPER);
          });
        }
        const texts = live.map((i) => cleanInboundText(i.inbound.text)).filter((t) => t.length > 0);
        if (live.length < 2 || texts.length < 2) return await chatTurn(lead, lead.inbound);
        const who = deps.users.get(lead.inbound.slackUserId)?.displayName || lead.inbound.displayName || `<@${lead.inbound.slackUserId}>`;
        const humanMessages = live.flatMap((i) => i.inbound.humanMessages ?? []);
        return await chatTurn(lead, {
          ...lead.inbound,
          text: queuedInput(who, texts),
          coalesced: texts.length,
          ...(live.some((i) => i.inbound.mentioned) ? { mentioned: true } : {}),
          ...(humanMessages.length > 0 ? { humanMessages } : {}),
        });
      } finally {
        for (const i of merged) i.tracked?.done();
      }
    };

    // Chat and workflow turns share the thread's one session, so they take it
    // in turns. Commands are left free: a review is its own process, and
    // queueing one behind a long chat turn would make it look dead. A message
    // that waits behind a running turn says nothing: it queues and runs in turn.
    const queue = deps.threadQueue;
    if (!queue) return chatTurn(own, inbound);
    // A turn the bot started itself keeps its own turn (see `coalesceKind`).
    const kind = coalesceKind(inbound);
    // Called right after the message is queued, never before: the turn ends and the
    // chain moves on, so the message must already be waiting in it.
    const interrupt = (): void => {
      if (!deps.ownerInterrupt || !ownerTypedBy(inbound, deps.ownerSlackId)) return;
      // A message `handleMessage` drops (empty or a bare mention) runs nothing after the stop.
      if (!hasContent(inbound.text)) return;
      const running = deps.runs?.current(key);
      if (running?.ownerTyped && !running.background) deps.runs?.stopThread(key, OWNER_INTERRUPT_STOPPER);
    };
    if (kind === undefined) return queue.run(key, () => chatTurn(own, inbound));
    const queued = queue.coalesce<PendingTurn, HandleResult>({
      key,
      kind,
      item: own,
      runBatch,
      merged: { kind: "ignored" },
      leader: (items) => {
        const at = items.findLastIndex((i) => !i.tracked?.signal.aborted);
        return at < 0 ? items.length - 1 : at;
      },
    });
    interrupt();
    return queued;
  }

  const decision = decideAccess(inbound.slackUserId, deps.ownerSlackId, deps.users.get);
  if (!decision.allowed) {
    const off = deps.roleDisabled?.(inbound.slackUserId);
    if (off) return { kind: "denied", text: disabledRoleReason(off) };
    const text = await requestAccess(
      deps,
      {
        slackUserId: inbound.slackUserId,
        displayName: inbound.displayName,
        channelId: inbound.channelId,
        threadTs: inbound.threadTs,
        text: inbound.text,
        messageTs: inbound.messageTs,
      },
      decision.reason,
    );
    return text === undefined ? { kind: "ignored" } : { kind: "denied", text };
  }

  // Make sure the actor exists so role checks resolve (owner auto-provisions).
  if (!deps.users.get(decision.user.slackId)) {
    deps.users.upsert({
      slackId: decision.user.slackId,
      role: decision.user.role,
      displayName: inbound.displayName ?? "",
      addedBy: "system",
      createdAt: deps.clock(),
    });
  }

  const actor = deps.users.get(decision.user.slackId) ?? decision.user;
  // A quick review is a person's own ask. Today every turn the bot starts wraps
  // its text, so none lands here as a raw line; this keeps it closed if one ever does.
  if ((inbound.unprompted || inbound.autoContinue || inbound.workerLane) && /^(quick-review|rv)(\s|$)/i.test(line.trim())) {
    return { kind: "ignored" };
  }

  // Destination for progress + direct results: a DM when invoked via slash (there
  // is no thread to reply in), otherwise the thread the message came from. Long
  // commands (review) post through this; simple ones just return their text.
  const deliver = deps.slack
    ? inbound.viaSlash
      ? (text: string) => deps.slack!.postDm(inbound.slackUserId, text, SIGNATURES.command)
      : (text: string) => deps.slack!.post(inbound.channelId, text, inbound.threadTs, SIGNATURES.command)
    : undefined;

  // A slash command is invisible to everyone but its caller, so the owner gets
  // their own copy of anything that actually did something, in
  // SLASH_MIRROR_CHANNEL when set, else their DM. One invocation is one thread: a header saying who ran what, and everything else hanging
  // off it, so a busy day is a list of runs rather than a wall of fragments.
  const mirror =
    deps.slack && inbound.viaSlash && actor.slackId !== deps.ownerSlackId && notifiesOwner(line);
  let root: PostedRef | undefined;
  let opening = false;
  const toOwner = async (text: string): Promise<void> => {
    if (!mirror) return;
    try {
      if (!root) {
        // Guard the header against a second caller slipping in while it posts.
        if (opening) return;
        opening = true;
        const header = `📋 <@${actor.slackId}> ran \`${deps.slashCommand ?? "/bot"} ${line}\``;
        // A mirror channel keeps the owner's DM for the owner's own talk.
        root = deps.slashMirrorChannel
          ? ((await deps.slack!.post(deps.slashMirrorChannel, header, undefined, SIGNATURES.command)) ?? undefined)
          : await deps.slack!.postDm(deps.ownerSlackId, header, SIGNATURES.command);
        if (!root) return; // could not post the header, so there is no thread to fill
      }
      await deps.slack!.post(root.channel, text, root.ts, SIGNATURES.command);
    } catch {
      // the owner's copy is never worth failing the caller's command over
    }
  };

  const reply = deliver
    ? async (text: string) => {
        await deliver(text);
        await toOwner(text);
      }
    : mirror
      ? toOwner
      : undefined;

  const text = await dispatchCommand(deps, actor, inbound.channelId, line, {
    prefix: deps.commandPrefix,
    slash: deps.slashCommand,
    // A slash command has no thread to bind a workflow to.
    threadTs: inbound.viaSlash ? undefined : inbound.threadTs,
    messageTs: inbound.viaSlash ? undefined : inbound.messageTs,
    reply,
  });
  // Commands that returned their result rather than posting it still get copied.
  if (text.trim()) await toOwner(text);
  return { kind: "reply", text, by: SIGNATURES.command };
};
