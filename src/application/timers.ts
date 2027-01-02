import { WebClient } from "@slack/web-api";
import type { AppConfig } from "../config/env.ts";
import { SIGNATURES } from "../domain/messageFooter.ts";
import { sessionThreadKey } from "../domain/agentSession.ts";
import { decideAccess } from "../domain/access.ts";
import { SWEEP_TICK_MS } from "../domain/stuckWork.ts";
import { teamFromPermalink } from "../domain/mindful.ts";
import { classifyMessage, classifySystem, parsePromiseVerdict } from "../domain/stalePromise.ts";
import { OFFLINE_ALARM_REQUEST_TIMEOUT_MS, OFFLINE_ALARM_TICK_MS } from "../domain/offlineAlarm.ts";
import { noTools } from "../domain/toolPolicy.ts";
import { SETTING_KEYS, type SettingsRepo } from "../infrastructure/db/settingsRepo.ts";
import { createOrcaCli } from "../infrastructure/system/orcaTerminal.ts";
import { createOfflineAlarmSlack } from "../infrastructure/slack/offlineAlarmClient.ts";
import { GATE_TIMEOUT_MS } from "./followGate.ts";
import { createStuckSweeper } from "./stuckSweeper.ts";
import { createIdleReaper } from "./idleReaper.ts";
import { createStalePromiseSweep } from "./stalePromiseSweep.ts";
import { createOfflineAlarm } from "./offlineAlarm.ts";
import type { LateBound } from "./lateBound.ts";
import type { LlmPort } from "./ports.ts";
import type { RespondDeps } from "./respond.ts";
import type { RunRegistry } from "./runRegistry.ts";
import type { createCoordinator } from "./coordinator.ts";
import type { createCommandTickets } from "./commandTickets.ts";
import type { createWatcher } from "./watcher.ts";
import type { createJobEngine } from "./jobEngine.ts";
import type { createLoopRunner } from "./loops.ts";
import type { createReminderSender } from "./reminders.ts";
import type { createInnerChild } from "./innerChild.ts";
import type { createLearningHarvest } from "./learningHarvest.ts";
import type { createReviewInbox } from "./reviewInbox.ts";
import type { createOrcaQuestionBridge } from "./orcaQuestions.ts";
import type { loadBotProfile } from "./botProfile.ts";
import type { createStuckWorkProbe } from "../infrastructure/system/stuckWorkProbe.ts";
import type { createSlackAdmin } from "../infrastructure/slack/adminClient.ts";
import type { createActivityLog } from "../infrastructure/logger.ts";
import type { openInbox } from "../infrastructure/inbox/inboxRepo.ts";
import type { createDashboard } from "../infrastructure/dashboard/server.ts";
import type { UserRepo } from "../infrastructure/db/userRepo.ts";
import type { createMessageRepo } from "../infrastructure/db/messageRepo.ts";
import type { createWatchRepo } from "../infrastructure/db/watchRepo.ts";
import type { createReminderRepo } from "../infrastructure/db/reminderRepo.ts";
import type { createOrcaQuestionRepo } from "../infrastructure/db/orcaQuestionRepo.ts";

/**
 * How often the watcher looks for a due check. Slightly under the fastest
 * interval a watch may ask for, so `--every 15s` is roughly honoured rather
 * than quietly becoming 30.
 */
const WATCH_TICK_MS = 10_000;

