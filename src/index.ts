/**
 * Composition root.
 *
 * The only place that knows about every layer at once: load config, open the
 * database, build the adapters, wire the use-case dependencies, and start both
 * the Slack listener and the dashboard. Everything below this file is decoupled
 * and independently testable.
 */
// Split out so far, each called from `main` in the order the process always built them: `buildLlm` and `buildRepos` (under
//   `infrastructure/`), and in `application/` the `systemWiring`, `restartDrain`, `dashboardWiring`, `watchWiring`,
//   `githubWiring` and `timers` modules.
// TODO(split): big file, deliberately not refactored in one go. What is left is the respond deps, the Slack app, the inner
//   child and the learning harvest. Rule: split the part you touch into its own module under `application/`
//   (e.g. `slackWiring.ts`, `innerChildWiring.ts`).
import { styleFixer } from "./domain/styleFix.ts";
import { contextTokens } from "./domain/contextSize.ts";
import { writeGuides } from "./infrastructure/system/guideWriter.ts";
import { buildLlm, containerRuntimeFor } from "./infrastructure/llm/buildLlm.ts";
import { buildModelCatalog, cliVersionOf, createWorkerModelsPublisher, modelEnvOf } from "./infrastructure/llm/buildModelCatalog.ts";
import { buildRepos } from "./infrastructure/persistence/buildRepos.ts";
import { createSystemWiring } from "./application/systemWiring.ts";
import { createRestartDrain, type SlackIntake } from "./application/restartDrain.ts";
import { createDashboardWiring } from "./application/dashboardWiring.ts";
import { createWatchWiring } from "./application/watchWiring.ts";
import { createGithubWiring } from "./application/githubWiring.ts";
import { startTimers } from "./application/timers.ts";
import { createTurnImageUpdater } from "./application/turnImage.ts";
import type { LateBound } from "./application/lateBound.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, modelLabel, WORKER_TICKET_DIR } from "./config/env.ts";
import { adoptDatabase } from "./infrastructure/db/location.ts";
import { createThreadSessionRepo } from "./infrastructure/db/threadSessionRepo.ts";
import { createThreadBriefRepo } from "./infrastructure/db/threadBriefRepo.ts";
import { createThreadQueue } from "./application/threadQueue.ts";
import { RESTART_HOLD_NOTICE } from "./domain/selfUpdate.ts";
import { createRestartCutter, createRunRegistry } from "./application/runRegistry.ts";
import { createAdapterReader } from "./application/adapterMemory.ts";
import { createCommandLogRepo } from "./infrastructure/db/commandLogRepo.ts";
import { sweepStatusMessages } from "./infrastructure/slack/statusMessage.ts";
import { CHECK_TIMEOUT_MS } from "./application/watcher.ts";
import { createReplyWatchEvent } from "./application/replyWatch.ts";
import { createBackgroundWatch } from "./application/backgroundWatch.ts";
import { createBackgroundJobRepo } from "./infrastructure/db/backgroundJobRepo.ts";
import { createReviewGuard } from "./application/reviewGuard.ts";
import { createGithubAppClient } from "./infrastructure/github/appClient.ts";
import { loadGithubAppCredentials } from "./infrastructure/github/appCredentials.ts";
import { createInnerChild, innerChildAutofixOn, steerViaRespond } from "./application/innerChild.ts";
import { createLearningHarvest, type SkillDraftApprovalDeps } from "./application/learningHarvest.ts";
import { decideAccess } from "./domain/access.ts";
import { createDriftRepo } from "./infrastructure/db/driftRepo.ts";
import { noTools } from "./domain/toolPolicy.ts";
import { GATE_TIMEOUT_MS } from "./application/followGate.ts";
import { createClaudeJsonReader, unknownMcpServers, unlistedLocalMcpServers } from "./infrastructure/llm/mcpConfig.ts";
import { createTurnRunner } from "./application/turnRunner.ts";
import { createBotTurnStatus, type TurnStatusClient } from "./infrastructure/slack/turnStatus.ts";
import type { LoopApprovalDeps } from "./application/loopApproval.ts";
import { injectedLearnings, type LearningApprovalDeps } from "./application/learningApproval.ts";
import { createCheckValidator, createShellCheck, DRY_RUN_ENV } from "./infrastructure/system/shellCheck.ts";
import { createOrcaCli, createOrcaTerminal, orcaTurnEnv } from "./infrastructure/system/orcaTerminal.ts";
import { createOrcaProbe } from "./infrastructure/system/orcaProbe.ts";
import { measureWorker, runDispatches } from "./infrastructure/system/workerTranscript.ts";

