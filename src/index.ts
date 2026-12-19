/**
 * Composition root.
 *
 * The only place that knows about every layer at once: load config, open the
 * database, build the adapters, wire the use-case dependencies, and start both
 * the Slack listener and the dashboard. Everything below this file is decoupled
 * and independently testable.
 */
// TODO(split): big file, deliberately not refactored in one go. Rule: split the part you
//   touch into its own module; the markers below name where each section should go.
import { writeGuides } from "./infrastructure/system/guideWriter.ts";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, tmpdir, userInfo } from "node:os";
import { loadConfig, modelLabel, WORKER_TICKET_DIR, type AppConfig } from "./config/env.ts";
import { isSilenceNote } from "./domain/silence.ts";
import { openDatabase } from "./infrastructure/db/client.ts";
import { adoptDatabase } from "./infrastructure/db/location.ts";
import { createThreadSessionRepo } from "./infrastructure/db/threadSessionRepo.ts";
import { createThreadBriefRepo } from "./infrastructure/db/threadBriefRepo.ts";
import { createThreadQueue } from "./application/threadQueue.ts";
import { RESTART_DELAY_MS, RESTART_HOLD_NOTICE, RESTART_MAX_WAIT_MS, restartWhenIdle } from "./domain/selfUpdate.ts";
import { isDbFileSwapped } from "./domain/dbHealth.ts";
import { createRestartCutter, createRunRegistry, drainSettled } from "./application/runRegistry.ts";
import { createSystemProbe, createSystemTracker } from "./infrastructure/system/systemProbe.ts";
import { createTotpRepo } from "./infrastructure/db/totpRepo.ts";
import {
  openTokenDatabase,
  tokenDatabaseHasRows,
} from "./infrastructure/db/tokenDatabase.ts";
import { resolveTokenKey, runSecurity } from "./infrastructure/db/tokenKeyStore.ts";
import { createUserRepo } from "./infrastructure/db/userRepo.ts";
import { createMessageRepo } from "./infrastructure/db/messageRepo.ts";
import { createLearningsRepo } from "./infrastructure/db/learningsRepo.ts";
import { createAdapterStore } from "./infrastructure/adapter/adapterStore.ts";
import {
  adapterStatus,
  createAdapterReader,
  editAdapterFile,
  revertAdapter,
} from "./application/adapterMemory.ts";
import { createAdapterRevisionRepo } from "./infrastructure/db/adapterRevisionRepo.ts";
import { createCommandLogRepo } from "./infrastructure/db/commandLogRepo.ts";
import { createUsageRepo } from "./infrastructure/db/usageRepo.ts";
import { createStatsRepo } from "./infrastructure/db/statsRepo.ts";
import { createTurnLogRepo } from "./infrastructure/db/turnLogRepo.ts";
import { createWatchRepo } from "./infrastructure/db/watchRepo.ts";
import { createReminderRepo } from "./infrastructure/db/reminderRepo.ts";
import { createJourneyRepo } from "./infrastructure/db/journeyRepo.ts";
import { createBugReportRepo } from "./infrastructure/db/bugReportRepo.ts";
import { createLoopRepo } from "./infrastructure/db/loopRepo.ts";
import { createFollowRepo } from "./infrastructure/db/followRepo.ts";
import { createMuteRepo } from "./infrastructure/db/muteRepo.ts";
import { createStatusMessageRepo } from "./infrastructure/db/statusMessageRepo.ts";
import { sweepStatusMessages } from "./infrastructure/slack/statusMessage.ts";
import { createKitViewRepo } from "./infrastructure/db/kitViewRepo.ts";
import { CHECK_TIMEOUT_MS, createWatcher } from "./application/watcher.ts";
import { createReplyWatchEvent } from "./application/replyWatch.ts";
import { createBackgroundWatch } from "./application/backgroundWatch.ts";
import { createBackgroundJobRepo } from "./infrastructure/db/backgroundJobRepo.ts";
import { createReviewGuard } from "./application/reviewGuard.ts";
import { createReviewInbox } from "./application/reviewInbox.ts";
import { createOrcaQuestionBridge } from "./application/orcaQuestions.ts";
import { createOrcaQuestionRepo } from "./infrastructure/db/orcaQuestionRepo.ts";
import { createGhReviewRequests } from "./infrastructure/github/reviewRequests.ts";
import { createGithubApp, type GithubApp } from "./application/githubApp.ts";
import { createGithubActions, type GithubActions } from "./application/githubAppActions.ts";
import { createGithubAppClient } from "./infrastructure/github/appClient.ts";
import { loadGithubAppCredentials, webhookSecretOf } from "./infrastructure/github/appCredentials.ts";
import { startWebhookServer } from "./infrastructure/github/webhookServer.ts";
import { createGithubAppRepo } from "./infrastructure/db/githubAppRepo.ts";
import { createInnerChild, innerChildAutofixOn, steerViaRespond } from "./application/innerChild.ts";
import { createLearningHarvest, type SkillDraftApprovalDeps } from "./application/learningHarvest.ts";
import { createSkillDraftRepo } from "./infrastructure/db/skillDraftRepo.ts";
import { decideAccess } from "./domain/access.ts";
import { sessionThreadKey } from "./domain/agentSession.ts";
import { createDriftRepo } from "./infrastructure/db/driftRepo.ts";
import { createSelfIssueRepo } from "./infrastructure/db/selfIssueRepo.ts";
import { noTools } from "./domain/toolPolicy.ts";
import { GATE_TIMEOUT_MS } from "./application/followGate.ts";
import { createClaudeJsonReader, unknownMcpServers, unlistedLocalMcpServers } from "./infrastructure/llm/mcpConfig.ts";
import { createReminderSender } from "./application/reminders.ts";
import { createLoopRunner } from "./application/loops.ts";
import { createTurnRunner } from "./application/turnRunner.ts";
import { expirePendingLoops, type LoopApprovalDeps } from "./application/loopApproval.ts";
import { injectedLearnings, type LearningApprovalDeps } from "./application/learningApproval.ts";
import { createCheckValidator, createShellCheck } from "./infrastructure/system/shellCheck.ts";
import { createOrcaCli, createOrcaTerminal, orcaTurnEnv } from "./infrastructure/system/orcaTerminal.ts";
import { createOrcaProbe } from "./infrastructure/system/orcaProbe.ts";
import { measureWorker, runDispatches } from "./infrastructure/system/workerTranscript.ts";
import { createWorkerUsageRepo } from "./infrastructure/db/workerUsageRepo.ts";
import { keepWorkerUsage } from "./application/workerCost.ts";

/** `worker-read` / `worker-show` can be slow on a big transcript; the 5s default is too tight. */
const WORKER_USAGE_ORCA_TIMEOUT_MS = 15_000;

import { SIGNATURES, hostOffsetMin } from "./domain/messageFooter.ts";
import { createAccessRequestRepo } from "./infrastructure/db/accessRequestRepo.ts";
import { createCommandApprovalRepo } from "./infrastructure/db/commandApprovalRepo.ts";
import { createCloudwatchRepo } from "./infrastructure/db/cloudwatchRepo.ts";
import { createCloudwatchCli } from "./infrastructure/aws/cloudwatchCli.ts";
import { createMcpToolsPort } from "./infrastructure/mcp/approvals.ts";
import { DEFAULT_MCP_SCHEMA_CACHE_DIR } from "./infrastructure/llm/mcpConfig.ts";
import { createSettingsRepo, modelKey, SETTING_KEYS } from "./infrastructure/db/settingsRepo.ts";
import { agentModelEnv, agentModelsOf, builtinAgentOverrides } from "./domain/agentModels.ts";
import { workerMcpEnv } from "./domain/workerMcp.ts";
import { parseRoleMcpDeny } from "./domain/workerRoles.ts";
import { loadBotProfile } from "./application/botProfile.ts";
import { seedOwner } from "./infrastructure/db/seed.ts";
import { createAnthropicLlm } from "./infrastructure/llm/anthropic.ts";
import { createClaudeCliLlm, type ClaudeCliConfig } from "./infrastructure/llm/claudeCli.ts";
import { sweepStrayGroups } from "./infrastructure/llm/killTree.ts";
import { WebClient } from "@slack/web-api";
import { createSlackApp } from "./infrastructure/slack/app.ts";
import { createWhisperTranscriber } from "./infrastructure/system/whisper.ts";
import { createInboxReceiver, tidyInterrupted } from "./infrastructure/slack/inboxReceiver.ts";
import { drainNotice, waitsForRestart } from "./domain/drainNotice.ts";
import { interruptedNotice } from "./domain/inbox.ts";
import { openInbox } from "./infrastructure/inbox/inboxRepo.ts";
import { respond } from "./application/respond.ts";
import type { ConnectionHealth } from "./domain/connectionHealth.ts";
import { createUiAccessProbe } from "./infrastructure/system/uiAccessProbe.ts";
import { describeUiAccess, needsAttention } from "./domain/uiAccess.ts";
import { createSlackAdmin } from "./infrastructure/slack/adminClient.ts";
import { createOfflineAlarmSlack } from "./infrastructure/slack/offlineAlarmClient.ts";
import { createOfflineAlarm } from "./application/offlineAlarm.ts";
import { OFFLINE_ALARM_REQUEST_TIMEOUT_MS, OFFLINE_ALARM_TICK_MS } from "./domain/offlineAlarm.ts";
import { createGhCli } from "./infrastructure/github/ghCli.ts";
import { createCiGate } from "./application/ciGate.ts";
import { createDraftReply } from "./application/draftReply.ts";
import { syntheticTs } from "./domain/slackLinks.ts";
import { toolPolicyFor } from "./domain/toolPolicy.ts";
import { currentCommandName } from "./domain/rolePolicy.ts";
import { disabledRoleOf, enforceRolePolicies } from "./application/rolePolicies.ts";
import { catalogueFor, seedRoles } from "./application/roles.ts";
import { createRoleRepo } from "./infrastructure/db/roleRepo.ts";
import { readLegacyPolicies } from "./infrastructure/db/rolePolicyRepo.ts";
import { commandPerm } from "./domain/permissions.ts";
import { can as roleCan } from "./domain/roles.ts";
import { logSourceOrder } from "./domain/investigation.ts";
import { describeDashboardSecret, loadDashboardSecret } from "./infrastructure/dashboard/secret.ts";
import { createDashboard } from "./infrastructure/dashboard/server.ts";
import { createExecProxy } from "./application/execProxy.ts";
import { createExecRunner } from "./infrastructure/system/execProxyRunner.ts";
import { createContainerRuntime, type ContainerRuntime } from "./infrastructure/system/containerRuntime.ts";
import { runForBrain } from "./application/brainRun.ts";
import { dispatchCommand, isQuietCommand, listCommandInfo, startReview } from "./application/commands.ts";
import type { ReviewApp } from "./application/commands/shared.ts";
import { createAutoReview, type AutoReview } from "./application/autoReview.ts";
import { createReviewRunRepo } from "./infrastructure/db/reviewRunRepo.ts";
import { createReviewRoundRepo } from "./infrastructure/db/reviewRoundRepo.ts";
import { createReviewRounds, type ReviewRounds } from "./application/reviewRounds.ts";
import { DEFAULT_ROUND_LIMITS } from "./domain/reviewRounds.ts";
import { bridgeUser, createCommandTickets, peekStanding, redeemStanding, refusalMessage } from "./application/commandTickets.ts";
import { createPlaygroundRepo } from "./infrastructure/db/playgroundRepo.ts";
import { createSlackTickets, slackTicketContext } from "./application/slackTickets.ts";
import { createOwnerTickets, ownerTicketWanted } from "./application/ownerTickets.ts";
import { createNoticeLookup } from "./infrastructure/db/noticeLookup.ts";
import { createSlackProxy } from "./application/slackProxy.ts";
import { parseExtraMethods } from "./domain/slackProxy.ts";
import { createSelfPosts } from "./application/selfPosts.ts";
import { scrubSecretEnv } from "./domain/turnEnv.ts";
import { createWorkerTickets, revokeOnWorkerEnd } from "./application/workerTickets.ts";
import { createJobFacts } from "./application/jobFacts.ts";
import { createWriterClaims, releaseClaimsOnWorkerEnd } from "./application/writerClaims.ts";
import { createWriterClaimRepo } from "./infrastructure/db/writerClaimRepo.ts";
import { createWorkerTicketRepo } from "./infrastructure/db/workerTicketRepo.ts";
import { createVerdictStampRepo } from "./infrastructure/db/verdictStampRepo.ts";
import { createWorkerTicketFiles } from "./infrastructure/system/workerTicketFiles.ts";
import { createActivityLog } from "./infrastructure/logger.ts";
import type { CommandLogRepo } from "./infrastructure/db/commandLogRepo.ts";
import type { LlmPort, ToolTraceSink, UsageSink } from "./application/ports.ts";
import { createToolTraceLog } from "./infrastructure/llm/toolTraceLog.ts";
import { createBackgroundAgents, defaultRunner } from "./infrastructure/llm/backgroundAgents.ts";
import { recordedOwners, recordPrThread } from "./domain/stuckWork.ts";
import { createStuckWorkProbe } from "./infrastructure/system/stuckWorkProbe.ts";
import { createStuckSweeper } from "./application/stuckSweeper.ts";
import { createCoordinator, rearmWatch } from "./application/coordinator.ts";
import { inQuietHours } from "./domain/coordinator.ts";
import { createCoordinatorRepo } from "./infrastructure/db/coordinatorRepo.ts";
import { createCoordinatorPrProbe } from "./infrastructure/system/coordinatorPrProbe.ts";
import { createIdleReaper } from "./application/idleReaper.ts";
import { createStalePromiseSweep } from "./application/stalePromiseSweep.ts";
import { classifyMessage, classifySystem, parsePromiseVerdict } from "./domain/stalePromise.ts";
import { SWEEP_TICK_MS } from "./domain/stuckWork.ts";
import { teamFromPermalink } from "./domain/mindful.ts";
import type { RespondDeps } from "./application/respond.ts";
import { logAndIgnore } from "./application/ignoredError.ts";

