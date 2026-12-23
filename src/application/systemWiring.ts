import { dirname } from "node:path";
import type { AppConfig } from "../config/env.ts";
import { createSystemProbe, createSystemTracker } from "../infrastructure/system/systemProbe.ts";
import type { RunRegistry } from "./runRegistry.ts";
import type { SlackIntake } from "./restartDrain.ts";

export type SystemWiringDeps = {
  config: AppConfig;
  runs: RunRegistry;
  /** Read through a getter: the Slack app is built after the tracker, so the socket is reported from the moment it exists. */
  slackApp: () => Pick<SlackIntake, "health"> | undefined;
};

/** The system tracker: vitals sampled on a timer, with the Slack socket and the run registry as inputs. */
export const createSystemWiring = ({ config, runs, slackApp }: SystemWiringDeps) => {
  // Vitals, sampled on a timer: a snapshot answers "is it bad now", a short
  // history answers "has it been bad for a while", which is the question
  // someone is really asking when they notice something feels slow.
  return createSystemTracker(
    createSystemProbe({
      dataDir: dirname(config.databasePath) || ".",
      socket: () => slackApp()?.health().state,
      runs: () => {
        const tracked = runs.all();
        return {
          active: tracked.filter((r) => r.state === "running").length,
          queued: tracked.filter((r) => r.state === "queued").length,
        };
      },
    }),
  );
};
