import { join } from "node:path";
import type { AppConfig } from "../../config/env.ts";
import { openDatabase } from "../db/client.ts";
import { createUserRepo } from "../db/userRepo.ts";
import { createRoleRepo } from "../db/roleRepo.ts";
import { createMessageRepo } from "../db/messageRepo.ts";
import { createLearningsRepo } from "../db/learningsRepo.ts";
import { createAdapterStore } from "../adapter/adapterStore.ts";
import { createAdapterRevisionRepo } from "../db/adapterRevisionRepo.ts";
import { createUsageRepo } from "../db/usageRepo.ts";
import { createTurnLogRepo } from "../db/turnLogRepo.ts";
import { createWatchRepo } from "../db/watchRepo.ts";
import { catalogPrices } from "../../application/modelCatalog.ts";
import { createModelCatalogRepo } from "../db/modelCatalogRepo.ts";
import { createWorkerUsageRepo } from "../db/workerUsageRepo.ts";
import { createReminderRepo } from "../db/reminderRepo.ts";
import { createJourneyRepo } from "../db/journeyRepo.ts";
import { createBugReportRepo } from "../db/bugReportRepo.ts";
import { createReviewRunRepo } from "../db/reviewRunRepo.ts";
import { createSelfIssueRepo } from "../db/selfIssueRepo.ts";
import { createSkillDraftRepo } from "../db/skillDraftRepo.ts";
import { createLoopRepo } from "../db/loopRepo.ts";
import { createFollowRepo } from "../db/followRepo.ts";
import { createMuteRepo } from "../db/muteRepo.ts";
import { createPlaygroundRepo } from "../db/playgroundRepo.ts";
import { createStatusMessageRepo } from "../db/statusMessageRepo.ts";
import { createKitViewRepo } from "../db/kitViewRepo.ts";
import { createSettingsRepo } from "../db/settingsRepo.ts";

/** The checkout this file runs from (`src/infrastructure/persistence/` is three levels down), where `data/` lives. */
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/**
 * Opens the main database and builds the repositories that need nothing but it, in the order the
 * composition root always built them. What sits between other boot steps (the activity log) is still
 * built by `src/index.ts`, in its place.
 */
export const buildRepos = (config: AppConfig) => {
  const db = openDatabase(config.databasePath);
  // The bot reads its allowlist through the role policies, so a switched-off
  // role grants nothing anywhere; the dashboard alone gets the raw store.
  const userStore = createUserRepo(db);
  // Roles are data: the stored rows are read per check, and a switched-off role grants nothing anywhere.
  const roleRepo = createRoleRepo(db);
  const roles = roleRepo.book;
  const messages = createMessageRepo(db);
  const learnings = createLearningsRepo(db);
  // Memory as a checked, versioned adapter in the database, mirrored to disk.
  // `data/adapter` is where it used to live: imported once, while the table is
  // still empty. With no adapter at all the bot keeps using `learnings`.
  const adapterStore = createAdapterStore(db, config.adapterPath, join(REPO_ROOT, "data", "adapter"));
  const adapterRevisions = createAdapterRevisionRepo(db);
  const usage = createUsageRepo(db);
  const turns = createTurnLogRepo(db);
  const watches = createWatchRepo(db);
  const modelCatalogRepo = createModelCatalogRepo(db);
  const workerUsageRepo = createWorkerUsageRepo(db, () => catalogPrices(config.modelCatalog.enabled, modelCatalogRepo));
  const reminders = createReminderRepo(db);
  const journeys = createJourneyRepo(db);
  const bugReports = createBugReportRepo(db);
  const reviewRuns = createReviewRunRepo(db);
  const selfIssues = createSelfIssueRepo(db);
  const skillDrafts = createSkillDraftRepo(db);
  const loops = createLoopRepo(db);
  const follows = createFollowRepo(db);
  const mutes = createMuteRepo(db);
  const playgroundRepo = createPlaygroundRepo(db);
  const statusMessages = createStatusMessageRepo(db);
  const kitViews = createKitViewRepo(db);
  const settings = createSettingsRepo(db);
  return {
    db,
    userStore,
    roleRepo,
    roles,
    messages,
    learnings,
    adapterStore,
    adapterRevisions,
    usage,
    turns,
    watches,
    modelCatalogRepo,
    workerUsageRepo,
    reminders,
    journeys,
    bugReports,
    reviewRuns,
    selfIssues,
    skillDrafts,
    loops,
    follows,
    mutes,
    playgroundRepo,
    statusMessages,
    kitViews,
    settings,
  };
};
