import type { ModelCatalog } from "./modelCatalog.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { modelLabel, type AppConfig } from "../config/env.ts";
import { SIGNATURES } from "../domain/messageFooter.ts";
import { containerRuntimeFor } from "../infrastructure/llm/buildLlm.ts";
import { createExecRunner } from "../infrastructure/system/execProxyRunner.ts";
import { describeDashboardSecret, loadDashboardSecret } from "../infrastructure/dashboard/secret.ts";
import { createDashboard } from "../infrastructure/dashboard/server.ts";
import { createStatsRepo } from "../infrastructure/db/statsRepo.ts";
import { adapterStatus, editAdapterFile, revertAdapter } from "./adapterMemory.ts";
import { bridgeUser, peekStanding, refusalMessage } from "./commandTickets.ts";
import { dispatchCommand, isQuietCommand } from "./commands.ts";
import { createExecProxy } from "./execProxy.ts";
import { runForBrain } from "./brainRun.ts";
import type { LateBound } from "./lateBound.ts";
import type { RespondDeps } from "./respond.ts";
import type { createCommandTickets } from "./commandTickets.ts";
import type { createWorkerTickets } from "./workerTickets.ts";
import type { createOrcaTerminal } from "../infrastructure/system/orcaTerminal.ts";
import type { createUiAccessProbe } from "../infrastructure/system/uiAccessProbe.ts";
import type { createSlackAdmin } from "../infrastructure/slack/adminClient.ts";
import type { openDatabase } from "../infrastructure/db/client.ts";
import type { createUserRepo, UserRepo } from "../infrastructure/db/userRepo.ts";
import type { createRoleRepo } from "../infrastructure/db/roleRepo.ts";
import type { createMessageRepo } from "../infrastructure/db/messageRepo.ts";
import type { createThreadBriefRepo } from "../infrastructure/db/threadBriefRepo.ts";
import type { createThreadSessionRepo } from "../infrastructure/db/threadSessionRepo.ts";
import type { createLearningsRepo } from "../infrastructure/db/learningsRepo.ts";
import type { createKitViewRepo } from "../infrastructure/db/kitViewRepo.ts";
import type { createAdapterStore } from "../infrastructure/adapter/adapterStore.ts";
import type { createAdapterRevisionRepo } from "../infrastructure/db/adapterRevisionRepo.ts";
import type { createUsageRepo } from "../infrastructure/db/usageRepo.ts";
import type { CommandLogRepo } from "../infrastructure/db/commandLogRepo.ts";
import { modelKey, type SettingsRepo } from "../infrastructure/db/settingsRepo.ts";
import { defaultModelOf } from "./taskTuning.ts";
import type { createActivityLog } from "../infrastructure/logger.ts";
import type { createSlackProxy } from "./slackProxy.ts";
import type { createOwnerTickets } from "./ownerTickets.ts";
import type { createDraftReply } from "./draftReply.ts";
import type { loadBotProfile } from "./botProfile.ts";
import type { LearningApprovalDeps } from "./learningApproval.ts";
import type { SlackIntake } from "./restartDrain.ts";

/** How long a triggered command may run before the caller is released. Long enough that a quick command still answers inline, short enough that a slow one never outlives the chat turn waiting on it. */
const RUN_HANDOFF_MS = 20_000;

/** The checkout this file runs from (`src/application/` is two levels down), where `web/dist` lives. */
const REPO_ROOT = join(import.meta.dir, "..", "..");