/**
 * Where the CLI runs. Default to a neutral dir outside the bot's own source so she
 * never picks up this repo's git status / CLAUDE.md as "her job" and cannot edit
 * her own code by accident. Override with CLAUDE_CWD to point her at a project.
 */
const ensureDir = (path: string): string => {
  mkdirSync(path, { recursive: true });
  return path;
};

/** The one container runtime of this process (`TURN_SANDBOX=container`), made on first use. */
let sharedContainerRuntime: ContainerRuntime | undefined;
const containerRuntimeFor = (config: AppConfig): ContainerRuntime => {
  sharedContainerRuntime ??= createContainerRuntime({
    bin: config.turnSandbox.bin,
    image: config.turnSandbox.image,
    network: config.turnSandbox.network,
    brokerPort: config.turnSandbox.brokerPort,
    dashboardPort: config.dashboardPort,
    stateRoot: config.turnSandbox.stateDir,
  });
  return sharedContainerRuntime;
};

// TODO(split): move buildLlm to src/infrastructure/llm/buildLlm.ts
/** Pick the brain based on config: the local Claude Code CLI or the API. */
const buildLlm = (
  config: AppConfig,
  cwd: string,
  onUsage?: UsageSink,
  onToolTrace?: ToolTraceSink,
  turnEnv?: () => Promise<Record<string, string | undefined>>,
  agents?: () => Record<string, Record<string, unknown>>,
  slackTicket?: ClaudeCliConfig["slackTicket"],
  owner?: Pick<ClaudeCliConfig, "ownerTicket" | "ownerApiUrl" | "ownerFallbackLog">,
): LlmPort =>
  config.llmProvider === "claude-cli"
    ? createClaudeCliLlm({
        binPath: config.claudeBin,
        // SEATBELT=on: every turn, whatever its role, starts through the wrapper (docs: README "Seatbelt").
        ...(config.seatbelt.enabled ? { seatbelt: { wrapper: join(import.meta.dir, "..", "bin", "sandboxed-claude.sh") } } : {}),
        // TURN_SANDBOX=container: non-owner turns run in their own Apple `container` VM (docs: SECURITY.md "Container sandbox").
        ...(config.turnSandbox.mode === "container"
          ? {
              container: {
                runtime: containerRuntimeFor(config),
                bin: config.turnSandbox.bin,
                image: config.turnSandbox.image,
                network: config.turnSandbox.network,
                cpus: config.turnSandbox.cpus,
                memory: config.turnSandbox.memory,
                checkout: join(import.meta.dir, ".."),
                home: homedir(),
                stateRoot: config.turnSandbox.stateDir,
              },
            }
          : {}),
        model: config.claudeModel,
        autocompactTokens: config.claudeAutocompactTokens,
        skipPermissions: config.claudeSkipPermissions,
        cwd,
        timeoutMs: config.claudeTimeoutMs,
        resultGraceMs: config.claudeResultGraceMs,
        onUsage,
        onToolTrace,
        turnEnv,
        agents,
        slackTicket,
        ...owner,
        envPassthrough: config.turnEnvPassthrough,
      })
    : createAnthropicLlm({
        // guaranteed present for this provider by config validation
        apiKey: config.anthropicApiKey as string,
        model: config.anthropicModel,
      });

/**
 * How long a triggered command may run before the caller is released. Long
 * enough that a quick command still answers inline, short enough that a slow
 * one never outlives the chat turn waiting on it.
 */
const RUN_HANDOFF_MS = 20_000;
/** How often expired worker tickets are ended (files deleted, GitHub tokens revoked). */
const WORKER_TICKET_SWEEP_MS = 5 * 60_000;

/**
 * How often the watcher looks for a due check. Slightly under the fastest
 * interval a watch may ask for, so `--every 15s` is roughly honoured rather
 * than quietly becoming 30.
 */
const WATCH_TICK_MS = 10_000;