export type TimersDeps = {
  config: AppConfig;
  clock: () => number;
  settings: SettingsRepo;
  slackAdmin: ReturnType<typeof createSlackAdmin>;
  activity: ReturnType<typeof createActivityLog>;
  users: UserRepo;
  messages: ReturnType<typeof createMessageRepo>;
  watches: ReturnType<typeof createWatchRepo>;
  reminders: ReturnType<typeof createReminderRepo>;
  orcaQuestionRepo: ReturnType<typeof createOrcaQuestionRepo>;
  runs: RunRegistry;
  llm: LlmPort;
  profile: () => ReturnType<typeof loadBotProfile>;
  sandboxCwd: string;
  modelsForRoles: () => Record<string, string | undefined>;
  /** Refreshes the model catalog when it is due. */
  modelCatalogTick: () => Promise<void>;
  /** Keeps the sandbox image at the host's claude CLI version; absent without `TURN_SANDBOX=container` or with a pinned image. */
  turnImageTick?: () => Promise<void>;
  stuckWorkProbe: ReturnType<typeof createStuckWorkProbe>;
  coordinator: ReturnType<typeof createCoordinator>;
  watcher: ReturnType<typeof createWatcher>;
  /** The durable job engine (`JOB_ENGINE=on`); undefined when off. */
  jobEngine?: ReturnType<typeof createJobEngine> | undefined;
  loopRunner: ReturnType<typeof createLoopRunner>;
  reminderSender: ReturnType<typeof createReminderSender>;
  orcaBridge: ReturnType<typeof createOrcaQuestionBridge> | undefined;
  innerChild: ReturnType<typeof createInnerChild>;
  learningHarvest: ReturnType<typeof createLearningHarvest>;
  reviewInbox: ReturnType<typeof createReviewInbox>;
  /** Shutdown: what it stops, in order, besides the timers. */
  commandTickets: ReturnType<typeof createCommandTickets>;
  dashboard: ReturnType<typeof createDashboard>;
  webhookServer: { stop: () => void } | undefined;
  slack: { stop: () => Promise<void> };
  inbox: ReturnType<typeof openInbox> | undefined;
  db: { close: () => void };
  deps: RespondDeps;
  /** Timeout of the idle reaper's `orca` calls (the same slower budget the worker-usage reads get). */
  reapOrcaTimeoutMs: number;
  isDraining: () => boolean;
  tickFailed: (name: string) => (e: unknown) => void;
  late: LateBound;
};

/**
 * Every timer of the process (watch tick, stuck sweeper, idle reaper, stale-promise sweep, coordinator tick, offline
 * alarm) and the shutdown that stops them. All unref'd, so none keeps the process alive.
 */