export type DashboardWiringDeps = {
  config: AppConfig;
  clock: () => number;
  db: ReturnType<typeof openDatabase>;
  activity: ReturnType<typeof createActivityLog>;
  settings: SettingsRepo;
  modelCatalog: ModelCatalog;
  profile: () => ReturnType<typeof loadBotProfile>;
  slackAdmin: ReturnType<typeof createSlackAdmin>;
  /** The raw user store: the dashboard alone gets it, the bot reads `users`. */
  userStore: ReturnType<typeof createUserRepo>;
  users: UserRepo;
  roles: ReturnType<typeof createRoleRepo>["book"];
  roleRepo: ReturnType<typeof createRoleRepo>;
  messages: ReturnType<typeof createMessageRepo>;
  briefs: ReturnType<typeof createThreadBriefRepo>;
  threadSessions: ReturnType<typeof createThreadSessionRepo>;
  learnings: ReturnType<typeof createLearningsRepo>;
  learningApproval: LearningApprovalDeps;
  kitViews: ReturnType<typeof createKitViewRepo>;
  usage: ReturnType<typeof createUsageRepo>;
  commandLog: CommandLogRepo;
  adapterStore: ReturnType<typeof createAdapterStore>;
  adapterRevisions: ReturnType<typeof createAdapterRevisionRepo>;
  adapterDeps: () => Parameters<typeof adapterStatus>[0];
  commandTickets: ReturnType<typeof createCommandTickets>;
  workerTickets: ReturnType<typeof createWorkerTickets>;
  ownerTickets: ReturnType<typeof createOwnerTickets>;
  slackProxy: ReturnType<typeof createSlackProxy>;
  orcaTerminal: ReturnType<typeof createOrcaTerminal> | undefined;
  uiAccess: ReturnType<typeof createUiAccessProbe>;
  draft: ReturnType<typeof createDraftReply>;
  deps: RespondDeps;
  /** The restart and the drain flag of `restartDrain.ts`. */
  requestRestart: (reason: string) => void;
  isDraining: () => boolean;
  /** Read through a getter: the Slack app is built after this server, and a bot that cannot hear Slack is down however well /health answers. */
  slackApp: () => Pick<SlackIntake, "health"> | undefined;
  /** The GitHub App is wired later; the dashboard reaches it through `late.githubApp` / `late.githubActions`. */
  late: LateBound;
};

/**
 * The dashboard server and what stands behind its ticket routes: the exec proxy of sandboxed callers, the
 * container sandbox bring-up, the secret every admin endpoint stands on. Starts the server.
 */
export const createDashboardWiring = ({
  config,
  clock,
  db,
  activity,
  settings,
  modelCatalog,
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
  isDraining,
  slackApp,
  late,
}: DashboardWiringDeps) => {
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
  // Every admin endpoint stands on this file; without it they refuse (fail closed) and the boot log says why.
  const dashboardSecret = loadDashboardSecret(config.dashboardSecretPath);
  console.log(describeDashboardSecret(dashboardSecret, config.dashboardSecretPath));
  const dashboard = createDashboard(
    {
      ...(dashboardSecret.ok ? { secret: dashboardSecret.secret } : {}),
      port: config.dashboardPort,
      ownerSlackId: config.ownerSlackId,
      // Read per request: a Model card save shows in the header without a restart.
      model: () => modelLabel(config, defaultModelOf(settings), modelCatalog.resolve),
      commandPrefix: config.commandPrefix,
      slashCommand: config.slashCommand,
      distDir: join(REPO_ROOT, "web", "dist"),
      allowedOrigins: config.dashboardAllowedOrigins,
    },
    {
      // Read through a getter: the Slack app is built after this server, and a
      // bot that cannot hear Slack is down however well /health answers.
      slackHealth: () => slackApp()?.health(),
      draining: isDraining,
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
      model: {
        provider: config.llmProvider,
        envDefault: config.llmProvider === "claude-cli" ? config.claudeModel : config.anthropicModel,
        // The same picks as `modelsForRoles` in index.ts: a role's own setting, else `CLAUDE_MODEL_PAL` for pal.
        rolePins: () =>
          roles.list().flatMap((r) => {
            const model = settings.get(modelKey(r.name))?.trim() || (r.seed === "pal" ? config.claudeModelPal : "");
            return model ? [{ role: r.name, model }] : [];
          }),
        known: modelCatalog.known,
        catalog: () => {
          const { okAt, error } = modelCatalog.state();
          return modelCatalog.enabled ? { okAt, error } : null;
        },
      },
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
          // The ticket itself rides along with a watch's grant: it is the `turn` of that turn's Slack tickets, so `write-target` can key its one extra post to it.
          ...(ctx.watch ? { firedByWatch: true, ...(ctx.watchGrant ? { watchGrant: ctx.watchGrant, turnKey: ticket } : {}) } : {}),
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
        const { githubApp } = late;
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
        const { githubActions } = late;
        if (!githubActions) throw new Error("the GitHub App is not configured");
        return { ...(await githubActions.run(req)) };
      },
      execProxy: async (req) => (execProxy ? execProxy.handle(req) : { ok: false as const, status: 503, error: "the sandbox proxy is off (SEATBELT=off)" }),
      slackProxy,
      ownerTickets,
    },
  );
  dashboard.start();
  return { dashboard };
};
