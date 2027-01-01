import type { AppConfig } from "../config/env.ts";
import { SIGNATURES, hostOffsetMin } from "../domain/messageFooter.ts";
import { inQuietHours } from "../domain/coordinator.ts";
import { commandPerm } from "../domain/permissions.ts";
import { can as roleCan } from "../domain/roles.ts";
import { createShellCheck, type CheckEnv } from "../infrastructure/system/shellCheck.ts";
import type { LoopGrant } from "../domain/writeTargets.ts";
import { createOrcaCli, orcaTurnEnv } from "../infrastructure/system/orcaTerminal.ts";
import { createOrcaQuestionRepo } from "../infrastructure/db/orcaQuestionRepo.ts";
import { createWatcher } from "./watcher.ts";
import { createJobEngine } from "./jobEngine.ts";
import { createJobRepo } from "../infrastructure/db/jobRepo.ts";
import { lookAtWorker, realWorkerLookDeps } from "../infrastructure/system/orcaWorkerLook.ts";
import { createStallGuard } from "./stallGuard.ts";
import { OPEN_STATUSES } from "../domain/journey.ts";
import { rearmWatch } from "./coordinator.ts";
import type { PriceTable } from "../domain/workerUsage.ts";
import { keepWorkerUsage } from "./workerCost.ts";
import { releaseClaimsOnWorkerEnd } from "./writerClaims.ts";
import { revokeOnWorkerEnd } from "./workerTickets.ts";
import { createOrcaQuestionBridge } from "./orcaQuestions.ts";
import { createReminderSender } from "./reminders.ts";
import { createLoopRunner } from "./loops.ts";
import { expirePendingLoops, type LoopApprovalDeps } from "./loopApproval.ts";
import type { LateBound } from "./lateBound.ts";
import type { RespondDeps } from "./respond.ts";
import type { createCiGate } from "./ciGate.ts";
import type { createBackgroundWatch } from "./backgroundWatch.ts";
import type { createWriterClaims } from "./writerClaims.ts";
import type { createWorkerTickets } from "./workerTickets.ts";
import type { createOrcaTerminal } from "../infrastructure/system/orcaTerminal.ts";
import type { createSlackAdmin } from "../infrastructure/slack/adminClient.ts";
import type { openDatabase } from "../infrastructure/db/client.ts";
import type { UserRepo } from "../infrastructure/db/userRepo.ts";
import type { createRoleRepo } from "../infrastructure/db/roleRepo.ts";
import type { createWatchRepo } from "../infrastructure/db/watchRepo.ts";
import type { createReminderRepo } from "../infrastructure/db/reminderRepo.ts";
import type { createLoopRepo } from "../infrastructure/db/loopRepo.ts";
import type { createThreadSessionRepo } from "../infrastructure/db/threadSessionRepo.ts";
import type { createWorkerUsageRepo } from "../infrastructure/db/workerUsageRepo.ts";
import type { createWriterClaimRepo } from "../infrastructure/db/writerClaimRepo.ts";

export type WatchWiringDeps = {
  config: AppConfig;
  clock: () => number;
  /** List prices now (the model catalog's). */
  prices: () => PriceTable;
  db: ReturnType<typeof openDatabase>;
  slackAdmin: ReturnType<typeof createSlackAdmin>;
  users: UserRepo;
  roles: ReturnType<typeof createRoleRepo>["book"];
  watches: ReturnType<typeof createWatchRepo>;
  reminders: ReturnType<typeof createReminderRepo>;
  loops: ReturnType<typeof createLoopRepo>;
  threadSessions: ReturnType<typeof createThreadSessionRepo>;
  workerUsageRepo: ReturnType<typeof createWorkerUsageRepo>;
  writerClaimRepo: ReturnType<typeof createWriterClaimRepo>;
  writerClaims: ReturnType<typeof createWriterClaims>;
  workerTickets: ReturnType<typeof createWorkerTickets>;
  orcaTerminal: ReturnType<typeof createOrcaTerminal> | undefined;
  /** `[bun, bin/orca-worker-wait.ts]`: the second entry is the script `watch worker` runs. */
  orcaWorkerWait: string[];
  workerHome: string;
  fullCwd: string;
  watchCheck: ReturnType<typeof createShellCheck>;
  /** A script run's Slack env; with a loop's grant (an owner-approved script loop with `--to`), it may post where that grant says. */
  scriptSlackEnv: (grant?: LoopGrant) => CheckEnv;
  ciGate: ReturnType<typeof createCiGate>;
  backgroundWatch: ReturnType<typeof createBackgroundWatch>;
  loopApproval: LoopApprovalDeps;
  /** Built last of the shared state, because it starts the turns: `deps.runTurn` is read from it. */
  deps: RespondDeps;
  /** `Coordinator.dayHome` when the coordinator is on: where a watch left in its day thread fires (bug #105). */
  dayHome?: (channelId: string, threadTs: string) => Promise<string | undefined>;
  onDbError: (e: unknown) => void;
  tickFailed: (name: string) => (e: unknown) => void;
  late: LateBound;
};