/** `worker-read` / `worker-show` can be slow on a big transcript; the 5s default is too tight. */
const WORKER_USAGE_ORCA_TIMEOUT_MS = 15_000;

import { SIGNATURES, hostOffsetMin } from "./domain/messageFooter.ts";
import { createAccessRequestRepo } from "./infrastructure/db/accessRequestRepo.ts";
import { createCommandApprovalRepo } from "./infrastructure/db/commandApprovalRepo.ts";
import { createCloudwatchRepo } from "./infrastructure/db/cloudwatchRepo.ts";
import { createCloudwatchCli } from "./infrastructure/aws/cloudwatchCli.ts";
import { createMcpToolsPort } from "./infrastructure/mcp/approvals.ts";
import { DEFAULT_MCP_SCHEMA_CACHE_DIR } from "./infrastructure/llm/mcpConfig.ts";
import { modelKey, SETTING_KEYS } from "./infrastructure/db/settingsRepo.ts";
import { agentModelsOf, builtinAgentOverrides, resolvedAgentModels } from "./domain/agentModels.ts";
import { defaultModelOf } from "./application/taskTuning.ts";
import { ORCA_LAUNCH_ENV, workerMcpEnv } from "./domain/workerMcp.ts";
import { parseRoleMcpDeny } from "./domain/workerRoles.ts";
import { loadBotProfile } from "./application/botProfile.ts";
import { seedOwner } from "./infrastructure/db/seed.ts";
import { sweepStrayGroups } from "./infrastructure/llm/killTree.ts";
import { WebClient } from "@slack/web-api";
import { createSlackApp } from "./infrastructure/slack/app.ts";
import { createWhisperTranscriber } from "./infrastructure/system/whisper.ts";
import { createInboxReceiver, tidyInterrupted } from "./infrastructure/slack/inboxReceiver.ts";
import { drainNotice, waitsForRestart } from "./domain/drainNotice.ts";
import { interruptedNotice } from "./domain/inbox.ts";
import { openInbox } from "./infrastructure/inbox/inboxRepo.ts";
import { respond } from "./application/respond.ts";
import { createUiAccessProbe } from "./infrastructure/system/uiAccessProbe.ts";
import { describeUiAccess, needsAttention } from "./domain/uiAccess.ts";
import { createSlackAdmin } from "./infrastructure/slack/adminClient.ts";
import { createGhCli } from "./infrastructure/github/ghCli.ts";
import { createCiGate } from "./application/ciGate.ts";
import { createDraftReply } from "./application/draftReply.ts";
import { syntheticTs } from "./domain/slackLinks.ts";
import { toolPolicyFor } from "./domain/toolPolicy.ts";
import { currentCommandName } from "./domain/rolePolicy.ts";
import { disabledRoleOf, enforceRolePolicies } from "./application/rolePolicies.ts";
import { catalogueFor, seedRoles } from "./application/roles.ts";
import { readLegacyPolicies } from "./infrastructure/db/rolePolicyRepo.ts";
import { logSourceOrder } from "./domain/investigation.ts";
import { listCommandInfo } from "./application/commands.ts";
import type { ReviewApp } from "./application/commands/shared.ts";
import { createCommandTickets } from "./application/commandTickets.ts";
import { createSlackTickets, slackTicketContext } from "./application/slackTickets.ts";
import { createOwnerTickets, ownerTicketWanted } from "./application/ownerTickets.ts";
import { createNoticeLookup } from "./infrastructure/db/noticeLookup.ts";
import { createSlackProxy } from "./application/slackProxy.ts";
import type { LoopGrant } from "./domain/writeTargets.ts";
import { parseExtraMethods } from "./domain/slackProxy.ts";
import { createSelfPosts } from "./application/selfPosts.ts";
import { createTurnActs } from "./application/turnActs.ts";
import { createExtraWriteGrants } from "./application/extraWriteGrants.ts";
import { scrubSecretEnv } from "./domain/turnEnv.ts";
import { createWorkerTickets } from "./application/workerTickets.ts";
import { createJobFacts } from "./application/jobFacts.ts";
import { createWriterClaims } from "./application/writerClaims.ts";
import { createWriterClaimRepo } from "./infrastructure/db/writerClaimRepo.ts";
import { createWorkerTicketRepo } from "./infrastructure/db/workerTicketRepo.ts";
import { createVerdictStampRepo } from "./infrastructure/db/verdictStampRepo.ts";
import { createWorkerTicketFiles } from "./infrastructure/system/workerTicketFiles.ts";
import { createActivityLog } from "./infrastructure/logger.ts";
import type { CommandLogRepo } from "./infrastructure/db/commandLogRepo.ts";
import type { ToolTraceSink, UsageSink } from "./application/ports.ts";
import { createToolTraceLog } from "./infrastructure/llm/toolTraceLog.ts";
import { createBackgroundAgents, defaultRunner } from "./infrastructure/llm/backgroundAgents.ts";
import { recordedOwners } from "./domain/stuckWork.ts";
import { createStuckWorkProbe } from "./infrastructure/system/stuckWorkProbe.ts";
import { createTurnImageHost } from "./infrastructure/system/turnImageHost.ts";
import { createCoordinator } from "./application/coordinator.ts";
import { createCoordinatorRepo } from "./infrastructure/db/coordinatorRepo.ts";
import { createCoordinatorPrProbe } from "./infrastructure/system/coordinatorPrProbe.ts";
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

