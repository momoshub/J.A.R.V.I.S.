/**
 * Slack adapter (Socket Mode).
 *
 * Listens for direct messages and @-mentions, turns a Slack event into a neutral
 * `InboundMessage`, and hands it to `respond`. When streaming is enabled and the
 * brain supports it, the reply streams live via Slack's text-streaming API with
 * tool calls shown as a task timeline; otherwise it posts once. No business
 * logic lives here.
 *
 * This file composes the adapter: `createSlackApp` builds the Bolt app, the
 * connection watchdog and the follow gate, registers the mention, message and
 * approval-button listeners and wires the modules below. Where the rest lives:
 * - `appShared.ts`: config/dependency types, `Incoming`, shared helpers
 * - `handler.ts`: `createHandler`, the message intake
 * - `kitListeners.ts`: `createKitListeners`, `retireOpenKit`
 * - `credentialModals.ts`: the 2FA setup-key modal
 * - `menuHandlers.ts`: the command menu and its modal
 * - `reactionHandlers.ts`: `reaction_added`
 * - `threadFollow.ts`: `threadInfo` and `autoFollow`
 * - `slashCommands.ts`: slash command registration
 * Everything the old single file exported is still exported from here.
 */
import { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { APPROVE_ACTION, decideCommandApproval, REJECT_ACTION } from "../../application/commandLimits.ts";
import { decideCloudwatch } from "../../application/cloudwatch.ts";
import { decideLoop } from "../../application/loopApproval.ts";
import { LOOP_ACTION_PREFIX } from "../../domain/loop.ts";
import { decideLearningPress } from "../../application/learningApproval.ts";
import { BUG_REPORT_ACTION_PREFIX } from "../../domain/bugReport.ts";
import { COORDINATOR_ACTION_PREFIX, LEGACY_ACTION_PREFIX } from "../../domain/coordinator.ts";
import { REVIEW_RUN_ACTION_PREFIX } from "../../domain/reviewIdentity.ts";
import { LEARNING_ACTION_PREFIX, refusalText } from "../../domain/learning.ts";
import { HARVEST_ACTION_PREFIX } from "../../domain/harvest.ts";
import { decideSkillDraftPress, draftPressNotice } from "../../application/learningHarvest.ts";
import { CODE_ACTION_PREFIX } from "../../domain/cloudwatch.ts";
import { forHowLong, mayStopRun } from "../../domain/runControl.ts";
import { streamsToClose } from "../../application/runRegistry.ts";
import { AGENT_SESSION_STOPPED, mayIdleSession, type AgentSessionStoppedEvent, planSessionStop, sessionStopIgnoredLog, sessionStopIgnoredNotice, sessionStoppedLog } from "../../domain/agentSession.ts";
import { bookOf, commandLineOf, dispatchCommand } from "../../application/commands.ts";
import { hasContent } from "../../domain/mentions.ts";
import { createBotLoopGuard, isAcceptedBot } from "../../domain/acceptedBots.ts";
import { textWithVoice } from "../../application/voiceTranscript.ts";
import { hasForward, withForwards, type RawAttachment } from "../../domain/forwardedMessage.ts";
import { hasAudio } from "../../domain/voiceMessage.ts";
import { couldFollowThread, followVerdict, isOneOnOneThread, isSpeech } from "../../domain/threadFollow.ts";
import { gateRoute, takesOverBatch, gateSettings, GATE_CONTEXT_LINES, leastPrivilegedAuthor, type GateContextLine } from "../../domain/followGate.ts";
import { rankOf as roleRank, can } from "../../domain/roles.ts";
import { seededBook } from "../../domain/roleSeed.ts";
import { decideAccess } from "../../domain/access.ts";
import { PERM } from "../../domain/permissions.ts";
import { opensWithBotTag, reviewRequestIn } from "../../domain/reviewRequest.ts";
import { createFollowGate } from "../../application/followGate.ts";
import { createGateModel } from "../../application/followGateModel.ts";
import { SIGNATURES } from "../../domain/messageFooter.ts";
import { KIT_PATTERN } from "../../domain/kitEvents.ts";
import type { InboxContext } from "./inboxReceiver.ts";
import { CONNECTION_GRACE_MS, describeConnection, shouldGiveUp, type ConnectionHealth, type ConnectionState } from "../../domain/connectionHealth.ts";
import { ignoreQuietly, logAndIgnore } from "../../application/ignoredError.ts";
import { fetchDisplayName, idleSession, mutedAway, shouldHandleDm, threadKeyOf, type ApprovalArgs, type Deps, type Incoming, type KitClient, type ListenerContext, type RawMessage, type SlackAppConfig, type SlackClient } from "./appShared.ts";
import { createHandler } from "./handler.ts";
import { createKitListeners, retireOpenKit } from "./kitListeners.ts";
import { registerCredentialModals } from "./credentialModals.ts";
import { registerMenuHandlers } from "./menuHandlers.ts";
import { registerReactionHandlers } from "./reactionHandlers.ts";
import { registerSlashCommands } from "./slashCommands.ts";
import { createThreadFollow } from "./threadFollow.ts";

// The public API the single file used to export.
export type { ApprovalArgs, Incoming, KitActionArgs, KitViewArgs, RawMessage, SlackAppConfig, SlackClient } from "./appShared.ts";
export { fetchGroupHandles, GROUP_NAMES_TTL_MS, idleSession, mutedAway, shouldHandleDm, slashReply, threadKeyOf } from "./appShared.ts";
export { createHandler } from "./handler.ts";
export { createKitListeners, retireOpenKit } from "./kitListeners.ts";

/**
 * What a press on Slack's own stop button does: stop the work, close the
 * streams no live run owns, and put the session idle unless a run that was not
 * stopped is still going in the thread. Only the turn's own actor or someone
 * allowed to stop other people's turns (`mayStopRun`, the `stop` command's
 * rule) may stop it: any other press changes nothing - the run goes on, its
 * streams stay open - and the presser is told privately. With nothing running
 * the press still closes streams and idles the session. Exported so it can be
 * tested without Bolt.
 */
export const createSessionStopHandler =
  (deps: Pick<Deps, "runs" | "slack" | "stopLogChannel" | "users" | "ownerSlackId" | "roles">, log: (m: string) => void) =>
  async ({ event, client }: { event: unknown; client: unknown }): Promise<void> => {
    const plan = planSessionStop(event as AgentSessionStoppedEvent);
    if (plan.kind === "ignored") {
      log(`agent session stop ignored: ${plan.why}`);
      return;
    }

    const api = client as { apiCall: (method: string, args: Record<string, unknown>) => Promise<unknown> };
    const logChannel = deps.stopLogChannel?.() ?? "";

    // The same rule as the `stop` command: your own turn, or admin/owner. A
    // press that fails it touches nothing - not the run, not its streams (it is
    // still writing into them), not the session - and is told so, privately.
    const user = decideAccess(plan.by, deps.ownerSlackId, deps.users.get);
    const mayStopOthers = user.allowed && can(bookOf(deps), user.user.role, PERM.stopAny);
    const running = [deps.runs?.current(plan.key)].filter((r) => r !== undefined);
    const refused = running.find((r) => !mayStopRun(r, plan.by, mayStopOthers));
    if (refused) {
      const link = logChannel ? await deps.slack?.permalink?.(plan.channel, plan.threadTs).catch(logAndIgnore("stop log permalink")) : undefined;
      if (logChannel) {
        await deps.slack
          ?.post(
            logChannel,
            sessionStopIgnoredLog(refused, { by: plan.by, channel: plan.channel, threadTs: plan.threadTs, ...(link ? { link } : {}) }, Date.now(), forHowLong),
          )
          .catch(logAndIgnore("stop log post"));
      }
      await (client as Partial<Pick<KitClient, "chat">>).chat
        ?.postEphemeral?.({ channel: plan.channel, user: plan.by, thread_ts: plan.threadTs, text: sessionStopIgnoredNotice(refused) })
        .catch(logAndIgnore("stop ignored notice"));
      log(`agent session stop by ${plan.by} ignored: ${refused.id} is ${refused.actor}'s`);
      return;
    }

    const stopped = deps.runs?.stopThread(plan.key, plan.by);

    // Only the streams of what was stopped (or of nothing): a queued
    // message's reply is in the same session, and Slack names it too.
    const streams = deps.runs ? streamsToClose(deps.runs, plan.streams) : plan.streams;
    let closed = 0;
    for (const ts of streams) {
      try {
        await api.apiCall("chat.stopStream", { channel: plan.channel, ts });
        closed += 1;
      } catch (err) {
        log(`stopStream failed for ${ts}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Closing streams does not end the session: only setStatus does, and a
    // press with nothing running (the turn already finished) still has to
    // leave `processing` or the button stays. Not while a run that was NOT
    // stopped is still going in the thread (a queued turn): the run this press
    // just stopped stays in the registry as `stopping` until its turn unwinds,
    // so it must not hold the session open.
    const live = (deps.runs?.inThread(plan.key) ?? []).filter((r) => r.state !== "stopping");
    if (mayIdleSession(live.length)) await idleSession(api, plan.channel, plan.threadTs, log);

    // Nothing goes into the thread: Slack's UI already showed the presser it
    // stopped. The context goes to the log channel, and only when something
    // was actually stopped (a press with nothing running has nothing to say).
    if (stopped && logChannel) {
      const link = await deps.slack?.permalink?.(plan.channel, plan.threadTs).catch(logAndIgnore("stop log permalink"));
      await deps.slack
        ?.post(
          logChannel,
          sessionStoppedLog(stopped, { by: plan.by, channel: plan.channel, threadTs: plan.threadTs, ...(link ? { link } : {}) }, Date.now(), forHowLong),
        )
        .catch(logAndIgnore("stop log post"));
    }
    log(
      `agent session stop by ${plan.by}: ${stopped ? `stopped ${stopped.id}` : "nothing running"}, ${closed}/${streams.length} streams closed (${plan.streams.length - streams.length} kept)`,
    );
  };

export const createSlackApp = (config: SlackAppConfig, deps: Deps) => {
  const log = deps.log ?? ((m: string) => console.log(`[slack] ${m}`));
  const acceptedBotIds = config.acceptedBotIds ?? [];
  // Caps how long two bots may answer each other in one thread; a person writing resets it.
  const botLoops = createBotLoopGuard();
  // Keyed by channel too: thread timestamps are only unique within one.
  const loopKey = (channel: string, threadTs: string): string => `${channel}:${threadTs}`;
  /** An accepted bot's message may be answered unless its thread already ran a full cap of bot turns. */
  const admitBotTurn = (channel: string, threadTs: string, user: string | undefined): boolean => {
    const verdict = botLoops.admit(loopKey(channel, threadTs));
    if (!verdict.ok) log(`bot skip channel=${channel} thread=${threadTs} user=${user}: ${verdict.reason}`);
    return verdict.ok;
  };
  const app = config.inbox
    ? new App({ token: config.botToken, receiver: config.inbox as never })
    : new App({ token: config.botToken, appToken: config.appToken, socketMode: true });
  // Whichever run of a thread ends last idles its agent session, whatever kind
  // of run it was (chat turn, queued turn).
  deps.runs?.onSessionIdle((channel, threadTs) => {
    void idleSession(app.client as unknown as Pick<SlackClient, "apiCall">, channel, threadTs, log);
  });

  // Socket Mode goes deaf silently: the process lives, the supervisor sees it
  // running, and nothing distinguishes "nobody is talking to me" from "I cannot
  // hear anyone". Watch the connection itself and exit if it does not come
  // back, which is the only way KeepAlive can do its job.
  const health: ConnectionHealth = { state: "unknown", since: Date.now() };
  const enter = (state: ConnectionState): void => {
    if (health.state === state) return;
    health.state = state;
    health.since = Date.now();
    log(`socket ${state}`);
  };
  const socket = config.inbox
    ? undefined
    : (app as unknown as { receiver?: { client?: { on?: (e: string, f: () => void) => void } } })
    .receiver?.client;
  if (config.inbox) {
    log("reading the gateway inbox - the socket and its watchdog live in the gateway");
  } else if (socket?.on) {
    socket.on("connected", () => enter("connected"));
    socket.on("connecting", () => enter("connecting"));
    socket.on("reconnecting", () => enter("reconnecting"));
    socket.on("disconnecting", () => enter("disconnected"));
    socket.on("disconnected", () => enter("disconnected"));
    // Any traffic at all proves the socket is carrying events, whatever the
    // state machine believes about itself.
    socket.on("slack_event", () => enter("connected"));
  } else {
    log("socket state is not observable on this Bolt build - the watchdog is off");
  }

  const graceMs = config.connectionGraceMs ?? CONNECTION_GRACE_MS;
  const giveUp =
    config.onConnectionLost ??
    ((h: ConnectionHealth) => {
      log(`giving up: ${describeConnection(h, Date.now())}. Exiting so the supervisor restarts me.`);
      process.exit(1);
    });
  let watchdog: ReturnType<typeof setInterval> | undefined;
  const handle = createHandler(config, deps, log);
  /** Which inbox row a listener is handling, read from Bolt's context. */
  const inboxOf = (context: InboxContext): Incoming["inbox"] =>
    typeof context.inboxRowId === "number"
      ? { rowId: context.inboxRowId, attempt: context.inboxAttempt ?? 1 }
      : undefined;
  // The real WebClient is a superset of the minimal SlackClient seam.
  const asClient = (client: WebClient) => client as unknown as SlackClient;
  const ctx: ListenerContext = { app, config, deps, log, handle, asClient };
  const { threadInfo, autoFollow } = createThreadFollow({ deps, log });

  /**
   * The gate in front of untagged messages in a followed thread: buffer, wait
   * for quiet, ask the cheap model, and only then run the main turn on the
   * whole batch (`domain/followGate.ts`, `application/followGate.ts`).
   */
  type GateItem = {
    userId: string;
    text: string;
    ts: string;
    client: SlackClient;
    say: Incoming["say"];
    teamId?: string;
    inbox?: Incoming["inbox"];
    viaBot?: boolean;
  };
  const gateNames = new Map<string, string>();
  const gateNameOf = async (client: SlackClient, id: string): Promise<string> => {
    const hit = gateNames.get(id);
    if (hit) return hit;
    const name = (await fetchDisplayName(client, id)) ?? id;
    gateNames.set(id, name);
    return name;
  };
  /** The few messages before the batch, oldest first; empty when Slack will not say. */
  const gateContext = async (
    client: SlackClient,
    channel: string,
    threadTs: string,
    beforeTs: string,
    me: string | undefined,
  ): Promise<GateContextLine[]> => {
    try {
      const res = (await (client as unknown as {
        conversations: {
          replies: (a: unknown) => Promise<{ messages?: { user?: string; bot_id?: string; text?: string; ts?: string }[] }>;
        };
      }).conversations.replies({ channel, ts: threadTs, limit: 200 })) ?? {};
      const before = (res.messages ?? []).filter((x) => x.text?.trim() && x.ts !== undefined && x.ts < beforeTs);
      return await Promise.all(
        before.slice(-GATE_CONTEXT_LINES).map(async (x) => ({
          author: x.user ? await gateNameOf(client, x.user) : "a bot",
          text: x.text ?? "",
          ...(x.user && x.user === me ? { own: true } : {}),
        })),
      );
    } catch (err) {
      log(`follow gate context failed channel=${channel} thread=${threadTs}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };
  const gateModel = deps.gatePolicy
    ? createGateModel({ llm: deps.llm, policy: deps.gatePolicy, botName: () => config.botName })
    : undefined;
  const followGate = createFollowGate<GateItem>({
    settings: () => gateSettings((k) => deps.settings?.get(k)),
    now: () => deps.clock(),
    log,
    decide: async ({ channel, threadTs, items }) => {
      if (!gateModel) throw new Error("no gate model wired");
      // Muted after the batch was buffered: `handle` would drop it anyway, so
      // do not spend the cheap model's call on it either.
      if (deps.mutes?.isMuted(channel, threadTs)) return { verdict: "skip", reason: "thread muted" };
      const last = items[items.length - 1]!;
      const me = await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup"));
      return gateModel({
        channel,
        threadTs,
        actor: last.userId,
        context: await gateContext(last.client, channel, threadTs, items[0]!.ts, me),
        batch: await Promise.all(
          items.map(async (i) => ({ author: await gateNameOf(i.client, i.userId), text: i.text })),
        ),
      });
    },
    run: async ({ channel, threadTs, items }) => {
      const last = items[items.length - 1]!;
      // Role, tool policy and access come from whoever the turn runs as: the
      // least-privileged author in the batch, never just the newest.
      const rankOf = (userId: string): number => {
        const d = decideAccess(userId, deps.ownerSlackId, deps.users.get);
        // Higher outranks lower; someone not allowed ranks below every role.
        return d.allowed ? roleRank(deps.roles ?? seededBook(), d.user.role) + 1 : 0;
      };
      const runAs = leastPrivilegedAuthor(items, rankOf);
      await handle({
        channelId: channel,
        userId: runAs.userId,
        teamId: runAs.teamId,
        inbox: last.inbox,
        text: last.text,
        threadTs,
        messageTs: last.ts,
        client: last.client,
        following: true,
        ...(items.some((i) => i.viaBot) ? { viaBot: true } : {}),
        typed: true,
        batch: items.map((i) => ({ userId: i.userId, text: i.text, messageTs: i.ts })),
        say: last.say,
      });
    },
  });
  const retireOnReply = async (client: unknown, m: Parameters<typeof retireOpenKit>[2]) =>
    retireOpenKit(client, await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup")), m, log);

  // @-mentions in channels -> reply in the same thread.
  app.event("app_mention", async ({ event, client, say, context }) => {
    const e = event as { channel: string; user?: string; bot_id?: string; text: string; ts: string; thread_ts?: string; attachments?: RawAttachment[] };
    if (!e.user) return;
    // A person writing starts the run of bot turns over, muted or not.
    if (!e.bot_id) botLoops.human(loopKey(e.channel, threadKeyOf(e)));
    const ownId = e.bot_id && acceptedBotIds.length ? await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup")) : undefined;
    // Bolt already drops the bot's own events, so an unknown own id does not unaccept a tag.
    const mentionBot = isAcceptedBot(e, acceptedBotIds, ownId);
    if (mutedAway(deps.mutes, config.commandPrefix, e.channel, threadKeyOf(e), e.text)) {
      log(`mute drop channel=${e.channel} thread=${threadKeyOf(e)} user=${e.user}: tagged`);
      return;
    }
    if (mentionBot && !admitBotTurn(e.channel, threadKeyOf(e), e.user)) return;
    // A tag that runs a chat turn for an allowed user takes the buffered batch
    // over (the turn reads it in the thread). A stranger's tag (an access
    // request) or a command line answers none of it: the batch fires on its own.
    if (
      takesOverBatch({
        allowed: decideAccess(e.user, deps.ownerSlackId, deps.users.get).allowed,
        isCommand: commandLineOf(e.text, config.commandPrefix) !== undefined || reviewRequestIn(e.text) !== undefined,
        hasText: hasContent(withForwards(e.text, e.attachments)),
      })
    ) {
      followGate.cancel({ channel: e.channel, threadTs: threadKeyOf(e) }, "tagged message");
    }
    void retireOnReply(client, { ...e, user: e.user });
    await autoFollow(asClient(client), e.channel, threadKeyOf(e), e.user);
    await handle({
      channelId: e.channel,
      userId: e.user,
      teamId: context.teamId,
      inbox: inboxOf(context as InboxContext),
      text: withForwards(e.text, e.attachments),
      mentioned: true,
      ...(mentionBot ? { viaBot: true } : {}),
      typed: true,
      threadTs: threadKeyOf(e),
      messageTs: e.ts,
      client: asClient(client),
      say: say as Incoming["say"],
    });
  });

  // Approve / Reject on a held command. Only owner and admin get anywhere.
  const onApprovalButton = async ({ ack, body, action }: ApprovalArgs) => {
    await ack();
    const clicked = body.user?.id;
    const value = action?.value;
    if (!clicked || !value) return;
    try {
      const outcome = await decideCommandApproval(
        deps,
        { slackUserId: clicked, actionId: action.action_id ?? "", value },
        ({ actor, line, channelId, threadTs }) =>
          dispatchCommand(deps, actor, channelId, line, {
            prefix: config.commandPrefix,
            slash: config.slashCommand,
            threadTs,
            preApproved: true,
            reply: deps.slack
              ? async (text: string) => void (await deps.slack!.post(channelId, text, threadTs, SIGNATURES.command))
              : undefined,
          }),
      );
      log(`command approval ${outcome.kind}`);
      // Settle the notice so a decided request cannot be clicked again.
      const settled =
        outcome.kind === "approved"
          ? `✅ approved - <@${outcome.requester}> ran \`${outcome.line}\``
          : outcome.kind === "rejected"
            ? `❌ rejected <@${outcome.requester}>'s command`
            : undefined;
      if (settled && body.channel?.id && body.message?.ts) {
        await deps.slack?.settleInteractive(body.channel.id, body.message.ts, settled).catch(logAndIgnore("settle interactive message"));
      }
    } catch (err) {
      log(`command approval failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  app.action({ action_id: APPROVE_ACTION }, onApprovalButton as never);
  app.action({ action_id: REJECT_ACTION }, onApprovalButton as never);

  // Confirm / Cancel on a `cloudwatch` request. `jv:` like every element of
  // ours, but decided HERE and never handed to the model (the kit listener
  // skips `CODE_ACTION_PREFIX`): a press that ran a billed query by way of a
  // model turn could be talked into running without one.
  app.action(new RegExp(`^${CODE_ACTION_PREFIX}`), (async ({ ack, body, action, client }: Omit<ApprovalArgs, "body"> & { body: ApprovalArgs["body"] & { message?: { ts?: string; thread_ts?: string } }; client: KitClient }) => {
    await ack();
    const by = body.user?.id;
    const value = action?.value;
    if (!by || !value || !deps.cloudwatch) return;
    try {
      const outcome = await decideCloudwatch(deps.cloudwatch, { slackUserId: by, actionId: action.action_id ?? "", value });
      log(`cloudwatch press ${outcome.kind} by ${by}`);
      const channel = body.channel?.id;
      const refusal =
        outcome.kind === "refused"
          ? `Only <@${outcome.requester}> or the owner can answer this CloudWatch request.`
          : outcome.kind === "expired"
            ? "That CloudWatch request expired, so nothing ran. Ask again."
            : outcome.kind === "decided"
              ? "That CloudWatch request was already answered."
              : undefined;
      // Told privately, so a stray press in a shared thread does not add noise.
      if (refusal && channel) {
        await client.chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: refusal })
          .catch(logAndIgnore("cloudwatch press notice"));
      }
    } catch (err) {
      log(`cloudwatch press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  // Approve / Reject on a script loop a turn wrote. Decided HERE and never
  // handed to the model (the kit listener skips `LOOP_ACTION_PREFIX`): a press
  // that went through a model turn could be talked into approving its own shell.
  app.action(new RegExp(`^${LOOP_ACTION_PREFIX}`), (async ({ ack, body, action, client }: Omit<ApprovalArgs, "body"> & { body: ApprovalArgs["body"] & { message?: { ts?: string; thread_ts?: string; edited?: unknown; blocks?: { text?: { text?: string } }[] } }; client: KitClient }) => {
    await ack();
    const by = body.user?.id;
    const value = action?.value;
    if (!by || !value || !deps.loopApproval) return;
    try {
      const outcome = await decideLoop(deps.loopApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
        edited: body.message?.edited !== undefined,
        shown: (body.message?.blocks ?? []).flatMap((b) => (typeof b.text?.text === "string" ? [b.text.text] : [])),
      });
      log(`loop press ${outcome.kind} by ${by}`);
      const channel = body.channel?.id;
      const refusal =
        outcome.kind === "refused"
          ? "Only the owner can approve or reject a script loop."
          : outcome.kind === "forged"
            ? "That button is not on the approval DM I posted for this loop, so it changed nothing."
            : outcome.kind === "expired"
            ? "That script loop expired with no answer and was deleted. Ask me again."
            : outcome.kind === "decided"
              ? "That script loop was already answered."
              : undefined;
      if (refusal && channel) {
        await client.chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: refusal })
          .catch(logAndIgnore("loop press notice"));
      }
    } catch (err) {
      log(`loop press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  // Approve / Reject on a learning that is not the owner's own typing. Decided
  // HERE and never handed to the model (the kit listener skips
  // `LEARNING_ACTION_PREFIX`): a press that went through a model turn could be
  // talked into approving the very fact a prompt injection just proposed.
  app.action(new RegExp(`^${LEARNING_ACTION_PREFIX}`), (async ({ ack, body, action, client }: Omit<ApprovalArgs, "body"> & { body: ApprovalArgs["body"] & { message?: { ts?: string; thread_ts?: string; edited?: unknown; blocks?: ({ text?: { text?: string } } & Record<string, unknown>)[] } }; client: KitClient }) => {
    await ack();
    const by = body.user?.id;
    const value = action?.value;
    if (!by || !value || !deps.learningApproval) return;
    try {
      const outcome = await decideLearningPress(deps.learningApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
        edited: body.message?.edited !== undefined,
        shown: (body.message?.blocks ?? []).flatMap((b) => (typeof b.text?.text === "string" ? [b.text.text] : [])),
        blocks: body.message?.blocks ?? [],
      });
      log(`learning press ${outcome.kind} by ${by}`);
      const channel = body.channel?.id;
      const notice =
        outcome.kind === "refused"
          ? refusalText(outcome.why, outcome.id)
          : outcome.kind === "failed"
            ? `I could not keep that, so it is still pending: ${outcome.violations.join("; ")}`
            : undefined;
      if (notice && channel) {
        await client.chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("learning press notice"));
      }
    } catch (err) {
      log(`learning press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  // Approve / Reject on a skill draft the learning harvest proposed. Decided
  // HERE and never handed to the model (the kit listener skips
  // `HARVEST_ACTION_PREFIX`), by the same rule as a learning: a press that went
  // through a model turn could be talked into approving what a prompt injection
  // just drafted.
  app.action(new RegExp(`^${HARVEST_ACTION_PREFIX}`), (async ({ ack, body, action, client }: Omit<ApprovalArgs, "body"> & { body: ApprovalArgs["body"] & { message?: { ts?: string; thread_ts?: string; edited?: unknown; blocks?: Record<string, unknown>[] } }; client: KitClient }) => {
    await ack();
    const by = body.user?.id;
    const value = action?.value;
    if (!by || !value || !deps.skillDraftApproval) return;
    try {
      const outcome = await decideSkillDraftPress(deps.skillDraftApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
        edited: body.message?.edited !== undefined,
        blocks: body.message?.blocks ?? [],
      });
      log(`skill draft press ${outcome.kind} by ${by}`);
      const channel = body.channel?.id;
      const notice = draftPressNotice(outcome);
      if (notice && channel) {
        await client.chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("skill draft press notice"));
      }
    } catch (err) {
      log(`skill draft press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  registerCredentialModals(ctx);
  registerMenuHandlers(ctx);


  const { onKitAction, onKitView, onBugReportPress, onReviewRunPress, onCoordinatorPress } = createKitListeners(deps.kitViews, handle, log, inboxOf, deps.bugReportApproval, deps.reviewRunApproval, acceptedBotIds, deps.coordinatorApproval);
  app.action(new RegExp(`^${BUG_REPORT_ACTION_PREFIX}`), onBugReportPress as never);
  app.action(new RegExp(`^${REVIEW_RUN_ACTION_PREFIX}`), onReviewRunPress as never);
  // The legacy prefix too: blocker messages posted before the rename still carry those ids.
  app.action(new RegExp(`^(${COORDINATOR_ACTION_PREFIX}|${LEGACY_ACTION_PREFIX})`), onCoordinatorPress as never);
  app.action(KIT_PATTERN, onKitAction as never);
  app.view({ callback_id: KIT_PATTERN, type: "view_submission" }, onKitView as never);
  app.view({ callback_id: KIT_PATTERN, type: "view_closed" }, onKitView as never);

  /**
   * Slack's OWN stop button, on an agent session.
   *
   * Subscribing to this event is what makes that button interactive at all -
   * without the subscription Slack draws a loading indicator nobody can press,
   * which looks like a control and does nothing. Two things are owed on a
   * press, and the second is the one easy to miss: stop the work, and close
   * the streams Slack names, or the session sits in `processing` with no way
   * out. The streams are closed either way, because a press with nothing left
   * running still has to leave that state.
   */
  app.event(AGENT_SESSION_STOPPED as never, createSessionStopHandler(deps, log) as never);

  registerReactionHandlers(ctx);
  // Direct messages -> reply inline. Ignore bot echoes and non-DM channels.

  app.message(async ({ message, client, say, context }) => {
    const m = message as RawMessage & { channel: string; ts: string };
    // A reply watch is owed its answer whether or not the bot may talk in the thread, so this comes before the mute check and
    // before any decision about handling the message at all. Never awaited into the message's own path: it must not delay or break it.
    if (deps.onMessage) void deps.onMessage(m).catch(ignoreQuietly("reply watch event"));
    // A bot's message counts as a person's only when its id is allowlisted and
    // it carries a user that is not the bot itself; the bot's own id is needed
    // for that, so an unknown one leaves every bot message dropped.
    const ownId = m.bot_id && acceptedBotIds.length ? await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup")) : undefined;
    const viaBot = !!ownId && isAcceptedBot(m, acceptedBotIds, ownId);
    const asPerson = !m.bot_id || viaBot;
    // Muted: nothing from a person gets through, tagged, followed or a DM
    // reply - and nothing is touched on the way, not even a retired card.
    if (m.user && asPerson && isSpeech(m.subtype) && (m.text || hasAudio(m.files) || hasForward(m.attachments)) && mutedAway(deps.mutes, config.commandPrefix, m.channel, threadKeyOf(m), m.text ?? "")) {
      log(`mute drop channel=${m.channel} thread=${threadKeyOf(m)} user=${m.user}`);
      return;
    }
    // Any human reply in a thread, handled or not: a typed answer settles a
    // question whoever it was asked of.
    if (m.user && asPerson && isSpeech(m.subtype)) void retireOnReply(client, m);
    // Only an actual person ends a run of bot turns, not another bot's post.
    if (m.user && !m.bot_id && isSpeech(m.subtype)) botLoops.human(loopKey(m.channel, threadKeyOf(m)));
    if (!shouldHandleDm(m, viaBot ? acceptedBotIds : [])) {
      // Three ways a thread is one it keeps up with, tag or no tag. It OPENED
      // this one - it started the conversation, so it is expected to follow
      // it. Or somebody ASKED it to, with `follow`, which is how a thread
      // started by a person gets the same treatment. Or it is just it and
      // one person talking, who should not have to tag it on every line.
      const me = await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup"));
      if (!couldFollowThread(m, me, viaBot ? acceptedBotIds : [])) return;
      if (!me) {
        log(`follow skip channel=${m.channel} thread=${m.thread_ts} user=${m.user}: bot id unknown`);
        return;
      }
      const asked = deps.follows?.isFollowed(m.channel, m.thread_ts!) === true;
      const ownThreadsOff =
        deps.settings?.get("follow_own_threads")?.trim().toLowerCase() === "off";
      // Only look the thread up when the answer could still depend on it: the
      // lookup is a Slack call, and an explicit follow already settles it. A
      // thread that is just it and one person is followed too, setting or not.
      // Always looked up (cached 30s): a one-on-one thread must be recognised
      // from the thread even after auto-follow made it `asked`.
      const info = await threadInfo(asClient(client), m.channel, m.thread_ts!);
      const ownThread = !!info && !ownThreadsOff && info.author === me;
      const oneOnOne =
        !!info && isOneOnOneThread({ participants: info.participants, author: m.user!, botUserId: me });
      // Every human reply in a thread gets one line, follow or not. So a reply
      // with NO line here never reached the bot at all - Slack did not deliver
      // the event - and that is a different fix from a decision that said no.
      const optedOut = !asked && deps.follows?.isOptedOut(m.channel, m.thread_ts!) === true;
      const verdict = followVerdict({ asked, ownThread, ownThreadsOff, oneOnOne, optedOut });
      // A one-on-one is followed for good from here, so a second person
      // joining does not end it.
      if (verdict.why === "one-on-one") deps.follows?.autoAdd(m.channel, m.thread_ts!, m.user!, deps.clock());
      log(
        `follow ${verdict.follow ? "yes" : "skip"} channel=${m.channel} (${m.channel_type ?? "?"}) ` +
          `thread=${m.thread_ts} user=${m.user}: ${verdict.why}` +
          (info ? ` author=${info.author ?? "?"} participants=${info.participants.join(",") || "none"}` : ""),
      );
      if (!verdict.follow) return;
      if (viaBot && !admitBotTurn(m.channel, threadKeyOf(m), m.user)) return;
      // A voice message is heard before anything else sees it: its transcript is its text.
      // Only for somebody on the allowlist: a stranger's message is ignored anyway, and
      // must not cost a download, ffmpeg and a whisper run.
      const allowed = decideAccess(m.user!, deps.ownerSlackId, deps.users.get).allowed;
      const said = withForwards(await textWithVoice(m.text ?? "", allowed ? m.files : undefined, config.transcribe, log), allowed ? m.attachments : undefined);
      // Tagged messages, DMs, one-on-one threads and command lines are never
      // held: they are answered at once, as before. Only the untagged routes
      // into a thread it is a guest in wait for a quiet moment and the gate.
      // Somebody off the allowlist is not buffered either - their message
      // would be ignored anyway, and must not cost a gate call.
      const route = gateRoute({
        wired: !!deps.gatePolicy,
        enabled: gateSettings((k) => deps.settings?.get(k)).enabled,
        route: verdict.why,
        isCommand: commandLineOf(m.text ?? "", config.commandPrefix) !== undefined,
        oneOnOne,
        allowed,
      });
      if (route === "gate") {
        // Held until the batch is skipped or answered, so the inbox row stays
        // `running` meanwhile and a restart redelivers it.
        await followGate.submit(
          { channel: m.channel, threadTs: m.thread_ts! },
          {
            userId: m.user!,
            text: said,
            ts: m.ts,
            client: asClient(client),
            say: say as Incoming["say"],
            teamId: context.teamId,
            inbox: inboxOf(context as InboxContext),
            ...(viaBot ? { viaBot: true } : {}),
          },
        );
        return;
      }
      // Answered at once (a one-on-one thread, the gate off): a batch still
      // buffered for this thread is taken over, not answered later out of order
      // - but only by a message that runs a chat turn for an allowed user. A
      // stranger or a command line leaves it to fire on its own.
      if (
        takesOverBatch({
          allowed,
          isCommand: commandLineOf(m.text ?? "", config.commandPrefix) !== undefined,
          hasText: hasContent(said),
        })
      ) {
        followGate.cancel({ channel: m.channel, threadTs: m.thread_ts! }, "message answered at once");
      }
      await handle({
        channelId: m.channel,
        userId: m.user!,
        teamId: context.teamId,
        inbox: inboxOf(context as InboxContext),
        text: said,
        threadTs: threadKeyOf(m),
        messageTs: m.ts,
        client: asClient(client),
        following: true,
        ...(viaBot ? { viaBot: true } : {}),
        typed: true,
        say: say as Incoming["say"],
      });
      return;
    }
    if (viaBot && !admitBotTurn(m.channel, threadKeyOf(m), m.user)) return;
    // A voice message is heard before anything else sees it: its transcript is its text.
    const said = withForwards(await textWithVoice(m.text ?? "", m.files, config.transcribe, log), m.attachments);
    await handle({
      channelId: m.channel,
      userId: m.user!,
      teamId: context.teamId,
      inbox: inboxOf(context as InboxContext),
      text: said,
      threadTs: threadKeyOf(m),
      messageTs: m.ts,
      typed: true,
      ...(viaBot ? { viaBot: true } : {}),
      client: asClient(client),
      // Slack never sends `app_mention` for a DM, so a tag that opens the text
      // is the only sign the bot was addressed - which `respond` needs before a
      // spoken "review <pr>" may run. Only the bot's own tag counts, not every
      // DM. A thread reply in a DM comes through here too (never `following`).
      ...(opensWithBotTag(m.text ?? "", await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup")))
        ? { mentioned: true }
        : {}),
      say: say as Incoming["say"],
    });
  });

  registerSlashCommands(ctx);

  return {
    start: async () => {
      await app.start();
      // `start()` resolving means the socket opened, even if the event did not
      // reach us before this point.
      if (!config.inbox && health.state === "unknown") enter("connected");
      if (socket?.on) {
        watchdog = setInterval(() => {
          if (shouldGiveUp(health, Date.now(), graceMs)) giveUp(health);
        }, config.connectionCheckMs ?? 30_000);
        // A watchdog is not a reason to keep an otherwise-finished process alive.
        watchdog.unref?.();
      }
      log(`${config.botName} is online via ${config.inbox ? "the gateway inbox" : "Socket Mode"}.${config.streamUpdates ? " streaming on." : ""}`);
    },
    stop: async () => {
      if (watchdog) clearInterval(watchdog);
      await app.stop();
    },
    /** Whether the bot can currently hear Slack, for the dashboard. */
    health: () => (config.inbox ? config.inbox.health() : { ...health }),
    /** Envelopes being handled right now; zero when not reading an inbox. */
    inFlight: () => config.inbox?.inFlight() ?? 0,
    /** Stop taking envelopes from the inbox, ahead of a restart. No-op on a socket. */
    pauseIntake: (): void => config.inbox?.pause(),
    /** A restart waits: envelopes taken from now on run on `ms`. No-op on a socket. */
    budgetIntake: (ms: number): void => config.inbox?.budget(ms),
    /** Envelopes being handled that were taken before a restart was asked for. */
    unbudgetedInFlight: () => config.inbox?.unbudgetedInFlight() ?? 0,
    /** Mark the envelopes still running as cut by a planned restart. */
    markCut: (): number => config.inbox?.markCut() ?? 0,
  };
};
