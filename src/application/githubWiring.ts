import type { AppConfig } from "../config/env.ts";
import { SIGNATURES } from "../domain/messageFooter.ts";
import { isSilenceNote } from "../domain/silence.ts";
import { syntheticTs } from "../domain/slackLinks.ts";
import { recordPrThread } from "../domain/stuckWork.ts";
import { DEFAULT_ROUND_LIMITS } from "../domain/reviewRounds.ts";
import { SETTING_KEYS, type SettingsRepo } from "../infrastructure/db/settingsRepo.ts";
import { createGithubAppRepo } from "../infrastructure/db/githubAppRepo.ts";
import { createReviewRoundRepo } from "../infrastructure/db/reviewRoundRepo.ts";
import { createGhReviewRequests } from "../infrastructure/github/reviewRequests.ts";
import { webhookSecretOf, type loadGithubAppCredentials } from "../infrastructure/github/appCredentials.ts";
import { startWebhookServer } from "../infrastructure/github/webhookServer.ts";
import { createAutoReview } from "./autoReview.ts";
import { redeemStanding } from "./commandTickets.ts";
import { startReview } from "./commands.ts";
import { createGithubApp } from "./githubApp.ts";
import { createGithubActions } from "./githubAppActions.ts";
import { respond, type RespondDeps } from "./respond.ts";
import { createReviewInbox } from "./reviewInbox.ts";
import { createReviewRounds } from "./reviewRounds.ts";
import type { LateBound } from "./lateBound.ts";
import type { ReviewApp } from "./commands/shared.ts";
import type { GitHubPort } from "./github.ts";
import type { createCommandTickets } from "./commandTickets.ts";
import type { createWorkerTickets } from "./workerTickets.ts";
import type { createGithubAppClient } from "../infrastructure/github/appClient.ts";
import type { createSlackAdmin } from "../infrastructure/slack/adminClient.ts";
import type { openDatabase } from "../infrastructure/db/client.ts";
import type { UserRepo } from "../infrastructure/db/userRepo.ts";
import type { createRoleRepo } from "../infrastructure/db/roleRepo.ts";
import type { createReviewRunRepo } from "../infrastructure/db/reviewRunRepo.ts";
import type { createVerdictStampRepo } from "../infrastructure/db/verdictStampRepo.ts";
import type { CommandLogRepo } from "../infrastructure/db/commandLogRepo.ts";

export type GithubWiringDeps = {
  config: AppConfig;
  clock: () => number;
  db: ReturnType<typeof openDatabase>;
  settings: SettingsRepo;
  slackAdmin: ReturnType<typeof createSlackAdmin>;
  users: UserRepo;
  roles: ReturnType<typeof createRoleRepo>["book"];
  reviewRuns: ReturnType<typeof createReviewRunRepo>;
  verdictStamps: ReturnType<typeof createVerdictStampRepo>;
  commandLog: CommandLogRepo;
  commandTickets: ReturnType<typeof createCommandTickets>;
  workerTickets: ReturnType<typeof createWorkerTickets>;
  /** The host's own `gh`, and the GitHub App as a second voice for a review, with the app's credentials and client. */
  github: GitHubPort;
  reviewApp: ReviewApp | undefined;
  appCreds: ReturnType<typeof loadGithubAppCredentials>;
  appClient: ReturnType<typeof createGithubAppClient> | undefined;
  githubCommentScript: string;
  deps: RespondDeps;
  isDraining: () => boolean;
  onDbError: (e: unknown) => void;
  /** `autoReview`, `reviewRounds`, `githubApp` and `githubActions` are set here, as each is built. */
  late: LateBound;
};

/**
 * The reviews that start by themselves (auto review, review rounds, the review inbox) and the GitHub App
 * (webhook server, actions, worker-ticket revocation). Recovers what the last process left half done.
 */
export const createGithubWiring = ({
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
  isDraining,
  onDbError,
  late,
}: GithubWiringDeps) => {
  // Reviews that start by themselves: a request on GitHub (to the app, or to the
  // host's own account) opens the PR's one thread in the inbox channel and runs
  // the quick review in it on the bot's own login. See
  // application/autoReview.ts.
  const ghRequests = createGhReviewRequests();
  const reviewChannel = (): string =>
    settings.get(SETTING_KEYS.reviewInboxChannel)?.trim() || settings.get(SETTING_KEYS.githubAppChannel)?.trim() || "";
  const autoReview = createAutoReview({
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
  late.autoReview = autoReview;
  // A PR that had a review is followed: a push gets the next round by itself, in the same thread.
  const reviewRounds = createReviewRounds({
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
  late.reviewRounds = reviewRounds;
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
      draining: isDraining,
      log: (msg) => console.error(`[github-app] ${msg}`),
    });
    late.githubApp = app;
    late.githubActions = createGithubActions({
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
      late.githubActions?.endWorker(id).catch((e: unknown) => console.error(`[worker-ticket] could not revoke the GitHub token of ${id}: ${String(e)}`));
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
  return { reviewInbox, webhookServer };
};