export const startTimers = ({
  config,
  clock,
  settings,
  slackAdmin,
  activity,
  users,
  messages,
  watches,
  reminders,
  orcaQuestionRepo,
  runs,
  llm,
  profile,
  sandboxCwd,
  modelsForRoles,
  modelCatalogTick,
  turnImageTick,
  stuckWorkProbe,
  coordinator,
  watcher,
  jobEngine,
  loopRunner,
  reminderSender,
  orcaBridge,
  innerChild,
  learningHarvest,
  reviewInbox,
  commandTickets,
  dashboard,
  webhookServer,
  slack,
  inbox,
  db,
  deps,
  reapOrcaTimeoutMs,
  isDraining,
  tickFailed,
  late,
}: TimersDeps): void => {
  const watchTimer = setInterval(() => {
    void reminderSender.tick().catch(tickFailed("remind"));
    // These start turns. While a restart waits they hold: watches and review
    // requests stay on their rows, and the next process carries on with them.
    if (isDraining()) return;
    void watcher.tick().catch(tickFailed("watch"));
    void jobEngine?.tick().catch(tickFailed("jobs"));
    void loopRunner.tick().catch(tickFailed("loop"));
    void innerChild.tick().catch(tickFailed("inner-child"));
    void learningHarvest.tick().catch(tickFailed("harvest"));
    void reviewInbox.tick().catch(tickFailed("review-inbox"));
    void late.reviewRounds?.tick().catch(tickFailed("review-rounds"));
    // Questions Orca workers are blocked on, put to the threads that started them.
    void orcaBridge?.tick().catch(tickFailed("orca-questions"));
    // Calls that arrived while a restart drained, or a previous process left.
    void late.githubApp?.tick().catch(tickFailed("github-app"));
  }, WATCH_TICK_MS);
  (watchTimer as { unref?: () => void }).unref?.();

  // Stuck work nobody is moving - a dispatched Orca task whose worker is gone,
  // a PR on this repo with nothing new for 30 min - DMed to the owner every
  // 15 min, each item at most once in a few hours. Starts no turn, so it keeps
  // sweeping while a restart drains; the first sweep is a minute after boot,
  // since restarts come more often than every 15 min.
  const stuckSweeper = createStuckSweeper({
    clock,
    scan: stuckWorkProbe.scan,
    settings,
    seenKey: SETTING_KEYS.stuckSweepSeen,
    ownerSlackId: config.ownerSlackId,
    postDm: (user, text) => slackAdmin.postDm(user, text, SIGNATURES.stuckSweeper),
    team: async (work) => {
      const anchor = work.tasks.find((t) => t.owner)?.owner ?? work.prs.find((p) => p.owner)?.owner;
      return anchor && slackAdmin.permalink
        ? teamFromPermalink(await slackAdmin.permalink(anchor.channelId, anchor.threadTs))
        : undefined;
    },
    prefix: config.commandPrefix,
    log: (msg) => console.error(`[stuck-sweep] ${msg}`),
  });
  const firstSweep = setTimeout(() => void stuckSweeper.tick(), 60_000);
  const sweepTimer = setInterval(() => void stuckSweeper.tick(), SWEEP_TICK_MS);
  (firstSweep as { unref?: () => void }).unref?.();
  (sweepTimer as { unref?: () => void }).unref?.();

  // Orca worker sessions left open at their prompt after the work ended (each
  // ~250MB plus MCP children) are closed through Orca once idle for hours,
  // unless a watch or a question still needs them. ORCA_REAP_INTERVAL_MS=0 is off.
  const reapEveryMs = config.orcaReap.intervalMs;
  const idleReaper =
    reapEveryMs > 0
      ? createIdleReaper({
          clock,
          orca: createOrcaCli("orca", reapOrcaTimeoutMs),
          watchChecks: () => watches.waiting(1000).map((w) => w.check),
          askingDispatches: () => orcaQuestionRepo.askingDispatches(),
          idleMs: config.orcaReap.idleMs,
          dryRun: config.orcaReap.dryRun,
          log: (msg) => console.error(`[orca-reaper] ${msg}`),
        })
      : undefined;
  const firstReap = idleReaper ? setTimeout(() => void idleReaper.tick(), 120_000) : undefined;
  const reapTimer = idleReaper ? setInterval(() => void idleReaper.tick(), reapEveryMs) : undefined;
  (firstReap as { unref?: () => void } | undefined)?.unref?.();
  (reapTimer as { unref?: () => void } | undefined)?.unref?.();

  // A turn that ended on "next I will ..." with nothing left to do it (no turn,
  // watch, reminder or worker) stalls until someone prods it. Every 15 min the
  // sweep steers each such thread's session once, through the same internal
  // turn `tell` starts; nothing is posted to Slack by the sweep. It starts
  // turns, so it holds while a restart drains. STALE_PROMISE_INTERVAL_MS=0 is off.
  const staleEveryMs = config.stalePromise.intervalMs;
  const stalePromise =
    staleEveryMs > 0
      ? createStalePromiseSweep({
          clock,
          enabled: () => !isDraining(),
          threads: messages.endedOnBot,
          replies: (channel, threadTs) => slackAdmin.replies(channel, threadTs),
          turnRunning: (channel, threadTs) => runs.inThread(sessionThreadKey(channel, threadTs)).length > 0,
              watches: watches.waitingAt,
          reminders: reminders.waitingAt,
          liveWorker: async (channelId, threadTs) => (await deps.backgroundAgents?.liveForThread?.({ channelId, threadTs })) ?? false,
          // A cheap yes/no from the pal model (Haiku by default), no tools. A failed
          // call is no nudge: the thread is looked at again next sweep.
          confirm: async (text, who) =>
            parsePromiseVerdict(
              await llm.complete({
                system: classifySystem(profile().name),
                messages: [{ role: "user", content: classifyMessage(text), speakerId: who.slackUserId }],
                policy: {
                  skipPermissions: false,
                  cwd: sandboxCwd,
                  model: modelsForRoles().pal,
                  disallowedTools: noTools(config.dbMcpServers),
                  timeoutMs: GATE_TIMEOUT_MS,
                },
                bill: { actor: who.slackUserId, kind: "stale-promise", channel: who.channelId, threadTs: who.threadTs },
              }),
            ),
          mayRun: (id) => decideAccess(id, config.ownerSlackId, users.get).allowed,
          runTurn: deps.runTurn!,
          settings,
          nudgedKey: SETTING_KEYS.stalePromiseNudged,
          minAgeMs: config.stalePromise.minAgeMs,
          windowMs: config.stalePromise.windowMs,
          maxNudges: config.stalePromise.maxNudges,
          log: (msg) => console.error(`[stale-promise] ${msg}`),
          activity: (event, data) => activity.event(event, data),
        })
      : undefined;
  const firstStale = stalePromise ? setTimeout(() => void stalePromise.tick(), 180_000) : undefined;
  const staleTimer = stalePromise ? setInterval(() => void stalePromise.tick(), staleEveryMs) : undefined;
  (firstStale as { unref?: () => void } | undefined)?.unref?.();
  (staleTimer as { unref?: () => void } | undefined)?.unref?.();

  // The coordinator's tick: every COORDINATOR_INTERVAL_MS, never a process of its own. It starts a turn at most
  // once per tick and holds while a restart drains. The first tick is two minutes after boot.
  const coordinatorEveryMs = config.coordinator.enabled ? config.coordinator.intervalMs : 0;
  const firstCoordinator = coordinatorEveryMs > 0 ? setTimeout(() => void coordinator.tick(), 120_000) : undefined;
  const coordinatorTimer = coordinatorEveryMs > 0 ? setInterval(() => void coordinator.tick(), coordinatorEveryMs) : undefined;
  (firstCoordinator as { unref?: () => void } | undefined)?.unref?.();
  (coordinatorTimer as { unref?: () => void } | undefined)?.unref?.();

  // The model catalog: an hourly look at whether a refresh is due (`MODEL_CATALOG_REFRESH_HOURS`, or the claude CLI
  // updated itself). Its probes are runs of their own, so it holds while a restart drains. First look a minute after boot.
  const lookAtModels = (): void => {
    if (!isDraining()) void modelCatalogTick().catch(tickFailed("model catalog"));
  };
  const firstModels = config.modelCatalog.enabled ? setTimeout(lookAtModels, 60_000) : undefined;
  const modelsTimer = config.modelCatalog.enabled ? setInterval(lookAtModels, 60 * 60_000) : undefined;
  (firstModels as { unref?: () => void } | undefined)?.unref?.();
  (modelsTimer as { unref?: () => void } | undefined)?.unref?.();

  // The sandbox image: an hourly look, whose work (compare, build, selftest, switch) is once a day. It starts nothing
  // while a restart drains. First look three minutes after boot, when the sandbox has come up.
  const lookAtImage = turnImageTick ? () => void turnImageTick().catch(tickFailed("turn image")) : undefined;
  const firstImage = lookAtImage ? setTimeout(lookAtImage, 180_000) : undefined;
  const imageTimer = lookAtImage ? setInterval(lookAtImage, 60 * 60_000) : undefined;
  (firstImage as { unref?: () => void } | undefined)?.unref?.();
  (imageTimer as { unref?: () => void } | undefined)?.unref?.();

  // Dead man's switch for the host's flaky connection: keeps an "I'm offline"
  // notice armed on Slack's side, so an outage gets reported even though the
  // host cannot reach Slack to say so. Runs while draining too - a restart is
  // not an outage, and letting it lapse would make it look like one.
  const alarmChannel = config.offlineAlarmChannel;
  const offlineAlarm = alarmChannel
    ? createOfflineAlarm({
        channel: alarmChannel,
        slack: createOfflineAlarmSlack(
          new WebClient(config.slackBotToken, {
            retryConfig: { retries: 0 },
            timeout: OFFLINE_ALARM_REQUEST_TIMEOUT_MS,
            // A 429 would otherwise sleep out retry-after, which the timeout does not cover.
            rejectRateLimitedCalls: true,
          }),
        ),
        clock: Date.now,
        botName: () => profile().name,
        log: (l) => console.error(`[offline-alarm] ${l}`),
      })
    : undefined;
  void offlineAlarm?.tick();
  const alarmTimer = offlineAlarm ? setInterval(() => void offlineAlarm.tick(), OFFLINE_ALARM_TICK_MS) : undefined;
  (alarmTimer as { unref?: () => void } | undefined)?.unref?.();

  const shutdown = async () => {
    console.log("\nShutting down ...");
    clearInterval(watchTimer);
    clearTimeout(firstSweep);
    clearInterval(sweepTimer);
    clearTimeout(firstReap);
    clearInterval(reapTimer);
    clearTimeout(firstStale);
    clearInterval(staleTimer);
    clearTimeout(firstCoordinator);
    clearInterval(coordinatorTimer);
    clearInterval(alarmTimer);
    clearTimeout(firstModels);
    clearInterval(modelsTimer);
    clearTimeout(firstImage);
    clearInterval(imageTimer);
    // A deliberate stop is not an outage. This covers `launchctl kickstart -k`
    // and a Mac shutting down or logging out too (all SIGTERM): a few unarmed
    // seconds before the next process re-arms, and no notice for a shutdown.
    // `jarvis-restart.sh` exits without it, and the next process cancels the leftover.
    await offlineAlarm?.disarm();
    // Every turn's run ticket ends with the process, so a copy cannot be used while the turns are being cut.
    commandTickets.revokeAll();
    dashboard.stop();
    webhookServer?.stop();
    await slack.stop();
    inbox?.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
};
