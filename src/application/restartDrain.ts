// @feature restart without losing messages | before a restart it lets running turns finish, queues new messages and tells people it will be back | more: docs/agents/self-update-restart.md | off: the one channel notice needs DRAIN_NOTICE_CHANNEL | find: drain, reboot, update, interrupted, waiting, downtime
import type { AppConfig } from "../config/env.ts";
import { RESTART_DELAY_MS, RESTART_MAX_WAIT_MS, restartWhenIdle } from "../domain/selfUpdate.ts";
import { isDbFileSwapped } from "../domain/dbHealth.ts";
import type { ConnectionHealth } from "../domain/connectionHealth.ts";
import { drainSettled, type RunRegistry } from "./runRegistry.ts";
import type { createCommandTickets } from "./commandTickets.ts";
import type { createActivityLog } from "../infrastructure/logger.ts";

/** What the restart and the drain notice need of the Slack app, which is built after them. */
export type SlackIntake = {
  health: () => ConnectionHealth;
  inFlight: () => number;
  unbudgetedInFlight: () => number;
  pauseIntake: () => void;
  budgetIntake: (ms: number) => void;
  markCut: () => number;
};

export type RestartDrainDeps = {
  config: Pick<AppConfig, "restartTurnBudgetMs">;
  activity: Pick<ReturnType<typeof createActivityLog>, "line">;
  runs: RunRegistry;
  commandTickets: Pick<ReturnType<typeof createCommandTickets>, "revokeAll">;
  /** Read through a getter: the Slack app is built after the restart state. */
  slackApp: () => SlackIntake | undefined;
};

/**
 * The restart and drain state of this process: whether a restart was asked for, why, and when it gives up
 * waiting, plus what to do on a database error that only a reopen fixes.
 */
export const createRestartDrain = ({ config, activity, runs, commandTickets, slackApp }: RestartDrainDeps) => {
  // Exit, and let launchd bring us back. Deferred so the reply that asked
  // for it has landed, and held until no turn is running anywhere.
  // Set once a restart is asked for. From then on timers that start turns
  // hold.
  // New messages are still read, each on a short budget, until the turns from
  // before the request have finished; then the inbox is not read either.
  let draining = false;
  let drainStartedAt = 0;
  // Kept for the notice a waiting thread gets: why, and when it gives up waiting.
  let drainReason = "";
  let drainDeadlineMs = 0;
  const requestRestart = (reason: string): void => {
    activity.line(`restart requested: ${reason}`);
    if (draining) return;
    draining = true;
    drainReason = reason;
    drainStartedAt = Date.now();
    drainDeadlineMs = drainStartedAt + RESTART_DELAY_MS + RESTART_MAX_WAIT_MS;
    restartWhenIdle({
      // New messages still run, but each on a budget: past it the thread is
      // told to hold on and the turn is cut, to be picked up after.
      onDrain: () => slackApp()?.budgetIntake(config.restartTurnBudgetMs),
      // Once nothing from before the request runs, take no new work, so the
      // budgeted turns left are the last and the wait ends within a budget.
      settled: () => drainSettled(runs, slackApp()?.unbudgetedInFlight() ?? 0, drainStartedAt),
      onSettled: () => slackApp()?.pauseIntake(),
      // The rows still running are redelivered by the next process, at once
      // and on the same session, instead of being judged too old to pick up.
      onForce: () => {
        const cut = slackApp()?.markCut() ?? 0;
        activity.line(`restart cut ${cut} turn(s) still running; the next process picks them up again`);
      },
      // An envelope still being handled is work too - a slash command or
      // a button press is not a tracked run, and exiting under it loses it.
      // A background worker does NOT hold it open. It is cut and redelivered
      // on the same session by the next process, so waiting on one buys
      // nothing and costs everybody else their replies for up to the cap.
      isIdle: () =>
        runs.all().length === 0 && (slackApp()?.inFlight() ?? 0) === 0,
      exit: () => {
        console.log("Restarting on request ...");
        commandTickets.revokeAll();
        process.exit(0);
      },
      schedule: (fn, ms) => {
        setTimeout(fn, ms).unref?.();
      },
      log: (line) => activity.line(line),
    });
  };
  // The database file was swapped under us (a git operation on the committed
  // DB). Every call on this handle now fails, and only reopening fixes it, so
  // restart once idle instead of crashing the turn that is running.
  let dbRestartAsked = false;
  const onDbError = (e: unknown): void => {
    if (!isDbFileSwapped(e) || dbRestartAsked) return;
    dbRestartAsked = true;
    requestRestart("database file was replaced on disk (SQLITE_IOERR_VNODE)");
  };

  // A rejection on a bare timer is unhandled, and an unhandled rejection kills
  // the process - mid-turn, for whoever is talking to the bot. Never let one out.
  const tickFailed = (name: string) => (e: unknown): void => {
    console.error(`[${name}] tick failed: ${e instanceof Error ? e.message : String(e)}`);
    onDbError(e);
  };
  return {
    draining: (): boolean => draining,
    reason: (): string => drainReason,
    deadlineMs: (): number => drainDeadlineMs,
    requestRestart,
    onDbError,
    tickFailed,
  };
};