const main = async () => {
  const config = loadConfig();
  // Turn clients lead their own process groups, so a bot that died hard (SIGKILL, crash) leaves them running: reap them
  // before anything redelivers their turns, or the same request runs twice.
  const strays = sweepStrayGroups();
  if (strays.length > 0) console.log(`killed ${strays.length} turn process group(s) left by a previous process`);

  // A moved database is filled from its old place once, before anything opens it.
  // With a source configured, a missing one throws rather than start empty.
  adoptDatabase(config.databasePath, config.databaseMigrateFrom, { log: console.log });
  // TODO(split): move db + repository construction to src/infrastructure/persistence/buildRepos.ts (returns the repo bag)
  const db = openDatabase(config.databasePath);
  // The bot reads its allowlist through the role policies, so a switched-off
  // role grants nothing anywhere; the dashboard alone gets the raw store.
  const userStore = createUserRepo(db);
  // Roles are data: the stored rows are read per check, and a switched-off role grants nothing anywhere.
  const roleRepo = createRoleRepo(db);
  const roles = roleRepo.book;
  const users = enforceRolePolicies(userStore, roles);
  const messages = createMessageRepo(db);
  const learnings = createLearningsRepo(db);
  // Memory as a checked, versioned adapter in the database, mirrored to disk.
  // `data/adapter` is where it used to live: imported once, while the table is
  // still empty. With no adapter at all the bot keeps using `learnings`.
  const adapterStore = createAdapterStore(db, config.adapterPath, join(import.meta.dir, "..", "data", "adapter"));
  const adapterRevisions = createAdapterRevisionRepo(db);
  const usage = createUsageRepo(db);
  const turns = createTurnLogRepo(db);
  const watches = createWatchRepo(db);
  const workerUsageRepo = createWorkerUsageRepo(db);
  const reminders = createReminderRepo(db);
  const journeys = createJourneyRepo(db);
  const bugReports = createBugReportRepo(db);
  const reviewRuns = createReviewRunRepo(db);
  // Filled in below, once `deps` exists: the owner's press on a review whose asker is not a known, linked user resolves through it.
  let autoReview: AutoReview | undefined;
  // Same for the rounds: a review that finishes reports to it, and it starts reviews through `deps`.
  let reviewRounds: ReviewRounds | undefined;
  const selfIssues = createSelfIssueRepo(db);
  const skillDrafts = createSkillDraftRepo(db);
  const loops = createLoopRepo(db);
  const follows = createFollowRepo(db);
  const mutes = createMuteRepo(db);
  const playgroundRepo = createPlaygroundRepo(db);
  const statusMessages = createStatusMessageRepo(db);
  const kitViews = createKitViewRepo(db);
  const adapterDeps = () => ({
    store: adapterStore,
    revisions: adapterRevisions,
    clock,
    budget: config.adapterBudget,
  });
  const adapterReader = createAdapterReader(adapterStore, (err) =>
    console.error("[adapter] could not load, serving the last good read:", err),
  );
  const settings = createSettingsRepo(db);
  // The built-in roles and what each grants: written on the first boot after roles became data (folding in the
  // old deny lists and the note/read floors), and only new permissions after that.
  const roleSeedInput = () => ({
    commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })),
    dbServers: config.dbMcpServers,
    executerDbServers: config.executerDbMcpServers,
    extraMcpServers: (settings.get(SETTING_KEYS.roleMcpServers) ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  });
  seedRoles({ repo: roleRepo, settings, clock: () => Date.now(), legacyPolicies: () => readLegacyPolicies(db), input: roleSeedInput });
  // Separate database on purpose: the main one is committed, and the 2FA seeds
  // must never be able to reach git. Encrypted under a key kept beside it.
  adoptDatabase(config.tokenDatabasePath, config.tokenDatabaseMigrateFrom, { mode: 0o600, log: console.log });
  const tokenDb = openTokenDatabase(config.tokenDatabasePath);
  const tokenKeyOutcome = resolveTokenKey({
    source: config.tokenKeySource,
    keyPath: config.tokenKeyPath,
    security: runSecurity,
    service: config.tokenKeyKeychainService,
    account: userInfo().username,
    hasSealedRows: () => tokenDatabaseHasRows(tokenDb),
  });
  if (tokenKeyOutcome.kind === "key" && tokenKeyOutcome.note) console.log(`[token-key] ${tokenKeyOutcome.note}`);
  // A locked Keychain must not take the bot down: without the key, the stores
  // stay unwired and the commands already answer "no store" for them.
  if (tokenKeyOutcome.kind === "unavailable") {
    console.error(
      `[token-key] WARNING: 2FA seeds are DISABLED until restart - ${tokenKeyOutcome.cause}`,
    );
  }
  const tokenKey = tokenKeyOutcome.kind === "key" ? tokenKeyOutcome.key : undefined;
  // Shared 2FA seeds: a seed is a credential, so it gets the credential database
  // rather than the committed one.
  const totp = tokenKey ? createTotpRepo(tokenDb, tokenKey) : undefined;
  // Activity log to the logs/ folder: every command (and message) is recorded,
  // failed commands additionally land in errors.log.
  const activity = createActivityLog(config.logDir);
  // A database MCP server missing from DB_MCP_SERVERS is reachable by every
  // role, and nothing else notices - so say so, loudly, at boot.
  {
    const unlisted = unlistedLocalMcpServers(createClaudeJsonReader()(), config.dbMcpServers);
    if (unlisted.length > 0) {
      activity.line(
        `WARNING: local MCP servers not in DB_MCP_SERVERS (reachable by every role if they reach a database): ${unlisted.join(", ")}`,
      );
    }
    // A name that matches no server excludes nothing from the workers, and a typo is silent.
    const unknown = unknownMcpServers(createClaudeJsonReader()(), config.workerMcpDeny);
    const roleDeny = parseRoleMcpDeny(config.workerRoleMcpDeny);
    const roleUnknown = Object.values(roleDeny.deny).flatMap((names) => unknownMcpServers(createClaudeJsonReader()(), names));
    if (roleUnknown.length > 0) {
      activity.line(`WARNING: WORKER_ROLE_MCP_DENY names no user-scope MCP server in ~/.claude.json (it excludes nothing): ${[...new Set(roleUnknown)].join(", ")}`);
    }
    if (roleDeny.unknown.length > 0) {
      activity.line(`WARNING: WORKER_ROLE_MCP_DENY names no worker role (it excludes nothing): ${roleDeny.unknown.join(", ")}`);
    }
    if (unknown.length > 0) {
      activity.line(`WARNING: WORKER_MCP_DENY names no user-scope MCP server in ~/.claude.json (it excludes nothing): ${unknown.join(", ")}`);
    }
  }
  // One CLI session per Slack thread, so a follow-up keeps the context the last
  // turn built instead of starting the conversation over.
  const threadSessions = createThreadSessionRepo(db);
  const briefs = createThreadBriefRepo(db);
  const accessRequests = createAccessRequestRepo(db);
  const commandApprovals = createCommandApprovalRepo(db);
  const cloudwatchRepo = createCloudwatchRepo(db);
  // A query still `running` lost its process in the last restart.
  cloudwatchRepo.failRunning(Date.now());
  const commandTickets = createCommandTickets(() => Date.now(), undefined, config.commandTicketUses);
  // A turn's Slack access: the bot's token stays here, a turn only ever holds a ticket for it.
  const slackTickets = createSlackTickets(() => Date.now());
  // Host connector access: a turn the owner's own message started holds one, and nobody else's does.
  const ownerTickets = createOwnerTickets(() => Date.now());
  const selfPosts = createSelfPosts();
  const isNotice = createNoticeLookup(db);
  const slackProxy = createSlackProxy({
    tickets: slackTickets,
    selfPosts,
    briefs,
    ownerSlackId: config.ownerSlackId,
    botToken: config.slackBotToken,
    // A turn may not rewrite an approval notice: its buttons decide things.
    isNotice,
    // The owner's extra methods (`slack-methods`), read per call; the built-in lists stay the floor.
    extraMethods: () => parseExtraMethods(settings.get(SETTING_KEYS.slackExtraMethods)),
    // An owner's chat.update outside the turn's channel is allowed only on a message this id wrote.
    botUserId: () => slackAdmin.botUserId(),
    log: (line) => activity.line(`slack-proxy: ${line}`),
  });
  // Scoped GitHub App tickets for Orca workers; revoked when `watch worker` sees the worker end.
  // Persisted by hash; the token itself is only ever in a 0600 file the brief names by path.
  const workerTicketRepo = createWorkerTicketRepo(db);
  const verdictStamps = createVerdictStampRepo(db);
  const workerTickets = createWorkerTickets(() => Date.now(), {
    repo: workerTicketRepo,
    files: createWorkerTicketFiles(WORKER_TICKET_DIR, `http://127.0.0.1:${config.dashboardPort}`),
  });
  // Tickets that expired while the bot was down: delete their files and rows now, and on a timer.
  workerTickets.sweep();
  setInterval(() => workerTickets.sweep(), WORKER_TICKET_SWEEP_MS).unref();
  const baseCommandLog = createCommandLogRepo(db);
  const commandLog: CommandLogRepo = {
    ...baseCommandLog,
    add: (entry, createdAt) => {
      baseCommandLog.add(entry, createdAt);
      const rec = {
        user: entry.slackUserId,
        command: entry.command,
        args: entry.args,
        channel: entry.channelId,
        result: entry.result.slice(0, 300),
      };
      if (entry.ok) activity.event("command", rec);
      else activity.error("command_failed", rec);
    },
  };
  const clock = () => Date.now();

  const disabledCommands = (): ReadonlySet<string> =>
    new Set(
      (settings.get(SETTING_KEYS.disabledCommands) ?? "")
        .split(",")
        .map(currentCommandName)
        .filter((c): c is string => !!c),
    );

  seedOwner(userStore, config.ownerSlackId, clock);

  // The bot's identity lives in the DB; env values only bootstrap a fresh clone.
  const profile = () =>
    loadBotProfile(settings, {
      name: config.botName,
      thinkingLabels: config.botThinkingLabels,
    });

  // Full-access cwd (owner/admin) is neutral (outside Jarvis's source); sandboxed
  // roles (pal/executer) run in a separate fixed scratch dir.
  const fullCwd = ensureDir(config.claudeCwd ?? join(tmpdir(), "bot-agent-workspace"));
  const sandboxCwd = ensureDir(join(tmpdir(), "bot-sandbox-workspace"));
  // Every role may react, through a helper that can only reach reactions.add -
  // a general `curl` in a sandbox would be an outbound channel for the token.
  const reactScript = join(import.meta.dir, "..", "bin", "slack-react.sh");
  const runScript = join(import.meta.dir, "..", "bin", "jarvis-run.sh");
  const fileScript = join(import.meta.dir, "..", "bin", "slack-file.sh");
  const grafanaGetScript = join(import.meta.dir, "..", "bin", "grafana-get.sh");
  const slackReadScript = join(import.meta.dir, "..", "bin", "slack-read.sh");
  // The generic door for every other Slack call; reads and writes through the bot's allowlist.
  const slackCallScript = join(import.meta.dir, "..", "bin", "slack-api.sh");
  // Writes WORKER_MCP_DENY into a folder's project settings before an Orca worker starts in it.
  const workerMcpTrimScript = join(import.meta.dir, "..", "bin", "worker-mcp-trim.ts");
  // The one folder Orca workers start in; the helper registers it with Orca and trims it when a worker is about to start.
  const workerHome = ensureDir(config.workerHomeDir);
  // How `watch reply` asks whether anybody has answered yet.
  const slackWaitScript = join(import.meta.dir, "..", "bin", "slack-wait.sh");
  // How `watch worker` asks whether an Orca worker finished, died or waits for
  // input. Run with this process's own bun: launchd's PATH may not have one.
  const orcaWorkerWait = [process.execPath, join(import.meta.dir, "..", "bin", "orca-worker-wait.ts")];
  // A watch predicate or loop script runs as the bot (its own environment, authored by an admin),
  // and `watch reply` reads Slack through the same helper a turn uses, so each run gets a read-only
  // Slack ticket for the length of the check.
  const readOnlySlackEnv = () => {
    const token = slackTickets.issue({});
    return {
      env: {
        JARVIS_SLACK_TICKET: token,
        JARVIS_SLACK_API_URL: `http://127.0.0.1:${config.dashboardPort}/api/slack`,
      },
      done: () => slackTickets.revoke(token),
    };
  };
  const watchCheck = createShellCheck(fullCwd, readOnlySlackEnv);
  const validateWatchCheck = createCheckValidator(watchCheck, CHECK_TIMEOUT_MS, fullCwd);
  // Drives any Mac app through the Accessibility API - no Automation needed.
  const macUiScript = join(import.meta.dir, "..", "bin", "mac-ui.js");
  // The second driver, for every app but Arc. launchd's PATH has no Homebrew,
  // so look there too; absent means it is simply not offered.
  const agentDesktop =
    Bun.which("agent-desktop", { PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin` }) ?? undefined;
  // Runs either driver under a desktop-wide lock, so two sessions never click
  // into each other's windows.
  const desktopScript = join(import.meta.dir, "..", "bin", "desktop.ts");
  // Real clicks and keystrokes for web content that ignores AXPress.
  const browserScriptsDir = join(adapterStore.root, "skills", "browser-ui-test", "scripts");
  const browserScripts = ["click.js", "keys.js", "press-exact.js"].map((f) => join(browserScriptsDir, f));
  // Posts a file into a thread, so a sandboxed role can share a screenshot.
  const uploadScript = join(import.meta.dir, "..", "bin", "slack-upload.sh");
  // Reads a claude.ai artifact by opening a full session, which has the tool a
  // `-p` spawn does not.
  const artifactScript = join(import.meta.dir, "..", "bin", "artifact-read.sh");
  // Posts a turn's answer to the GitHub issue its thread was opened for, as the app.
  const githubCommentScript = join(import.meta.dir, "..", "bin", "github-app-comment.sh");
  const githubAppScript = join(import.meta.dir, "..", "bin", "github-app.sh");
  // Under the release supervisor this process runs from an immutable per-commit
  // folder with no .git; the checkout the self-fix flow pulls into and restarts
  // from is the source repo, and so is the restart helper.
  const repoPath = config.sourceRepo ?? join(import.meta.dir, "..");
  const restartScript = join(repoPath, "bin", "jarvis-restart.sh");
  const stuckWorkProbe = createStuckWorkProbe({
    orca: createOrcaCli(),
    gh: defaultRunner(repoPath),
    traceDir: join(config.logDir, "threads"),
    now: clock,
    recordedOwners: () => recordedOwners(settings.get(SETTING_KEYS.stuckPrThreads)),
    // Read-only: a finished task is auto-closed only when the bot itself posted in its thread after the worker ended.
    // `own` is `userId === botId`: with an empty bot id every user-less (webhook) post would count, so it needs a non-empty id.
    readThread: async (owner) =>
      (await slackAdmin.replies(owner.channelId, owner.threadTs)).map((m) => ({ ts: m.ts, own: m.own && m.userId !== "" })),
  });
  // Model per role: a dashboard/command override wins, otherwise the env value,
  // otherwise the adapter default. Read per call so a change needs no restart.
  const modelsForRoles = () => {
    const pick = (role: string, fallback?: string) => settings.get(modelKey(role))?.trim() || fallback;
    // One entry per stored role. The cheap model env value is where the lowest built-in (`pal`) started.
    return Object.fromEntries(
      roles.list().map((r) => [r.name, pick(r.name, r.seed === "pal" ? config.claudeModelPal : undefined)] as const),
    );
  };
  const toolPolicy = (role: Parameters<typeof toolPolicyFor>[0], channelId?: string) =>
    toolPolicyFor(role, {
      channelModel: channelId ? settings.get(modelKey(`channel:${channelId}`)) : undefined,
      fullCwd,
      sandboxCwd,
      reactScript,
      runScript,
      fileScript,
      grafanaGetScript,
      slackReadScript,
      slackCallScript,
      macUiScript,
      agentDesktop,
      desktopScript,
      browserScripts,
      uploadScript,
      githubCommentScript,
      githubAppScript,
      models: modelsForRoles(),
      protectedPaths: config.releasesDir ? [repoPath, config.releasesDir] : [repoPath],
      dbServers: config.dbMcpServers,
      executerDbServers: config.executerDbMcpServers,
      sandboxTools: config.sandboxTools,
      executerTools: (settings.get(SETTING_KEYS.executerTools) ?? "")
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
      // What the role is granted - tool tiers, MCP servers, Orca - read per turn from the stored roles.
      roles,
      extraMcpServers: roleSeedInput().extraMcpServers,
    });

  // Every finished run is recorded: who asked, what for, what it consumed.
  // Accounting is wired HERE rather than inside the adapter so the adapter
  // stays a pure port - it reports, it does not own a database.
  const recordUsage: UsageSink = (u, payer, bill) =>
    usage.add(
      {
        slackUserId: bill?.actor ?? "",
        kind: bill?.kind ?? "chat",
        channelId: bill?.channel ?? "",
        model: u.model,
        payer,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cacheRead: u.cacheReadTokens,
        cacheWrite: u.cacheWriteTokens,
        costUsd: u.costUsd,
        durationMs: u.durationMs,
      },
      clock(),
    );

  // One file per thread, beside the bot's own logs - what every turn ran, in full.
  const traceLog = createToolTraceLog(join(config.logDir, "threads"), () => new Date(), join(import.meta.dir, ".."));
  // Orca workers a thread starts are linked to it as their launch goes by, so
  // a worker's question can find its way back (the bridge is built below,
  // once there is a turn path to hand questions to).
  let orcaQuestions: { observe: ToolTraceSink } | undefined;
  const toolTrace: ToolTraceSink = (trace, bill) => {
    const spot = traceLog(trace, bill);
    orcaQuestions?.observe(trace, bill);
    return spot;
  };
  // The bot's own Orca terminal, so a turn can open Runs and start workers.
  // Every turn gets its handle - or, with Orca down, no handle at all, never
  // one inherited from whatever pane started the bot.
  const orcaTerminal = config.orcaTerminalWorktree
    ? createOrcaTerminal({
        run: createOrcaCli(),
        load: () => settings.get(SETTING_KEYS.orcaTerminalHandle),
        save: (handle) => settings.set(SETTING_KEYS.orcaTerminalHandle, handle),
        worktree: config.orcaTerminalWorktree,
        now: clock,
        log: (line) => console.log(line),
      })
    : undefined;
  // Subagent, Orca worker and Plan models, read per turn like the role models.
  const agentModels = () => agentModelsOf((kind) => settings.get(modelKey(kind)));
  const turnEnv = async () => {
    const orca = await orcaTerminal?.status();
    return {
      ...orcaTurnEnv(orca),
      ...agentModelEnv(agentModels()),
      // Where a turn finds the Slack helper and the bot's local endpoint for it. Paths and a
      // loopback URL, no secret: the credential is the per-turn ticket.
      BOT_SLACK_CALL: slackCallScript,
      // The code-mode MCP CLI (`bun "$BOT_MCP_CLI" call ...`): a big result goes to a file, not the context.
      BOT_MCP_CLI: join(import.meta.dir, "..", "bin", "mcp.ts"),
      JARVIS_SLACK_API_URL: `http://127.0.0.1:${config.dashboardPort}/api/slack`,
      // The servers kept out of Orca workers and the helper the worker-start prompts run first.
      ...workerMcpEnv(config.workerMcpDeny, workerMcpTrimScript, workerHome, config.workerRoleMcpDeny),
    };
  };
  // A turn's environment is the bot's without its secrets. Names only, never values.
  const withheld = scrubSecretEnv(process.env, new Set(config.turnEnvPassthrough)).removed;
  console.log(
    `[llm] turns run without ${withheld.length} secret variable${withheld.length === 1 ? "" : "s"}${withheld.length ? ` (${withheld.join(", ")})` : ""}; Slack goes through a per-turn ticket`,
  );
  // Checked once at boot, so the first turn does not pay for it.
  void orcaTerminal?.handle();
  const llm = buildLlm(
    config,
    fullCwd,
    recordUsage,
    toolTrace,
    turnEnv,
    () => builtinAgentOverrides(agentModels()),
    // One ticket per spawned turn, only when the run belongs to a channel; it ends with the process.
    // The turn's run ticket rides along, so what the turn posts itself is told apart from any other turn's in the thread.
    (bill, turn) => {
      const ctx = slackTicketContext(bill, turn, config.ownerSlackId);
      if (!ctx) return undefined;
      const token = slackTickets.issue(ctx);
      return { token, end: () => slackTickets.revoke(token) };
    },
    {
      // Only when the bot's own record says the owner sent the message that started the turn.
      ownerTicket: (bill) => {
        if (!ownerTicketWanted(bill, config.ownerSlackId)) return undefined;
        const token = ownerTickets.issue();
        return { token, end: () => ownerTickets.revoke(token) };
      },
      ownerApiUrl: `http://127.0.0.1:${config.dashboardPort}/api/owner-ticket`,
      ownerFallbackLog: (line) => activity.line(line),
    },
  );
  console.log(`[llm] ${profile().name}'s brain: ${modelLabel(config)}`);

  // Slack Web API + AI drafting, shared by the console and the power-tool commands.
  // retries: 0 so a rate-limited call fails fast instead of hanging.
  const slackWeb = new WebClient(config.slackBotToken, { retryConfig: { retries: 0 } });
  const slackAdmin = createSlackAdmin(slackWeb);
  // `quick-review` approves, requests changes and reads CI through this one gh port; the
  // gate puts a running CI on the watcher's timer (see the watcher below).
  const github = createGhCli();
  // The GitHub App as a second voice for a review: its comments and change
  // requests go out as the app, its approvals never do (those are `github`'s).
  // The app's own gh adapter never falls back to the host's account - if no
  // token can be had the call fails - and the model's `gh` gets a token minted
  // for one repository and revoked when the review ends.
  const appCreds = loadGithubAppCredentials(config.githubApp);
  const appClient =
    appCreds.ok
      ? createGithubAppClient({
          appId: appCreds.creds.appId,
          privateKey: appCreds.creds.privateKey,
          userAgent: config.githubApp.slug || "github-app",
        })
      : undefined;
  const reviewApp: ReviewApp | undefined =
    appClient && config.githubApp.slug
      ? {
          login: `${config.githubApp.slug}[bot]`,
          github: createGhCli({
            account: { login: `${config.githubApp.slug}[bot]` },
            tokenFor: async (repo) => appClient.installationToken(await appClient.installationOfRepo(repo)),
          }),
          mintToken: async (repo) => {
            const { token } = await appClient.mintRepoToken(await appClient.installationOfRepo(repo), repo);
            return { token, revoke: () => appClient.revokeInstallationToken(token) };
          },
        }
      : undefined;
  const ciGate = createCiGate({
    github,
    appGithub: reviewApp?.github,
    watches,
    clock,
    say: async (channel, text, thread) => void (await slackAdmin.post(channel, text, thread, SIGNATURES.watch)),
  });
  const promptContext = (channelId?: string) => ({
    botName: profile().name,
    base: settings.get(SETTING_KEYS.systemPrompt),
    // Active learnings only (a pending one is the owner's to approve first), scoped to the turn's channel.
    learnings: injectedLearnings(learnings, channelId),
    adapter: adapterReader.read(),
    // The prompt lists the methods the Slack proxy allows, so it reads the same live setting.
    slackExtraMethods: parseExtraMethods(settings.get(SETTING_KEYS.slackExtraMethods)),
  });
  const draft = createDraftReply({ llm, promptContext, ownerSlackId: config.ownerSlackId });

  // Filled in once the Slack app exists, so /health and `sys` can report the
  // socket from the moment it does and never trip over the order things are
  // built in.
  let slackApp:
    | {
        health: () => ConnectionHealth;
        inFlight: () => number;
        unbudgetedInFlight: () => number;
        pauseIntake: () => void;
        budgetIntake: (ms: number) => void;
        markCut: () => number;
      }
    | undefined;
  const runs = createRunRegistry();
  // TODO(split): move the system tracker/probe wiring to src/application/systemWiring.ts
  // Vitals, sampled on a timer: a snapshot answers "is it bad now", a short
  // history answers "has it been bad for a while", which is the question
  // someone is really asking when they notice something feels slow.
  const system = createSystemTracker(
    createSystemProbe({
      dataDir: dirname(config.databasePath) || ".",
      socket: () => slackApp?.health().state,
      runs: () => {
        const tracked = runs.all();
        return {
          active: tracked.filter((r) => r.state === "running").length,
          queued: tracked.filter((r) => r.state === "queued").length,
        };
      },
    }),
  );

  // A script loop a turn wrote waits here for the owner's Approve; the same object backs the button handler and the expiry sweep.
  const loopApproval: LoopApprovalDeps = {
    loops,
    slack: slackAdmin,
    clock,
    ownerSlackId: config.ownerSlackId,
    offsetMinutes: () => hostOffsetMin(clock()),
    log: (l) => activity.line(`loop approval: ${l}`),
  };
  // A learning from anyone but the owner's own typing waits here for the owner's Approve; the same object backs `learn`, the learnings API and the button handler.
  const learningApproval: LearningApprovalDeps = {
    learnings,
    adapter: () => (adapterStore.exists() ? adapterDeps() : undefined),
    slack: slackAdmin,
    clock,
    ownerSlackId: config.ownerSlackId,
    log: (l) => activity.line(`learning approval: ${l}`),
  };
  // A skill draft the learning harvest proposed waits here for the owner's Approve; the same object backs the button handler.
  const skillDraftApproval: SkillDraftApprovalDeps = {
    drafts: skillDrafts,
    adapter: () => (adapterStore.exists() ? adapterDeps() : undefined),
    slack: slackAdmin,
    clock,
    ownerSlackId: config.ownerSlackId,
    log: (l) => activity.line(`skill draft approval: ${l}`),
  };
  // The coordinator: the housekeeping coordinator that lives only in the owner's DM. A recurring tick
  // (COORDINATOR_INTERVAL_MS, 0 = off) rebuilds its picture from the records, settles what code can,
  // hands the rest to one turn in the owner's DM and keeps a single digest message edited all day.
  // See domain/coordinator.ts. Its turn goes through the same `runTurn` loops use, as the owner.
  const coordinatorRepo = createCoordinatorRepo(db);
  // One writer per job: the claims a session takes before `worker-start`. Released by the `watch worker` hook when the
  // worker ends, and by the coordinator's tick for one whose worker is gone without that hook firing.
  const writerClaimRepo = createWriterClaimRepo(db);
  const writerClaims = createWriterClaims(clock, writerClaimRepo);
  const coordinatorPrProbe = createCoordinatorPrProbe({
    gh: defaultRunner(repoPath),
    authors: [config.selfPrAccounts?.author, config.githubApp.slug ? `${config.githubApp.slug}[bot]` : undefined].filter(
      (a): a is string => !!a,
    ),
  });
  const coordinator = createCoordinator({
    name: config.coordinator.name,
    botUserId: () => slackAdmin.botUserId(),
    clock,
    ownerSlackId: config.ownerSlackId,
    repo: coordinatorRepo,
    journeys,
    slack: slackAdmin,
    tickets: {
      bound: () =>
        workerTicketRepo.bound().map((r) => ({ id: r.id, dispatchId: r.dispatchId, boundAt: r.boundAt, expiresAt: r.expiresAt })),
      renew: (id, ttlMs) => {
        const r = workerTickets.renew(id, ttlMs)[0];
        return r?.ok ? { ok: true, expiresAt: r.expiresAt } : { ok: false, error: r && !r.ok ? r.error : "no such ticket" };
      },
    },
    watches: {
      waiting: () => watches.waiting(1000),
      lapsedSince: (since) => watches.lapsedSince(since),
    },
    claims: { live: writerClaims.live, release: writerClaims.releaseId, ended: stuckWorkProbe.ended },
    jobFacts: createJobFacts({
      claims: writerClaims,
      journeyPrs: (id) => journeys.get(id)?.prs ?? [],
      gh: defaultRunner(repoPath),
    }),
    // The idle writer of a finished job never reports again: stopping it is what settles its dispatch.
    stopWorker: async (dispatchId) => (await createOrcaCli()(["orchestration", "worker-stop", "--dispatch", dispatchId, "--json"])).code === 0,
    scan: stuckWorkProbe.scan,
    ownPrs: coordinatorPrProbe.scan,
    unanswered: (id, since, before) => messages.endedOnUser(id, since, before, 50),
    activeThreads: (id, since, minTurns) => messages.activeForUser(id, since, minTurns, 50),
    runTurn: (req) => deps.runTurn!(req),
    lang: config.coordinator.lang,
    offsetMinutes: () => config.coordinator.tzOffsetMin,
    quiet: { startHour: config.coordinator.quietStartHour, endHour: config.coordinator.quietEndHour },
    enabled: () => !draining,
    staleJourneyMs: config.coordinator.staleJourneyMs,
    repingMs: config.coordinator.prodRepingMs,
    prefix: config.commandPrefix,
    scheduled: config.coordinator.intervalMs > 0,
    selfFix: config.selfFixEnabled,
    log: (msg) => console.error(`[coordinator] ${msg}`),
  });
  const deps: RespondDeps = {
    isNotice,
    users,
    messages,
    llm,
    clock,
    ownerSlackId: config.ownerSlackId,
    // Live identity + learnings, editable from the dashboard.
    promptContext,
    // For the command registry (learn/learnings, model/status, log + disable, rv/br/jrp).
    learnings,
    adapterStore,
    adapterRevisions,
    adapterBudget: () => config.adapterBudget,
    botInfo: () => ({ botName: profile().name, model: modelLabel(config) }),
    commandLog,
    usage,
    contextWarnTokens: config.contextWarnTokens,
    turns,
    watches,
    follows,
    mutes,
    // The owner's playground threads: `playground` writes them, a turn in one runs contained as a reduced role.
    playground: {
      ...playgroundRepo,
      ready: async () => {
        if (config.turnSandbox.mode !== "container") return `TURN_SANDBOX is \`${config.turnSandbox.mode}\`, not \`container\`: there is no container sandbox to play in.`;
        try {
          await containerRuntimeFor(config).ensure();
          return undefined;
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        }
      },
    },
    reminders,
    journeys,
    bugReports,
    selfIssues,
    bugReportApproval: { bugReports, slack: slackAdmin, clock, ownerSlackId: config.ownerSlackId, ...(config.selfFixEnabled ? {} : { selfFixOff: true }) },
    // COORDINATOR=off: no coordinator object reaches the commands, the Slack chat or the buttons, so nothing is approved on its behalf.
    ...(config.coordinator.enabled ? { coordinator } : { coordinatorOff: true }),
    ...(config.selfFixEnabled ? {} : { selfFixOff: true }),
    coordinatorName: config.coordinator.name,
    writerClaims,
    ...(config.coordinator.enabled ? { coordinatorApproval: { repo: coordinatorRepo, slack: slackAdmin, clock, ownerSlackId: config.ownerSlackId, name: config.coordinator.name, lang: config.coordinator.lang, onApproved: () => void coordinator.tick() } } : {}),
    skillDrafts,
    skillDraftApproval,
    reviewRunApproval: {
      runs: reviewRuns,
      slack: slackAdmin,
      clock,
      ownerSlackId: config.ownerSlackId,
      resolve: async (run, decision, by) => void (await autoReview?.resolve(run, decision, by)),
      log: (msg) => console.error(`[review] ${msg}`),
    },
    loops,
    loopApproval,
    learningApproval,
    slackWaitScript,
    // the bot's user id and bot id, comma separated: either one marks a post as its own
    botUserId: async () => {
      const ids = [await slackAdmin.botUserId(), await slackAdmin.botId?.()].filter(Boolean);
      return ids.length ? ids.join(",") : undefined;
    },
    orcaWorkerWait,
    validateCheck: validateWatchCheck,
    workerTickets,
    roleTickets: config.githubApp?.mergeGate.roleTickets === true,
    workerUsage: {
      measure: (id) => measureWorker(id, { orca: createOrcaCli("orca", WORKER_USAGE_ORCA_TIMEOUT_MS) }),
      dispatchesOf: async (runId) =>
        runDispatches((await createOrcaCli()(["orchestration", "task-list", "--run", runId, "--json"])).stdout),
      repo: workerUsageRepo,
    },
    macUiScript,
    agentDesktop,
    desktopScript,
    // Re-run a dead turn, or nudge a quiet thread, from `mindful`. It goes
    // through the ordinary respond path on purpose: same queue, same session,
    // same role checks - a retry that took a shortcut would not be a retry of
    // the thing that failed.
    runTurn: createTurnRunner({
      respond: (inbound) => respond(deps, inbound),
      post: (...args) => slackAdmin.post(...args),
      clock,
      loopModel: () => agentModels().loop,
    }),
    disabledCommands,
    roles,
    roleRepo,
    roleCatalogue: () => catalogueFor(roleSeedInput(), listCommandInfo()),
    sandboxCwd,
    roleDisabled: disabledRoleOf(userStore, roles),
    rawUsers: userStore,
    slack: slackAdmin,
    // `quick-review` approves through this directly, before the brain starts.
    github,
    reviewApp,
    ciGate,
    threadSessions,
    briefs,
    // One turn at a time per thread. Two messages a few minutes apart used to
    // run at once, doing the same work twice - two branches, two PRs - and
    // resuming the same CLI session from two processes while they did it.
    threadQueue: createThreadQueue(),
    ownerInterrupt: config.ownerInterrupt,
    // Handles on the turns in flight, so one can be stopped from a button or
    // `stop` instead of being waited out.
    runs,
    // `claude --bg` sessions and Orca workers a thread's turns started, so
    // `stop` ends those too - they live outside the turn's process tree.
    backgroundAgents: createBackgroundAgents({ traceDir: join(config.logDir, "threads"), claudeBin: config.claudeBin }),
    // Orca tasks nobody is working and quiet PRs on this repo, for `mindful`
    // and the sweeper's DM.
    stuckWork: stuckWorkProbe.scan,
    reviewGuard: createReviewGuard(clock),
    system,
    // Orca for `sys`: runtime, Runs and live workers, bounded and never throwing.
    orca: createOrcaProbe({ run: createOrcaCli() }),
    threadSessionsOn: () => settings.get(SETTING_KEYS.threadSessions)?.trim().toLowerCase() !== "off",
    // A stranger is put to the owner for a ✅ / ❌ rather than refused outright.
    accessRequests,
    // A pal out of allowance has their command parked for approval.
    commandApprovals,
    // `cloudwatch`: the only path to CloudWatch Logs Insights. The aws CLI runs
    // here in the bot (a turn's own `aws logs` is denied), behind the cost
    // warning, the Confirm / Cancel buttons and an audit row per request.
    cloudwatch: {
      aws: createCloudwatchCli(),
      repo: cloudwatchRepo,
      users,
      slack: slackAdmin,
      settings,
      clock,
      ownerSlackId: config.ownerSlackId,
      roles,
      log: (l) => activity.line(`cloudwatch: ${l}`),
    },
    // Per-person allowances live here, set with the `limit` command.
    settings,
    // The owner's approval of new MCP tools, in the files next to the lazy proxy's schema cache.
    mcpTools: createMcpToolsPort(DEFAULT_MCP_SCHEMA_CACHE_DIR),
    // Where to look for logs, in order. Read per call so a change needs no restart.
    logSources: () => logSourceOrder(settings.get(SETTING_KEYS.logSources)),
    // A bug reported in chat becomes a ticket, but only once there is a tracker.
    canRaiseTickets: () => !!settings.get(SETTING_KEYS.ticketTracker)?.trim(),
    reactScript,
    // The how-to guides a full-access turn reads on demand (promptGuides.ts).
    guideDir: join(import.meta.dir, "..", "data", "prompt-guides"),
    writeGuides,
    fileScript,
    grafanaGetScript,
    slackReadScript,
    slackCallScript,
    artifactScript,
    restartScript,
    repoPath,
    selfPrAccounts: config.selfPrAccounts,
    reviewRounds: { reviewed: (r) => reviewRounds?.reviewed(r), maxRounds: () => config.reviewRoundsMax },
    noTools: noTools(config.dbMcpServers),
    draft,
    toolPolicy,
    // Shared 2FA seeds for the `2fa` command, sealed in the token database.
    totp,
    // The dashboard API is loopback-only, so the brain can save a learning the
    // same way the dashboard does - offered to admins/owner conversations only.
    learnUrl: `http://127.0.0.1:${config.dashboardPort}/api/learnings`,
    runUrl: `http://127.0.0.1:${config.dashboardPort}/api/commands/run`,
    kitUrl: `http://127.0.0.1:${config.dashboardPort}/api/kit/views`,
    commandBudget: () => config.commandTicketUses,
    runScript,
    githubAppScript,
    githubAppSlug: config.githubApp.slug,
    commandTickets,
    commandPrefix: config.commandPrefix,
    slashCommand: config.slashCommand,
    ...(config.slashMirrorChannel ? { slashMirrorChannel: config.slashMirrorChannel } : {}),
  };

  // Whether the desktop will take orders from us. Probed rather than assumed:
  // the grant is bound to the runtime's path, so upgrading it silently revokes
  // the permission and nothing says so.
  const uiAccess = createUiAccessProbe();
  // TODO(split): move restart/drain state (requestRestart, onDbError) to src/application/restartDrain.ts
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
  deps.draining = () => draining;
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
      onDrain: () => slackApp?.budgetIntake(config.restartTurnBudgetMs),
      // Once nothing from before the request runs, take no new work, so the
      // budgeted turns left are the last and the wait ends within a budget.
      settled: () => drainSettled(runs, slackApp?.unbudgetedInFlight() ?? 0, drainStartedAt),
      onSettled: () => slackApp?.pauseIntake(),
      // The rows still running are redelivered by the next process, at once
      // and on the same session, instead of being judged too old to pick up.
      onForce: () => {
        const cut = slackApp?.markCut() ?? 0;
        activity.line(`restart cut ${cut} turn(s) still running; the next process picks them up again`);
      },
      // An envelope still being handled is work too - a slash command or
      // a button press is not a tracked run, and exiting under it loses it.
      // A background worker does NOT hold it open. It is cut and redelivered
      // on the same session by the next process, so waiting on one buys
      // nothing and costs everybody else their replies for up to the cap.
      isIdle: () =>
        runs.all().length === 0 && (slackApp?.inFlight() ?? 0) === 0,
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

  // TODO(split): move dashboard wiring to src/application/dashboardWiring.ts
  // The exec proxy for sandboxed callers' `gh` and `orca` shims (SEATBELT=on). It needs no GitHub App:
  // it runs the real `gh` with the bot's own login, so it is built whenever the seatbelt is on.
  // A container turn's `gh` and `orca` shims use the same proxy, through the broker.
  const execProxy = config.seatbelt.enabled || config.turnSandbox.mode === "container"
    ? createExecProxy({
        clock,
        sessionSecret: () => {
          try {
            return readFileSync(config.seatbelt.secretPath, "utf8").trim() || undefined;
          } catch {
            return undefined;
          }
        },
        peekTurn: peekStanding(commandTickets),
        redeemWorker: workerTickets.redeem,
        // a turn whose process carries no ORCA_TERMINAL_HANDLE still orchestrates from the bot's own terminal
        ownHandle: async () => (await orcaTerminal?.status())?.handle,
        users,
        roles,
        allowedOwners: config.githubApp.allowedOwners,
        audit: commandLog,
        run: createExecRunner(),
      })
    : undefined;
  console.log(`[seatbelt] ${config.seatbelt.enabled ? "on: turns start through bin/sandboxed-claude.sh, the exec proxy serves gh and orca" : "off"}`);
  if (config.turnSandbox.mode === "container") {
    // Bring the host-only network, its keeper and the broker up now, and repair them while running (the keeper dies with the container service). A turn that finds it down fails closed.
    const runtime = containerRuntimeFor(config);
    const bringUp = () =>
      runtime.ensure().then(
        (url) => console.log(`[turn-sandbox] container: non-owner turns run in ${config.turnSandbox.image}, broker ${url}`),
        (e: unknown) => console.error(`[turn-sandbox] container sandbox is DOWN, non-owner turns will fail until it is up: ${e instanceof Error ? e.message : String(e)}`),
      );
    void bringUp();
    setInterval(() => void runtime.ensure().catch(() => undefined), 30_000).unref?.();
  } else {
    console.log(`[turn-sandbox] ${config.turnSandbox.mode}`);
  }
  // Set once the GitHub App is wired below; the dashboard reaches it through this.
  let githubApp: GithubApp | undefined;
  let githubActions: GithubActions | undefined;
  // Every admin endpoint stands on this file; without it they refuse (fail closed) and the boot log says why.
  const dashboardSecret = loadDashboardSecret(config.dashboardSecretPath);
  console.log(describeDashboardSecret(dashboardSecret, config.dashboardSecretPath));
  const dashboard = createDashboard(
    {
      ...(dashboardSecret.ok ? { secret: dashboardSecret.secret } : {}),
      port: config.dashboardPort,
      ownerSlackId: config.ownerSlackId,
      model: modelLabel(config),
      commandPrefix: config.commandPrefix,
      slashCommand: config.slashCommand,
      distDir: join(import.meta.dir, "..", "web", "dist"),
      allowedOrigins: config.dashboardAllowedOrigins,
    },
    {
      // Read through a getter: the Slack app is built after this server, and a
      // bot that cannot hear Slack is down however well /health answers.
      slackHealth: () => slackApp?.health(),
      draining: () => draining,
      // Exit, and let launchd bring us back. Deferred so the reply that asked
      // for it has landed, and held until no turn is running anywhere.
      requestRestart,
      uiAccess: uiAccess.read,
      users: userStore,
      dbMcpServers: config.dbMcpServers,
      executerDbMcpServers: config.executerDbMcpServers,
      roleRepo,
      messages,
      briefs,
      learnings,
      learningApproval,
      learningSource: (ticket) => {
        // Read-only: recording a source must not spend one of the turn's command uses, nor turn a spent ticket into "no source".
        const r = commandTickets.peek(ticket);
        return r.ok ? { channel: r.ctx.channel, threadTs: r.ctx.threadTs ?? r.ctx.messageTs ?? "" } : undefined;
      },
      kitViews,
      stats: createStatsRepo(db),
      threadSessions,
      adapter: adapterStore.exists()
        ? {
            status: () => adapterStatus(adapterDeps()),
            view: () => {
              const a = adapterStore.load();
              const bullets = (text: string) => text.split("\n").filter((l) => l.trim().startsWith("-")).length;
              return {
                policy: a.policy,
                notes: a.notes,
                skills: a.skills.map((s) => ({ name: s.name, description: s.description })),
                people: [...a.people.keys()],
                channels: [...a.channels.keys()],
                revisions: adapterRevisions.list(20),
                items: bullets(a.policy) + bullets(a.notes) + a.people.size + a.channels.size + a.skills.length,
              };
            },
            revert: (id, by) => {
              const r = revertAdapter(adapterDeps(), id, by);
              return r.ok ? { ok: true } : { ok: false, violations: r.violations };
            },
            files: () => [...adapterStore.files()].map(([path, content]) => ({ path, content })),
            edit: (path, content, by, base) => {
              const r = editAdapterFile(adapterDeps(), path, content, by, base);
              return r.ok ? { ok: true, warnings: r.warnings } : { ok: false, violations: r.violations };
            },
          }
        : undefined,
      settings,
      clock,
      profile,
      // Console: manage the bot's live Slack messages, with AI-drafted replies.
      slack: slackAdmin,
      draft,
      commandLog,
      usage,
      // Lets the brain run a real command when a chat request is really one.
      // The actor's own role decides what is allowed - nothing is elevated by
      // going through here.
      runCommand: async ({ ticket, line, show }) => {
        const resolved = commandTickets.redeem(ticket);
        if (!resolved.ok) throw new Error(refusalMessage(resolved.reason, resolved.limit));
        const ctx = resolved.ctx;
        const stored = users.get(ctx.actor);
        if (!stored) throw new Error("whoever asked is not on the access list");
        // The owner's playground: the reduced role and an id no owner comparison matches (`bridgeUser`).
        const user = bridgeUser(stored, ctx);

        // `fromBrainRun` is what lets `worker-ticket` mint: it exists only on this path, after a turn ticket redeemed.
        const opts = {
          prefix: config.commandPrefix,
          slash: config.slashCommand,
          threadTs: ctx.threadTs,
          messageTs: ctx.messageTs,
          fromBrainRun: true,
          // The turn's own owner decision, from the ticket: it lets `watch` give a watch the targets the owner named.
          ...(ctx.owner ? { ownerTurn: { named: ctx.named ?? [] } } : {}),
          ...(ctx.watch ? { firedByWatch: true, ...(ctx.watchGrant ? { watchGrant: ctx.watchGrant } : {}) } : {}),
        };
        return runForBrain({
          quiet: isQuietCommand(line),
          show: show === true,
          start: (reply) => dispatchCommand(deps, user, ctx.channel, line, reply ? { ...opts, reply } : opts),
          post: async (text) => void (await slackAdmin.post(ctx.channel, text, ctx.threadTs, SIGNATURES.command)),
          handoffMs: RUN_HANDOFF_MS,
          onLateError: (e) => activity.error("command_failed", { command: line, result: String(e) }),
          onLateResult: (text) => activity.line(`hidden command finished: ${line} - ${text.slice(0, 200)}`),
        });
      },
      // A GitHub-called turn answers on GitHub. The ticket names the thread,
      // and the thread decides which issue may be written - never the turn.
      githubComment: async ({ ticket, repo, number, body }) => {
        if (!githubApp) throw new Error("the GitHub App is not configured");
        const resolved = commandTickets.redeem(ticket);
        if (!resolved.ok) throw new Error(refusalMessage(resolved.reason, resolved.limit));
        const url = await githubApp.commentFromTurn({
          channelId: resolved.ctx.channel,
          threadTs: resolved.ctx.threadTs,
          repo,
          number,
          body,
        });
        return url ? { url } : {};
      },
      // The app's full capability, behind the admin role of the ticket's actor.
      githubAction: async (req) => {
        if (!githubActions) throw new Error("the GitHub App is not configured");
        return { ...(await githubActions.run(req)) };
      },
      execProxy: async (req) => (execProxy ? execProxy.handle(req) : { ok: false as const, status: 503, error: "the sandbox proxy is off (SEATBELT=off)" }),
      slackProxy,
      ownerTickets,
    },
  );
  dashboard.start();

  // With a gateway, Slack traffic arrives through its inbox and the socket is
  // not ours to open - a restart here then costs a short wait, not lost messages.
  // The one drain notice in the log channel, edited as more threads wait.
  // The log channel (#jarvis_logs): restart notice, voice drift, stop presses.
  const logChannel = (): string => config.drainNoticeChannel ?? "";
  let drainPost: { channel: string; ts: string } | undefined;
  let drainPosting: Promise<void> = Promise.resolve();
  const inbox = config.slackTransport === "inbox" ? openInbox(config.inboxDatabasePath) : undefined;
  const slack = createSlackApp(
    {
      inbox: inbox
        ? createInboxReceiver({
            inbox,
            acceptedBotIds: config.acceptedBotIds,
            log: (l) => activity.line(`inbox: ${l}`),
            // A turn that started while a restart waits ran past its budget:
            // cut it and tell its thread once; the next process picks it up.
            onOverBudget: createRestartCutter(
              runs,
              (channelId, text, threadTs) => void slackAdmin.post(channelId, text, threadTs).catch(logAndIgnore("restart cut notice")),
              RESTART_HOLD_NOTICE,
            ),
            // Commands, slash commands and buttons cannot be cut at a budget,
            // so while a restart waits they stay in the inbox for the next process.
            waitsForRestart: (row) => waitsForRestart(row.type, row.body, [config.commandPrefix, "!"]),
            onInterrupted: (row) =>
              tidyInterrupted(slackWeb, row, interruptedNotice(row.outcome, row.retried), (l) => activity.line(`inbox: ${l}`)),
            // Somebody wrote in while a restart holds the intake. Their
            // message is safe, but silence reads as death - so the log
            // channel gets one message listing every waiting thread.
            onDeferred: (waiting) => {
              const channel = logChannel();
              if (!channel) return;
              drainPosting = drainPosting
                .then(async () => {
                  const links = await Promise.all(
                    waiting.map(
                      async (w) =>
                        (w.threadTs ? await slackAdmin.permalink?.(w.channel, w.threadTs) : undefined) ?? `<#${w.channel}>`,
                    ),
                  );
                  const text = drainNotice(
                    {
                      reason: drainReason,
                      running: runs.all().length,
                      deadlineMs: drainDeadlineMs,
                    },
                    links,
                  );
                  if (drainPost) await slackAdmin.update(drainPost.channel, drainPost.ts, text);
                  else drainPost = (await slackAdmin.post(channel, text)) ?? undefined;
                })
                .catch(logAndIgnore("drain notice post"));
            },
          })
        : undefined,
      botToken: config.slackBotToken,
      appToken: config.slackAppToken,
      transcribe: createWhisperTranscriber({
        whisperBin: config.whisperBin,
        modelPath: config.whisperModelPath,
        ffmpegBin: config.ffmpegBin,
        timeoutMs: config.whisperTimeoutMs,
        botToken: config.slackBotToken,
      }),
      streamUpdates: config.slackStreamUpdates,
      botName: profile().name,
      thinkingLabels: () => profile().thinkingLabels,
      commandPrefix: config.commandPrefix,
      slashCommand: config.slashCommand,
      acceptedBotIds: config.acceptedBotIds,
    },
    {
      ...deps,
      // A reply in a thread a `watch reply` waits on fires it at once; the poll is only the fallback. `watcher` is built below, and
      // no event arrives before the app starts.
      onMessage: createReplyWatchEvent({
        watches,
        fire: (w, output) => watcher.fireNow(w, output),
        botUserId: () => slackAdmin.botUserId(),
        botId: async () => slackAdmin.botId?.(),
        log: (msg) => console.error(`[watch] ${msg}`),
      }),
      statusMessages,
      kitViews,
      log: activity.line,
      selfPosts,
      stopLogChannel: logChannel,
      // The follow gate reads a batch on the pal model (Haiku by default), with no tools.
      gatePolicy: () => ({
        skipPermissions: false,
        cwd: sandboxCwd,
        model: modelsForRoles().pal,
        disallowedTools: noTools(config.dbMcpServers),
        timeoutMs: GATE_TIMEOUT_MS,
      }),
    },
  );
  // Background work a turn started dies with the CLI (ten minutes after the
  // answer) or with this process (restart, crash). Either way the thread is
  // told at once and handed a turn; the rows kept here are how a process that
  // died with the work gets told on its next boot. Created BEFORE the inbox
  // starts: it takes the rows left by the previous process right here, ahead of
  // any redelivered turn that could clear or replace one (`recover`, below, only
  // posts the notices, later).
  const backgroundWatch = createBackgroundWatch({
    jobs: createBackgroundJobRepo(db),
    clock,
    say: async (channel, text, thread) => void (await slackAdmin.post(channel, text, thread, SIGNATURES.watch)),
    runTurn: (req) => deps.runTurn!(req),
    mayRun: (id) => id === config.ownerSlackId || !!users.get(id),
    log: (msg) => console.error(`[background] ${msg}`),
  });
  deps.backgroundWatch = backgroundWatch;
  slackApp = slack;
  // Status messages (a turn's tool steps) a dead process left up: delete them
  // before the first turn of this one posts its own.
  void sweepStatusMessages({
    rows: () => statusMessages.list(),
    remove: (channelId, ts) => slackWeb.chat.delete({ channel: channelId, ts }),
    forget: (channelId, ts) => statusMessages.remove(channelId, ts),
    log: (l) => activity.line(`status sweep: ${l}`),
  })
    .then((n) => {
      if (n > 0) activity.line(`status sweep: removed ${n} status message(s) left by the last process`);
    })
    .catch(logAndIgnore("status message sweep"));
  await slack.start();

  // Said at boot, where someone will see it, and loudly when it is missing.
  void uiAccess.read().then(({ access }) => {
    // Both: the runtime this process is, and the CLI it spawns the brain as.
    // The permission attaches to whichever the system holds responsible, and
    // granting only one is how this looked fixed while still being refused.
    const line = describeUiAccess(access, process.execPath, Bun.which(config.claudeBin) ?? config.claudeBin);
    if (needsAttention(access)) activity.error("ui_access", { msg: line });
    console.log(`[ui] ${line}`);
  });

  // TODO(split): move watcher, orca bridge and reminder sender wiring to src/application/watchWiring.ts
  // The thing that actually waits. It polls outside every turn and session, so
  // a thread waiting on a build is not a thread that has stopped working - and
  // a turn that said it would carry on afterwards now does.
  const watcher = createWatcher({
    watches,
    clock,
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
    tellOwner: async (text) =>
      !!(await slackAdmin.postDm(config.ownerSlackId, `<@${config.ownerSlackId}> ${text}`, SIGNATURES.watch)),
    quiet: () => inQuietHours(clock(), config.coordinator.tzOffsetMin, config.coordinator.quietStartHour, config.coordinator.quietEndHour),
    // A `watch worker` that fired printed the worker's usage; keep it.
    onFired: (w, output) => {
      keepWorkerUsage(workerUsageRepo, orcaWorkerWait[1] ?? "", clock)(w, output);
      // A worker that finished or died keeps no GitHub App ticket.
      const n = revokeOnWorkerEnd(workerTickets, orcaWorkerWait[1] ?? "")(w, output);
      if (n > 0) console.error(`[worker-ticket] revoked ${n} on worker end`);
      // ... and holds no job claim either.
      const freed = releaseClaimsOnWorkerEnd(writerClaims, orcaWorkerWait[1] ?? "")(w, output);
      if (freed > 0) console.error(`[claim] released ${freed} on worker end`);
    },
    onError: onDbError,
  });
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
  orcaQuestions = orcaBridge;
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
    check: createShellCheck(fullCwd, readOnlySlackEnv),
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
  // Reviews that start by themselves: a request on GitHub (to the app, or to the
  // host's own account) opens the PR's one thread in the inbox channel and runs
  // the quick review in it on the bot's own login. See
  // application/autoReview.ts.
  const ghRequests = createGhReviewRequests();
  const reviewChannel = (): string =>
    settings.get(SETTING_KEYS.reviewInboxChannel)?.trim() || settings.get(SETTING_KEYS.githubAppChannel)?.trim() || "";
  autoReview = createAutoReview({
    clock,
    runs: reviewRuns,
    enabled: () => settings.get(SETTING_KEYS.reviewAuto)?.trim().toLowerCase() !== "off",
    channel: reviewChannel,
    identity: { settings, users, githubName: ghRequests.githubName },
    users,
    ownerSlackId: config.ownerSlackId,
    allowedOwners: config.githubApp.allowedOwners,
    headSha: async (url) => github.headSha?.(url),
    account: async (identity) => (identity === "app" ? reviewApp?.login : (await github.whoami())?.login),
    ownLogins: async () => [(await github.whoami())?.login, reviewApp?.login].filter((l): l is string => !!l),
    post: async (channel, text, thread) => (await slackAdmin.post(channel, text, thread, SIGNATURES.reviewInbox))?.ts,
    postInteractive: async (channel, text, actions, thread) => slackAdmin.postInteractive(channel, text, actions, thread, SIGNATURES.reviewInbox),
    review: (start) => startReview(deps, start),
    prefix: config.commandPrefix,
    log: (msg) => console.error(`[review] ${msg}`),
  });
  // A PR that had a review is followed: a push gets the next round by itself, in the same thread.
  reviewRounds = createReviewRounds({
    clock,
    rounds: createReviewRoundRepo(db),
    users,
    pr: async (url) => github.prHead?.(url),
    post: async (channel, text, thread) => (await slackAdmin.post(channel, text, thread, SIGNATURES.reviewInbox))?.ts,
    review: (start) => startReview(deps, start),
    limits: () => ({ ...DEFAULT_ROUND_LIMITS, maxRounds: config.reviewRoundsMax, idleMs: config.reviewRoundsIdleDays * 86_400_000 }),
    prefix: config.commandPrefix,
    log: (msg) => console.error(`[review-rounds] ${msg}`),
    onError: onDbError,
  });
  const reviewInbox = createReviewInbox({
    clock,
    settings,
    channel: () => settings.get(SETTING_KEYS.reviewInboxChannel) ?? "",
    cursorKey: SETTING_KEYS.reviewInboxCursor,
    requests: ghRequests.requests,
    account: async () => (await deps.github?.whoami())?.login,
    githubName: ghRequests.githubName,
    users,
    post: async (channel, text) => (await slackAdmin.post(channel, text, undefined, SIGNATURES.reviewInbox))?.ts,
    review: autoReview,
    prefix: config.commandPrefix,
    log: (msg) => console.error(`[review-inbox] ${msg}`),
  });
  // TODO(split): move GitHub App webhook and review-inbox wiring to src/application/githubWiring.ts
  // Calls from GitHub (a mention of the app, or its label) over a loopback
  // webhook that Tailscale Funnel exposes. Off unless the app's id, key and
  // webhook secret are all on disk / in env.
  let webhookServer: { stop: () => void } | undefined;
  if (appCreds.ok && appClient) {
    const creds = appCreds.creds;
    const app = createGithubApp({
      clock,
      repo: createGithubAppRepo(db),
      github: appClient,
      slug: config.githubApp.slug,
      label: config.githubApp.label,
      allowedOwners: config.githubApp.allowedOwners,
      channel: () =>
        settings.get(SETTING_KEYS.githubAppChannel)?.trim() || settings.get(SETTING_KEYS.reviewInboxChannel)?.trim() || "",
      settings,
      users,
      review: autoReview,
      post: async (channel, text, thread) => (await slackAdmin.post(channel, text, thread, SIGNATURES.githubApp))?.ts,
      // The ordinary respond path as the caller: same queue, session, role
      // and token. Its reply goes in the thread like any turn's, and back to
      // the caller so a turn that never used the helper is still answered.
      runTurn: async ({ actor, channelId, threadTs, text }) => {
        const result = await respond(deps, {
          channelId,
          slackUserId: actor.slackId,
          text,
          threadTs,
          messageTs: syntheticTs(clock()),
          viaSlash: false,
          following: false,
          // The prompt is built from the issue or PR text, which its author wrote, not the caller.
          composed: true,
        });
        if (result.kind === "ignored") return "";
        if (result.text.trim() && !isSilenceNote(result.text)) {
          await slackAdmin.post(channelId, result.text, threadTs, SIGNATURES.githubApp);
        }
        return result.text;
      },
      helperPath: githubCommentScript,
      prefix: config.commandPrefix,
      draining: () => draining,
      log: (msg) => console.error(`[github-app] ${msg}`),
    });
    githubApp = app;
    githubActions = createGithubActions({
      clock,
      resolve: redeemStanding(commandTickets),
      resolveWorker: workerTickets.redeem,
      renewWorker: workerTickets.renewSelf,
      onPrCreated: ({ url, channelId, threadTs }) =>
        settings.set(SETTING_KEYS.stuckPrThreads, recordPrThread(settings.get(SETTING_KEYS.stuckPrThreads), url, { channelId, threadTs })),
      users,
      roles,
      github: appClient,
      audit: commandLog,
      allowedOwners: config.githubApp.allowedOwners,
      slug: config.githubApp.slug,
      mergeGate: config.githubApp.mergeGate,
      roleTickets: config.githubApp.mergeGate.roleTickets,
      stamps: verdictStamps,
    });
    // A ticket that ends (revoked, worker done, expired) takes its GitHub token with it.
    workerTickets.onEnd((id) => {
      githubActions?.endWorker(id).catch((e: unknown) => console.error(`[worker-ticket] could not revoke the GitHub token of ${id}: ${String(e)}`));
    });
    app.recover();
    webhookServer = startWebhookServer({
      port: config.githubApp.port,
      secret: () => webhookSecretOf(creds),
      onDelivery: app.receive,
      log: (msg) => console.error(`[github-app] ${msg}`),
    });
    console.log(`[github-app] listening on 127.0.0.1:${config.githubApp.port} as @${config.githubApp.slug}`);
  } else {
    console.log(`[github-app] off - missing ${appCreds.ok ? "client" : appCreds.missing.join(", ")}`);
  }
  // A review a dead process was in the middle of cannot finish: asking for it again retries it.
  reviewRounds.recover();
  const interrupted = autoReview.recover();
  if (interrupted) console.log(`[review] ${interrupted} review(s) were cut off by the restart; asking again retries them`);
  const pendingReminders = reminders.waiting().length;
  if (pendingReminders > 0) console.log(`[remind] ${pendingReminders} reminder(s) waiting from before the restart`);
  const pendingLoops = loops.active().length;
  if (pendingLoops > 0) console.log(`[loop] ${pendingLoops} loop(s) scheduled from before the restart`);
  const waiting = watches.waiting().length;
  if (waiting > 0) console.log(`[watch] carrying on with ${waiting} watch(es) from before the restart`);
  // The inner child: watches the bot's own turns and fixes the bot in its
  // channel, announced before and after. Off until a channel is set.
  const innerChildChannel = () => settings.get(SETTING_KEYS.innerChildChannel)?.trim() ?? "";
  const innerChild = createInnerChild({
    turns,
    messages,
    issues: selfIssues,
    bugReports,
    llm,
    clock,
    get channelId() {
      return innerChildChannel();
    },
    ownerSlackId: config.ownerSlackId,
    botName: () => profile().name,
    sourceDir: repoPath,
    restartScript,
    selfPrAccounts: config.selfPrAccounts,
    noTools: noTools(config.dbMcpServers),
    enabled: () =>
      !!innerChildChannel() && settings.get(SETTING_KEYS.innerChild)?.trim().toLowerCase() !== "off",
    autofix: () => innerChildAutofixOn(config.selfFixEnabled, settings.get(SETTING_KEYS.innerChildAutofix)),
    model: () => settings.get(SETTING_KEYS.innerChildModel)?.trim(),
    cursor: {
      get: () => {
        const v = Number(settings.get(SETTING_KEYS.innerChildCursor));
        return Number.isFinite(v) && v > 0 ? v : undefined;
      },
      set: (at) => settings.set(SETTING_KEYS.innerChildCursor, String(at)),
    },
    post: async (channel, text, thread) => (await slackAdmin.post(channel, text, thread, SIGNATURES.innerChild)) ?? undefined,
    // The ordinary respond path, as the owner: same queue, same session, same
    // full access a fix needs. Its reply is posted like any turn's.
    runFix: async ({ channelId, threadTs, slackUserId, text }) => {
      const result = await respond(deps, {
        channelId,
        slackUserId,
        text,
        threadTs,
        messageTs: syntheticTs(clock()),
        viaSlash: false,
        following: false,
        composed: true,
      });
      if (result.kind === "ignored") return "";
      if (result.text.trim()) await slackAdmin.post(channelId, result.text, threadTs, SIGNATURES.innerChild);
      return result.text;
    },
    // Voice drift: a nudge run in the drifted thread as whoever that turn
    // answered (their role, their session), never posted there. Only its
    // reply is, unless it is a silence note.
    drift: {
      events: createDriftRepo(db),
      logChannel: () => {
        const v = settings.get(SETTING_KEYS.innerChildDriftChannel)?.trim() ?? "";
        if (v.toLowerCase() === "off") return "";
        return v || logChannel();
      },
      replies: (channel, threadTs) => slackAdmin.replies(channel, threadTs),
      steer: steerViaRespond({
        run: ({ channelId, threadTs, slackUserId, text }) =>
          respond(deps, {
            channelId,
            slackUserId,
            text,
            threadTs,
            messageTs: syntheticTs(clock()),
            viaSlash: false,
            following: false,
            keepSession: true,
            unprompted: true,
            trigger: "nudge",
          }),
        post: (channel, text, threadTs, trigger) =>
          slackAdmin.post(channel, text, threadTs, SIGNATURES.innerChild, undefined, trigger),
          allowed: (id) => decideAccess(id, config.ownerSlackId, users.get).allowed,
      }),
      activity: (event, data) => activity.event(event, data),
    },
    log: (msg) => console.error(`[inner-child] ${msg}`),
  });
  // The learning harvest: reviews recent conversations and proposes facts and
  // skills to the owner, who approves each. Off until `harvest on`.
  const learningHarvest = createLearningHarvest({
    turns,
    messages,
    learnings,
    learningApproval,
    drafts: skillDrafts,
    adapter: () => (adapterStore.exists() ? adapterDeps() : undefined),
    slack: slackAdmin,
    llm,
    clock,
    ownerSlackId: config.ownerSlackId,
    botName: () => profile().name,
    noTools: noTools(config.dbMcpServers),
    enabled: () => settings.get(SETTING_KEYS.learningHarvest)?.trim().toLowerCase() === "on",
    model: () => settings.get(SETTING_KEYS.learningHarvestModel)?.trim(),
    cursor: {
      get: () => {
        const v = Number(settings.get(SETTING_KEYS.learningHarvestCursor));
        return Number.isFinite(v) && v > 0 ? v : undefined;
      },
      set: (at) => settings.set(SETTING_KEYS.learningHarvestCursor, String(at)),
    },
    skip: (channel, threadTs) => selfIssues.isFixThread(channel, threadTs),
    log: (msg) => console.error(`[harvest] ${msg}`),
  });
  // TODO(split): move the timers (watch tick, stuck sweeper, offline alarm) and shutdown to src/application/timers.ts
  // A rejection on a bare timer is unhandled, and an unhandled rejection kills
  // the process - mid-turn, for whoever is talking to the bot. Never let one out.
  const tickFailed = (name: string) => (e: unknown): void => {
    console.error(`[${name}] tick failed: ${e instanceof Error ? e.message : String(e)}`);
    onDbError(e);
  };
  const watchTimer = setInterval(() => {
    void reminderSender.tick().catch(tickFailed("remind"));
    // These start turns. While a restart waits they hold: watches and review
    // requests stay on their rows, and the next process carries on with them.
    if (draining) return;
    void watcher.tick().catch(tickFailed("watch"));
    void loopRunner.tick().catch(tickFailed("loop"));
    void innerChild.tick().catch(tickFailed("inner-child"));
    void learningHarvest.tick().catch(tickFailed("harvest"));
    void reviewInbox.tick().catch(tickFailed("review-inbox"));
    void reviewRounds?.tick().catch(tickFailed("review-rounds"));
    // Questions Orca workers are blocked on, put to the threads that started them.
    void orcaBridge?.tick().catch(tickFailed("orca-questions"));
    // Calls that arrived while a restart drained, or a previous process left.
    void githubApp?.tick().catch(tickFailed("github-app"));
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
          orca: createOrcaCli("orca", WORKER_USAGE_ORCA_TIMEOUT_MS),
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
          enabled: () => !draining,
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

main().catch((err) => {
  console.error("the bot failed to start:", err);
  process.exit(1);
});