/**
 * What waits and fires on the watch timer: the watcher (and its boot-time recovery of background work), the
 * Orca question bridge, the reminder sender and the loop runner. `timers.ts` ticks what this returns.
 */
export const createWatchWiring = ({
  config,
  clock,
  prices,
  db,
  slackAdmin,
  users,
  roles,
  watches,
  reminders,
  loops,
  threadSessions,
  workerUsageRepo,
  writerClaimRepo,
  writerClaims,
  workerTickets,
  orcaTerminal,
  orcaWorkerWait,
  workerHome,
  fullCwd,
  watchCheck,
  scriptSlackEnv,
  ciGate,
  backgroundWatch,
  loopApproval,
  deps,
  dayHome,
  onDbError,
  tickFailed,
  late,
}: WatchWiringDeps) => {
  // The durable job engine (JOB_ENGINE=on, issue #261 step 1): it owns the `watch worker` rows it adopted, and the watcher
  // leaves their checks alone. Off: no engine, no `owns`, and nothing reads or writes the jobs tables.
  const jobs = config.jobEngine ? createJobRepo(db) : undefined;
  // What the watcher does when a worker watch fires: keep its usage, revoke its tickets, release its claims.
  const onWorkerEnd = (w: { readonly check: string }, output: string): void => {
    keepWorkerUsage(workerUsageRepo, orcaWorkerWait[1] ?? "", clock, prices)(w, output);
    // A worker that finished or died keeps no GitHub App ticket.
    const n = revokeOnWorkerEnd(workerTickets, orcaWorkerWait[1] ?? "")(w, output);
    if (n > 0) console.error(`[worker-ticket] revoked ${n} on worker end`);
    // ... and holds no job claim either.
    const freed = releaseClaimsOnWorkerEnd(writerClaims, orcaWorkerWait[1] ?? "")(w, output);
    if (freed > 0) console.error(`[claim] released ${freed} on worker end`);
  };
  // The thing that actually waits. It polls outside every turn and session, so
  // a thread waiting on a build is not a thread that has stopped working - and
  // a turn that said it would carry on afterwards now does.
  const watcher = createWatcher({
    ...(jobs ? { owns: (w: { readonly id: number }) => jobs.owns(w.id) } : {}),
    watches,
    clock,
    prices,
    check: watchCheck,
    runTurn: deps.runTurn!,
    gate: { step: ciGate.step, stop: ciGate.stop },
    // Human messages only: the bot's own English notes, and other apps' (CI, workers), must not outvote the thread's language.
    threadTexts: async (channel, thread) =>
      (await slackAdmin.replies(channel, thread)).filter((m) => !m.own && !m.bot && m.userId !== "").map((m) => m.text),
    say: async (channel, text, thread) => void (await slackAdmin.post(channel, text, thread, SIGNATURES.watch)),
    // The enforced allowlist: a switched-off role's shell watches stop with it.
    mayRun: (id) => id === config.ownerSlackId || !!users.get(id),
    log: (msg) => console.error(`[watch] ${msg}`),
    // A critical watch whose turn failed or left no successor is armed again, and the owner told once (held through quiet hours).
    rearm: (w, extra) => rearmWatch(watches, w, clock(), extra),
    // A `watch pr` that fired on a change short of merged or closed follows the PR on, to the same deadline (bug #109). A critical
    // one stands as its own `--of` successor, so the dead-man check does not re-arm a second copy.
    follow: (w, check) =>
      rearmWatch(watches, w, clock(), {
        check,
        deadlineAt: w.deadlineAt,
        ...(w.critical ? { critical: true, successorOf: w.id, ...(w.alert ? { alerted: true } : {}) } : {}),
      }),
    // A row in the coordinator's day thread (a CI gate, a re-arm, one from before #105) fires in the day's real thread.
    ...(dayHome ? { dayHome } : {}),
    tellOwner: async (text) =>
      !!(await slackAdmin.postDm(config.ownerSlackId, `<@${config.ownerSlackId}> ${text}`, SIGNATURES.watch)),
    quiet: () => inQuietHours(clock(), config.coordinator.tzOffsetMin, config.coordinator.quietStartHour, config.coordinator.quietEndHour),
    // A worker, PR, CI or review hand-back that ended with the thread's journey open and nothing armed gets a 30m stall timer (bug #110).
    stall: createStallGuard({
      watches,
      journeyOpenAt: (channel, thread) =>
        (deps.journeys?.list({ statuses: OPEN_STATUSES }) ?? []).some((j) => j.channelId === channel && j.threadTs === thread),
      clock,
      prefix: config.commandPrefix,
      log: (msg) => console.error(`[watch] ${msg}`),
    }),
    // A `watch worker` that fired printed the worker's usage; keep it.
    onFired: onWorkerEnd,
    onError: onDbError,
  });
  const orcaBin = process.env.ORCA_BIN || "orca";
  const jobEngine = jobs
    ? createJobEngine({
        jobs,
        watches,
        watcher,
        lookDeps: (id) => realWorkerLookDeps(id, orcaBin),
        look: (id, args, lookDeps, shown) => lookAtWorker(id, args, lookDeps, shown),
        onEarlierEnd: onWorkerEnd,
        clock,
        log: (msg) => console.error(`[jobs] ${msg}`),
      })
    : undefined;
  const bootRecover = setTimeout(() => {
    void backgroundWatch
      .recover()
      .then((n) => {
        if (n > 0) console.error(`[background] told ${n} thread(s) their background work died with the last process`);
      })
      .catch(tickFailed("background-recover"));
  }, 20_000);
  bootRecover.unref?.();
  // A worker's `orca orchestration ask` lands in the bot's own Orca terminal,
  // which nobody reads. This puts each one to the thread that started the
  // worker, as a turn that answers it with `orca orchestration reply`.
  const orcaQuestionRepo = createOrcaQuestionRepo(db);
  const orcaBridge = orcaTerminal
    ? createOrcaQuestionBridge({
        repo: orcaQuestionRepo,
        clock,
        orca: createOrcaCli(),
        ready: async () => !!(await orcaTerminal.handle()),
        // the status `turnEnv` would hand a turn started now: a hint as of delivery, the spawn reads it again later
        terminal: async () => {
          const env = orcaTurnEnv(await orcaTerminal.status());
          return { handle: env.ORCA_TERMINAL_HANDLE, note: env.ORCA_TERMINAL_STATUS };
        },
        workerHome,
        claimThread: (dispatchId) => {
          const live = writerClaimRepo.ofDispatch(dispatchId).find((c) => !c.released && c.claim.channelId && c.claim.threadTs);
          return live ? { channelId: live.claim.channelId, threadTs: live.claim.threadTs, slackUserId: live.claim.actor } : undefined;
        },
        runTurn: deps.runTurn!,
        mayRun: (id) => id === config.ownerSlackId || !!users.get(id),
        log: (msg) => console.error(`[orca-questions] ${msg}`),
        onError: onDbError,
      })
    : undefined;
  late.orcaQuestions = orcaBridge;
  // Reminders ride the same timer: they need no model either, only a post.
  const reminderSender = createReminderSender({
    reminders,
    clock,
    post: async (channel, text, thread) => void (await slackAdmin.post(channel, text, thread, SIGNATURES.reminder)),
    log: (msg) => console.error(`[remind] ${msg}`),
    onError: onDbError,
  });
  // Loops hand a thread a real turn on a schedule, through the watcher's own
  // `runTurn`. A missed fire runs once on the first tick after a restart.
  const loopRunner = createLoopRunner({
    loops,
    clock,
    runTurn: deps.runTurn!,
    offsetMinutes: () => hostOffsetMin(clock()),
    openDm: async (userId) => slackAdmin.openDm?.(userId),
    dm: async (userId, text, trigger) => slackAdmin.postDm(userId, text, SIGNATURES.loop, trigger),
    // A silent run's turn lived under a made-up thread; a reply under the posted message resumes its session.
    anchored: (from) => watches.waitingAt(from.channel, from.ts) > 0,
    adopt: (from, to) => {
      if (to) {
        threadSessions.move(from.channel, from.ts, to.channel, to.ts, to.ts);
        watches.rebind(from.channel, from.ts, to.ts);
        reminders.rebind(from.channel, from.ts, to.ts);
      } else {
        // Silent: no message exists; a reminder posts fine at the DM's top level.
        reminders.rebind(from.channel, from.ts, "");
      }
    },
    permalink: (channel, ts) => slackAdmin.permalink?.(channel, ts) ?? Promise.resolve(undefined),
    // Unattended spend needs a role that can still start a loop: a demoted or removed creator's loops stop.
    // A script loop's run gets a read-only Slack ticket, or its loop grant when the owner approved write targets (bug #113).
    check: (cmd, timeoutMs, grant) => createShellCheck(fullCwd, () => scriptSlackEnv(grant))(cmd, timeoutMs),
    ownerSlackId: config.ownerSlackId,
    // Pending script loops nobody answered in 24h are deleted, restart or not.
    sweep: () => expirePendingLoops(loopApproval),
    mayRun: (id, script) => {
      if (id === config.ownerSlackId) return true;
      // A script loop is the owner's alone; a prompt loop needs whatever grants `loop` to its creator.
      const role = users.get(id)?.role;
      return !script && role !== undefined && roleCan(roles, role, commandPerm("loop"));
    },
    log: (msg) => console.error(`[loop] ${msg}`),
    onError: onDbError,
  });
  return { watcher, jobEngine, orcaQuestionRepo, orcaBridge, reminderSender, loopRunner };
};