/** How often expired worker tickets are ended (files deleted, GitHub tokens revoked). */
const WORKER_TICKET_SWEEP_MS = 5 * 60_000;

const main = async () => {
  const config = loadConfig();
  // Turn clients lead their own process groups, so a bot that died hard (SIGKILL, crash) leaves them running: reap them
  // before anything redelivers their turns, or the same request runs twice.
  const strays = sweepStrayGroups();
  if (strays.length > 0) console.log(`killed ${strays.length} turn process group(s) left by a previous process`);

  // A moved database is filled from its old place once, before anything opens it.
  // With a source configured, a missing one throws rather than start empty.
  adoptDatabase(config.databasePath, config.databaseMigrateFrom, { log: console.log });
  const {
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
  } = buildRepos(config);
  const users = enforceRolePolicies(userStore, roles);
  // What is built after something that already needs it, read through this when it runs (the review wiring sets
  // `autoReview`, `reviewRounds`, `githubApp` and `githubActions`; the watch wiring sets `orcaQuestions`).
  const late: LateBound = {};
  const adapterDeps = () => ({
    store: adapterStore,
    revisions: adapterRevisions,
    clock,
    budget: config.adapterBudget,
  });
  const adapterReader = createAdapterReader(adapterStore, (err) =>
    console.error("[adapter] could not load, serving the last good read:", err),
  );
  // The built-in roles and what each grants: written on the first boot after roles became data (folding in the
  // old deny lists and the note/read floors), and only new permissions after that.
  const roleSeedInput = () => ({
    commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })),
    dbServers: config.dbMcpServers,
    executerDbServers: config.executerDbMcpServers,
    extraMcpServers: (settings.get(SETTING_KEYS.roleMcpServers) ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  });
  seedRoles({ repo: roleRepo, settings, clock: () => Date.now(), legacyPolicies: () => readLegacyPolicies(db), input: roleSeedInput });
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
  // What each turn did that picks its thread back up (a worker started, a jv: question), for the stall guard (bug #110).
  const turnActs = createTurnActs();
  // The one extra post the coordinator approved for a watch-fired turn (`write-target`), held per turn for the proxy.
  const extraGrants = createExtraWriteGrants(() => Date.now());
  const isNotice = createNoticeLookup(db);
  // The persona's mechanical voice rules, fixed before posting (`STYLE_FIX_RULES`; none named: text as written).
  const styleFix = styleFixer(config.styleFix);
  const slackProxy = createSlackProxy({
    tickets: slackTickets,
    styleFix,
    selfPosts,
    turnActs,
    extraGrants,
    briefs,
    ownerSlackId: config.ownerSlackId,
    botToken: config.slackBotToken,
    // A turn may not rewrite an approval notice: its buttons decide things.
    isNotice,
    // The owner's extra methods (`slack-methods`), read per call; the built-in lists stay the floor.
    extraMethods: () => parseExtraMethods(settings.get(SETTING_KEYS.slackExtraMethods)),
    // An owner's chat.update outside the turn's channel is allowed only on a message this id wrote.
    botUserId: () => slackAdmin.botUserId(),
    // A script loop's grant (bug #113) holds only while the loop is active: a cancel mid-run stops its next post.
    loopActive: (id) => loops.get(id)?.state === "active",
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
  // @feature Slack reader | reads a channel's history, a thread, a channel's details or a user with the bot's own access; it joins a public channel it is not in, which people there can see | more: bin/slack-read.sh | off: a private channel needs an invite | find: messages, search, history, thread, private channel, public channel, join, not a member, dm, find channel
  const slackReadScript = join(import.meta.dir, "..", "bin", "slack-read.sh");
  // What the bot looks in before it says it cannot do something (written by bin/gen-reference.ts).
  const featuresPage = join(import.meta.dir, "..", "docs", "reference", "features.md");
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
  // How `watch review` asks whether a PR's review moved (a decision, comments, a dismissal, a new head, a merge).
  const prReviewWait = [process.execPath, join(import.meta.dir, "..", "bin", "pr-review-wait.ts")];
  // How `watch pr` asks whether a PR changed (a CI result, a review, a comment, a push, a merge or close).
  const prWatchWait = [process.execPath, join(import.meta.dir, "..", "bin", "pr-watch-wait.ts")];
  // A watch predicate or loop script runs as the bot (its own environment, authored by an admin),
  // and `watch reply` reads Slack through the same helper a turn uses, so each run gets a read-only
  // Slack ticket for the length of the check.
  // An owner-approved script loop's run carries its loop grant (bug #113): a top-level post into the channels its approval named.
  const scriptSlackEnv = (grant?: LoopGrant) => {
    const token = slackTickets.issue(grant ? { loopGrant: grant } : {});
    return {
      env: {
        JARVIS_SLACK_TICKET: token,
        JARVIS_SLACK_API_URL: `http://127.0.0.1:${config.dashboardPort}/api/slack`,
      },
      done: () => slackTickets.revoke(token),
    };
  };
  const readOnlySlackEnv = () => scriptSlackEnv();
  const watchCheck = createShellCheck(fullCwd, readOnlySlackEnv);
  // The arm-time dry run says it is one (`DRY_RUN_ENV`), so a check with a side effect (`watch review` asks reviewers again)
  // only reads: the real first poll must still see, report and act on what the dry run saw.
  const validateWatchCheck = createCheckValidator(
    createShellCheck(fullCwd, () => {
      const e = readOnlySlackEnv();
      return { env: { ...e.env, [DRY_RUN_ENV]: "1" }, done: e.done };
    }),
    CHECK_TIMEOUT_MS,
    fullCwd,
  );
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
      featuresPage,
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
        ...(bill?.turnKind ? { turnKind: bill.turnKind } : {}),
        ...(bill?.contextMode ? { contextMode: bill.contextMode, contextTokens: contextTokens(u) } : {}),
        ...(bill?.escalated ? { escalated: true } : {}),
      },
      clock(),
    );

  // One file per thread, beside the bot's own logs - what every turn ran, in full.
  const traceLog = createToolTraceLog(join(config.logDir, "threads"), () => new Date(), join(import.meta.dir, ".."));
  // Orca workers a thread starts are linked to it as their launch goes by, so
  // a worker's question can find its way back (the bridge is built below,
  // once there is a turn path to hand questions to: `late.orcaQuestions`).
  const toolTrace: ToolTraceSink = (trace, bill) => {
    const spot = traceLog(trace, bill);
    late.orcaQuestions?.observe(trace, bill);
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
  // What each model alias means today. Its DM goes through `slackAdmin`, built below: a refresh only runs from the timers and the `model` command.
  const catalog = buildModelCatalog({
    config,
    store: modelCatalogRepo,
    clock,
    cwd: sandboxCwd,
    recordUsage,
    tellOwner: (text) => slackAdmin.postDm(config.ownerSlackId, text, SIGNATURES.modelCatalog),
  });
  // Subagent, Orca worker, reviewer and Plan models, read per turn like the role models.
  const agentModels = () => agentModelsOf((kind) => settings.get(modelKey(kind)));
  const publishWorkerModels = createWorkerModelsPublisher(workerHome);
  /** The model variables of a turn, also left where the next Orca worker picks them up. */
  const modelEnv = () => {
    const env = modelEnvOf(agentModels(), catalog);
    publishWorkerModels(env);
    return env;
  };
  modelEnv();
  const turnEnv = async () => {
    const orca = await orcaTerminal?.status();
    return {
      ...orcaTurnEnv(orca),
      ...modelEnv(),
      // Where a turn finds the Slack helper and the bot's local endpoint for it. Paths and a
      // loopback URL, no secret: the credential is the per-turn ticket.
      BOT_SLACK_CALL: slackCallScript,
      // The code-mode MCP CLI (`bun "$BOT_MCP_CLI" call ...`): a big result goes to a file, not the context.
      BOT_MCP_CLI: join(import.meta.dir, "..", "bin", "mcp.ts"),
      JARVIS_SLACK_API_URL: `http://127.0.0.1:${config.dashboardPort}/api/slack`,
      // The servers kept out of Orca workers and the helper the worker-start prompts run first.
      ...workerMcpEnv(config.workerMcpDeny, workerMcpTrimScript, workerHome, config.workerRoleMcpDeny),
      // The one way a turn starts the Orca app: with no turn environment, so no worker inherits this turn's tickets.
      [ORCA_LAUNCH_ENV]: join(import.meta.dir, "..", "bin", "orca-clean-launch.sh"),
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
    () => builtinAgentOverrides(resolvedAgentModels(agentModels(), catalog)),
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
    // The dashboard's Model card, read once per run so a save needs no restart.
    () => defaultModelOf(settings),
    { resolve: catalog.resolve, fallback: catalog.fallback, onRefused: (line) => console.error(`[models] ${line}`) },
  );
  console.log(`[llm] ${profile().name}'s brain: ${modelLabel(config, defaultModelOf(settings), catalog.resolve)}`);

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
  let slackApp: SlackIntake | undefined;
  const runs = createRunRegistry();
  const system = createSystemWiring({ config, runs, slackApp: () => slackApp });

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
      journeyStatus: (id) => journeys.get(id)?.status,
      owners: config.githubApp.allowedOwners,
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
    enabled: () => !drain.draining(),
    staleJourneyMs: config.coordinator.staleJourneyMs,
    repingMs: config.coordinator.prodRepingMs,
    prefix: config.commandPrefix,
    scheduled: config.coordinator.intervalMs > 0,
    selfFix: config.selfFixEnabled,
    // `write-target`: what Slack shows of a channel, and where an approved extra post is held for the proxy.
    channelFacts: async (id) => (await slackAdmin.conversationInfo?.(id)) ?? undefined,
    extraGrants,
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
    botInfo: () => ({ botName: profile().name, model: modelLabel(config, defaultModelOf(settings), catalog.resolve) }),
    commandLog,
    usage,
    contextWarnTokens: config.contextWarnTokens,
    turnRouting: config.turnRouting,
    styleFix,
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
    turnActs,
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
      resolve: async (run, decision, by) => void (await late.autoReview?.resolve(run, decision, by)),
      log: (msg) => console.error(`[review] ${msg}`),
    },
    loops,
    loopApproval,
    loopMaxPerUser: config.loopMaxPerUser,
    learningApproval,
    slackWaitScript,
    // the bot's user id and bot id, comma separated: either one marks a post as its own
    botUserId: async () => {
      const ids = [await slackAdmin.botUserId(), await slackAdmin.botId?.()].filter(Boolean);
      return ids.length ? ids.join(",") : undefined;
    },
    orcaWorkerWait,
    prReviewWait,
    prWatchWait,
    validateCheck: validateWatchCheck,
    workerTickets,
    roleTickets: config.githubApp?.mergeGate.roleTickets === true,
    workerUsage: {
      measure: (id) => measureWorker(id, { orca: createOrcaCli("orca", WORKER_USAGE_ORCA_TIMEOUT_MS), prices: catalog.prices() }),
      dispatchesOf: async (runId) =>
        runDispatches((await createOrcaCli()(["orchestration", "task-list", "--run", runId, "--json"])).stdout),
      repo: workerUsageRepo,
      prices: catalog.prices,
    },
    modelCatalog: catalog,
    macUiScript,
    agentDesktop,
    desktopScript,
    // Re-run a dead turn, or nudge a quiet thread, from `mindful`. It goes
    // through the ordinary respond path on purpose: same queue, same session,
    // same role checks - a retry that took a shortcut would not be a retry of
    // the thing that failed.
    runTurn: createTurnRunner({
      respond: (inbound, sink) => respond(deps, inbound, sink),
      post: (...args) => slackAdmin.post(...args),
      clock,
      loopModel: () => agentModels().loop,
      // The status message and Slack's stop button for a turn nobody typed (a watch, tell, a worker question, a nudge).
      turnStatus: createBotTurnStatus({
        // The same narrow view of the Web API the Slack app hands its handler (`app.ts` casts `app.client` the same way).
        client: slackWeb as unknown as TurnStatusClient,
        runs,
        statusMessages,
        labels: () => profile().thinkingLabels,
        streamUpdates: config.slackStreamUpdates,
        log: activity.line,
      }),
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
    featuresPage,
    writeGuides,
    fileScript,
    grafanaGetScript,
    slackReadScript,
    slackCallScript,
    artifactScript,
    restartScript,
    repoPath,
    selfPrAccounts: config.selfPrAccounts,
    reviewRounds: { reviewed: (r) => late.reviewRounds?.reviewed(r), maxRounds: () => config.reviewRoundsMax },
    noTools: noTools(config.dbMcpServers),
    draft,
    toolPolicy,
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
  // Exit, and let launchd bring us back (`requestRestart`), and the drain state a restart sets: see `restartDrain.ts`.
  const drain = createRestartDrain({ config, activity, runs, commandTickets, slackApp: () => slackApp });
  const { requestRestart, onDbError, tickFailed } = drain;
  deps.draining = () => drain.draining();

  // Contained turns run on an image with the host's claude version, unless the operator pinned one. Built before the
  // dashboard wiring, which brings the sandbox up: the image the last switch left must be in place by then.
  const turnImage =
    config.turnSandbox.mode === "container" && !config.turnSandbox.imagePinned
      ? createTurnImageUpdater({
          clock,
          load: () => settings.get(SETTING_KEYS.turnImage),
          save: (json) => settings.set(SETTING_KEYS.turnImage, json),
          host: createTurnImageHost({ bin: config.turnSandbox.bin, root: join(import.meta.dir, "..") }),
          cliVersion: cliVersionOf(config.claudeBin),
          useImage: containerRuntimeFor(config).useImage,
          modelsStale: catalog.invalidate,
          refreshModels: () => catalog.tick().finally(modelEnv),
          isDraining: () => drain.draining(),
          tellOwner: async (text) => !!(await slackAdmin.postDm(config.ownerSlackId, text, SIGNATURES.turnImage)),
          log: (line) => console.error(`[turn-image] ${line}`),
        })
      : undefined;

  const { dashboard } = createDashboardWiring({
    config,
    clock,
    db,
    activity,
    settings,
    modelCatalog: catalog,
    profile,
    slackAdmin,
    userStore,
    users,
    roles,
    roleRepo,
    messages,
    briefs,
    threadSessions,
    learnings,
    learningApproval,
    kitViews,
    usage,
    commandLog,
    adapterStore,
    adapterRevisions,
    adapterDeps,
    commandTickets,
    workerTickets,
    ownerTickets,
    slackProxy,
    orcaTerminal,
    uiAccess,
    draft,
    deps,
    requestRestart,
    isDraining: () => drain.draining(),
    slackApp: () => slackApp,
    late,
  });


  // With a gateway, Slack traffic arrives through its inbox and the socket is
  // not ours to open - a restart here then costs a short wait, not lost messages.
  // The one drain notice in the log channel, edited as more threads wait.
  // The log channel (#jarvis_logs): restart notice, voice drift, stop presses.
  const logChannel = (): string => config.drainNoticeChannel ?? "";
  let drainPost: { channel: string; ts: string } | undefined;
  let drainPosting: Promise<void> = Promise.resolve();
  const inbox = config.slackTransport === "inbox" ? openInbox(config.inboxDatabasePath, config.inboxUpkeep) : undefined;
  const slack = createSlackApp(
    {
      inbox: inbox
        ? createInboxReceiver({
            inbox,
            acceptedBotIds: config.acceptedBotIds,
            maintainEveryMs: config.inboxUpkeep.maintainEveryMs,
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
                      reason: drain.reason(),
                      running: runs.all().length,
                      deadlineMs: drain.deadlineMs(),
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
      rendererV2: config.rendererV2,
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
  // Background work a turn started dies with the CLI (stopped
  // CLAUDE_RESULT_GRACE_MS after the answer, a minute by default) or with this
  // process (restart, crash). Either way the thread is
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

  const { watcher, jobEngine, orcaQuestionRepo, orcaBridge, reminderSender, loopRunner } = createWatchWiring({
    config,
    clock,
    prices: catalog.prices,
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
    ...(config.coordinator.enabled ? { dayHome: coordinator.dayHome } : {}),
    onDbError,
    tickFailed,
    late,
  });
  const { reviewInbox, webhookServer } = createGithubWiring({
    config,
    clock,
    db,
    settings,
    slackAdmin,
    users,
    roles,
    reviewRuns,
    verdictStamps,
    commandLog,
    commandTickets,
    workerTickets,
    github,
    reviewApp,
    appCreds,
    appClient,
    githubCommentScript,
    deps,
    isDraining: () => drain.draining(),
    onDbError,
    late,
  });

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
  startTimers({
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
    // The hourly look: a refresh when one is due, and the worker models file brought up to date after it.
    modelCatalogTick: () => catalog.tick().finally(modelEnv),
    ...(turnImage ? { turnImageTick: turnImage.tick } : {}),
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
    reapOrcaTimeoutMs: WORKER_USAGE_ORCA_TIMEOUT_MS,
    isDraining: () => drain.draining(),
    tickFailed,
    late,
  });
};

main().catch((err) => {
  console.error("the bot failed to start:", err);
  process.exit(1);
});
