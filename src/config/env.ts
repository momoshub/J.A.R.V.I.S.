/**
 * Environment configuration - parsed and validated once at boot.
 *
 * Fails fast with a readable message if something required is missing, so the bot
 * never limps along half-configured.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { expandHome } from "../domain/dbPath.ts";
import { operatorDefaults, type ModelDefaults } from "../domain/modelCatalog.ts";
import { parseAllowedOwners } from "../domain/githubApp.ts";
import { parseThinkingLabels } from "../domain/thinkingLabels.ts";
import { DEFAULT_TURN_IMAGE } from "../domain/turnImage.ts";
import { DEFAULT_REQUIRED_CHECKS, parseGateList } from "../domain/mergeGate.ts";
import {
  DEFAULT_MAX_NUDGES,
  DEFAULT_MIN_AGE_MS,
  DEFAULT_SWEEP_INTERVAL_MS,
  DEFAULT_WINDOW_MS,
} from "../domain/stalePromise.ts";
import {
  coordinatorName,
  COORDINATOR_LANGS,
  DEFAULT_COORDINATOR_NAME,
  DEFAULT_LANG,
  type CoordinatorLang,
  DEFAULT_INTERVAL_MS,
  DEFAULT_OFFSET_MIN,
  DEFAULT_PROD_REPING_MS,
  DEFAULT_QUIET_END_HOUR,
  DEFAULT_QUIET_START_HOUR,
  DEFAULT_STALE_JOURNEY_MS,
} from "../domain/coordinator.ts";
import { DEFAULT_REAP_IDLE_MS, DEFAULT_REAP_INTERVAL_MS } from "../domain/idleWorkers.ts";
import { DEFAULT_REVIEW_IDLE_DAYS, DEFAULT_REVIEW_ROUNDS } from "../domain/reviewRounds.ts";
import { DEFAULT_CONTEXT_WARN_TOKENS } from "../domain/contextSize.ts";
import {
  DEFAULT_FRESH_RECENT,
  DEFAULT_SESSION_BUDGET_TOKENS,
  DEFAULT_TURN_ROUTES,
  parseTurnRoutes,
  type TurnRouting,
} from "../domain/turnRouting.ts";
import { parseSelfPrAccounts, RESTART_TURN_BUDGET_MS, type SelfPrAccounts } from "../domain/selfUpdate.ts";
import { parseDenyList } from "../domain/workerMcp.ts";
import { FIXABLE_RULES, parseStyleFixRules, type FixableRule } from "../domain/styleFix.ts";

/** Where the GitHub App's credentials live by default: outside the repo, never in `.env`. */
export const GITHUB_APP_DIR = join(homedir(), ".config", "jarvis", "github-app");

/** Where a worker ticket's token file is written (mode 0600 in a 0700 dir), next to the app's credentials. */
export const WORKER_TICKET_DIR = join(homedir(), ".config", "jarvis", "worker-tickets");

/** `a, b,,c` -> `["a", "b", "c"]`; unset is empty. */
const parseList = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** The on/off flags that are on unless set to `off` (any case, trimmed), read like the inner child's setting. */
export const isOff = (v: string | undefined): boolean => v?.trim().toLowerCase() === "off";

const boolFromString = (def: boolean) =>
  z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? def : v === "true"));

/** The env schema; exported so `bin/gen-reference.ts` can list every key with its default (docs/reference/env.md). */
export const envSchema = z
  .object({
    // The Slack bot token (xoxb-...): the bot's own Web API identity.
    SLACK_BOT_TOKEN: z.string().min(1, "SLACK_BOT_TOKEN is required"),
    // The Slack app-level token (xapp-..., connections:write) that opens Socket Mode.
    SLACK_APP_TOKEN: z.string().min(1, "SLACK_APP_TOKEN is required"),
    // Stream replies live via chat.startStream; tool calls are listed in a separate status message (deleted when the turn ends, kept collapsed if a step failed).
    SLACK_STREAM_UPDATES: boolFromString(true),
    // Where Slack traffic comes from. `socket` opens Socket Mode in this
    // process; `inbox` reads what the separate gateway (src/gateway.ts) wrote,
    // so a restart of the bot never drops the connection.
    SLACK_TRANSPORT: z.enum(["socket", "inbox"]).default("socket"),
    // The gateway's queue. Its own file: two processes write it. Keep it OUTSIDE
    // the git checkout like the databases (`~/` works), e.g. ~/.jarvis/data/inbox.db.
    INBOX_DATABASE_PATH: z.string().default("data/inbox.db"),
    // Inbox upkeep, run by the bot (never the gateway): finished rows are deleted
    // this many hours after they finished (pending and running rows never are),
    // then at most INBOX_VACUUM_PAGES free pages go back to the filesystem per
    // pass, and the WAL gets a passive checkpoint. A file made before this switches
    // to incremental vacuum with ONE full VACUUM, only once its live data is under
    // INBOX_VACUUM_CONVERT_MAX_MB, so that VACUUM stays short.
    INBOX_KEEP_FINISHED_HOURS: z.coerce.number().positive().default(48),
    // Minutes between two inbox upkeep passes (see the comment above INBOX_KEEP_FINISHED_HOURS).
    INBOX_MAINTAIN_EVERY_MIN: z.coerce.number().positive().default(60),
    // Most free pages one upkeep pass gives back to the filesystem (incremental vacuum).
    INBOX_VACUUM_PAGES: z.coerce.number().int().positive().max(1_000_000).default(2048),
    // Live-data size (MB) under which an old inbox file gets its one full VACUUM to switch to incremental vacuum.
    INBOX_VACUUM_CONVERT_MAX_MB: z.coerce.number().int().min(0).max(4096).default(64),

    // Bot identity defaults. These only bootstrap a fresh database; once set, the
    // dashboard-managed DB settings take precedence, so the code stays generic.
    BOT_NAME: z.string().default("Assistant"),
    // Labels for the status message header, separated by "|" (the dashboard list wins once saved). Unset: the built-in list.
    BOT_THINKING_LABEL: z.string().optional(),

    // Command interfaces. COMMAND_PREFIX is the message trigger (e.g. "//bot" or
    // "X/jarvis"); SLASH_COMMAND is the Slack slash command registered in the app.
    COMMAND_PREFIX: z.string().default("//bot"),
    // The Slack slash command registered in the app.
    SLASH_COMMAND: z.string().default("/bot"),

    // Which brain powers the bot: the local Claude Code CLI (default) or the API.
    LLM_PROVIDER: z.enum(["claude-cli", "anthropic"]).default("claude-cli"),

    // claude-cli provider
    CLAUDE_BIN: z.string().default("claude"),
    // The default main chat model. The dashboard's Model card overrides it live (setting `default_model`, no restart);
    // a role, channel or task model still wins, and a task can pin its own model and `--effort` on the Tasks page (`domain/taskTuning.ts`).
    CLAUDE_MODEL: z.string().default("opus"),
    // The model catalog (`application/modelCatalog.ts`): an alias (`opus`) follows the newest model of its family, found on Anthropic's public
    // docs and run once before it is used. `off`: aliases mean what the installed claude CLI says. claude-cli only.
    MODEL_CATALOG: z.enum(["on", "off"]).default("on"),
    // How often it looks, in hours (1 to 720). A blank line is the default.
    MODEL_CATALOG_REFRESH_HOURS: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.coerce.number().int().min(1).max(720).default(24)),
    // Ordinary chat for the lowest role does not need the expensive model.
    CLAUDE_MODEL_PAL: z.string().default("haiku"),
    // Context size at which a turn's session auto-compacts (default 200k, lower than the CLI's own ~370k on the 1M-context model: every turn re-reads
    // the whole session from the prompt cache, so a shorter session is cheaper per turn). The CLI has no "compact at N tokens" knob, only a
    // window (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`), and it compacts 13k tokens below it, so the bot passes N + 13000
    // (never above the model's own window). 0 leaves the CLI default.
    // a blank line in .env (`CLAUDE_AUTOCOMPACT_TOKENS=`) is the default, not 0 (z.coerce turns "" into 0)
    CLAUDE_AUTOCOMPACT_TOKENS: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.coerce.number().int().min(0).max(1_000_000).default(200_000)),
    // Default for a CLI call that carries no role policy; a turn always has one, and only the owner's turn skips permissions (every other role runs dontAsk with an allow-list).
    CLAUDE_SKIP_PERMISSIONS: boolFromString(true),
    // Allow-list of every role but the owner (comma list). Empty: the built-in read-only default.
    SANDBOX_TOOLS: z.string().optional(),
    // Working directory the CLI runs in. Unset: a neutral folder outside this repo, so the bot never treats its own source as the job.
    CLAUDE_CWD: z.string().optional(),
    // Hard timeout of one reply (ms).
    CLAUDE_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
    // How long the CLI may live on after the model ended its turn before the turn settles without it (bug #62).
    CLAUDE_RESULT_GRACE_MS: z.coerce.number().int().positive().default(60_000),
    // Orca worktree (selector) the bot opens its own terminal in, the sender its
    // turns orchestrate from. Orca must know the folder (`orca repo list`).
    // Blank is `path:~/Workspaces`, `off` turns it off.
    ORCA_TERMINAL_WORKTREE: z.string().optional(),

    // anthropic provider
    ANTHROPIC_API_KEY: z.string().optional(),
    // Model of the anthropic provider (LLM_PROVIDER=anthropic).
    ANTHROPIC_MODEL: z.string().default("claude-opus-4-8"),

    // The Slack user id of the owner: the one role that is code, not data.
    OWNER_SLACK_ID: z.string().min(1, "OWNER_SLACK_ID is required"),
    // Loopback port of the admin dashboard and its JSON API.
    DASHBOARD_PORT: z.coerce.number().int().positive().default(2001),
    // Extra browser origins allowed to POST to the dashboard (comma separated),
    // for when you reach it through a proxy/tunnel/port-forward. Loopback origins
    // are always allowed.
    DASHBOARD_ALLOWED_ORIGINS: z.string().optional(),
    // The shared secret every admin dashboard endpoint demands as `Authorization: Bearer <secret>`.
    // The bot makes the file (0600) on first boot; the restart helper and `bin/dashboard-open.sh`
    // read it on the host. Keep it under ~/.config/jarvis, which the seatbelt profile denies to a
    // sandboxed process (a path elsewhere is denied too, rendered from .env by bin/sandboxed.sh).
    // Absolute (or `~/`): a relative path would mean a different file to the bot, the sandbox wrapper and the helpers.
    DASHBOARD_SECRET_PATH: z
      .string()
      .refine((v) => v.trim().startsWith("/") || v.trim().startsWith("~/"), "DASHBOARD_SECRET_PATH must be absolute or start with ~/")
      .default(join(homedir(), ".config", "jarvis", "dashboard-secret")),
    // The live database. Keep it OUTSIDE the git checkout (`~/` works).
    DATABASE_PATH: z.string().default("data/bot.db"),
    // One-time move: when DATABASE_PATH does not exist yet and this file does,
    // the first boot fills it with a consistent snapshot of this one. The old
    // file is only read, never changed or deleted. Unset: no migration.
    DATABASE_MIGRATE_FROM: z.string().optional(),
    // Where the memory adapter is mirrored on disk. The adapter itself lives in
    // the database (`adapter_files`); this directory is re-rendered from it on
    // every write so skills and their scripts can be read by path. Never edit
    // it - use `adapter export` / `adapter import`.
    ADAPTER_PATH: z.string().default("data/adapter-mirror"),
    // Bytes of the adapter that may load into EVERY prompt. A refine pass must
    // come in under it; teaching may exceed it and says so.
    ADAPTER_BUDGET: z.coerce.number().int().positive().default(8000),
    // Commands one chat turn may trigger through the run helper. A runaway
    // guard, not a rate limit: it has to be high enough that ordinary bulk
    // work (deleting a thread's messages, reacting to a batch) finishes, or it
    // becomes pressure to work around the audited path.
    COMMAND_TICKET_USES: z.coerce.number().int().positive().default(50),
    // Live loops (`loop`, pending script loops included) one person may hold.
    // The owner (OWNER_SLACK_ID) has no cap; everyone else stops at this many.
    LOOP_MAX_PER_USER: z.coerce.number().int().min(1).max(1000).default(10),
    // Folder for the activity/error logs (one JSON line per event).
    LOG_DIR: z.string().default("logs"),
    // Set by the release supervisor (bin/jarvis-release.sh launch), never by hand:
    // the bot then runs from an immutable per-commit folder, and these name the
    // checkout the self-fix flow works on and the folder that holds the releases.
    // Unset (the plain `bun run src/index.ts`): the checkout it runs from.
    JARVIS_SOURCE_REPO: z.string().optional(),
    // The folder that holds the per-commit releases (see JARVIS_SOURCE_REPO above).
    JARVIS_RELEASES_DIR: z.string().optional(),
    // Channel that gets the one restart notice listing the waiting threads.
    // Unset: nobody is told. Also the inner child's voice-drift log channel
    // unless the `inner_child_drift_channel` setting names another.
    DRAIN_NOTICE_CHANNEL: z.string().optional(),
    // While a restart waits, new messages still run, but each turn on this
    // budget (ms). Past it the thread is told to hold on and the turn is cut,
    // then picked up again by the next process on the same session.
    RESTART_TURN_BUDGET_MS: z.coerce.number().int().positive().default(RESTART_TURN_BUDGET_MS),
    // Prompt tokens per API call past which a thread's reply suggests a fresh thread or a compaction
    // (every call re-reads the whole session context). 0 = never.
    CONTEXT_WARN_TOKENS: z.coerce.number().int().nonnegative().default(DEFAULT_CONTEXT_WARN_TOKENS),
    // on: the owner's message into a thread where the owner's turn is running stops that turn and resumes it with the message. off: the message queues behind it.
    OWNER_INTERRUPT: z.enum(["on", "off"]).default("on"),
    // The durable job engine (issue #261, step 1). off (the default): `watch worker` rows are polled by their shell check,
    // exactly as before. on: the engine adopts them, looks at each worker once per dispatch in-process, follows a hand-on to
    // a follow-up dispatch, and hands the thread its turn through the watcher's own path. Switchable either way mid-wait.
    JOB_ENGINE: z.enum(["on", "off"]).default("off"),
    // Turn routing by kind (domain/turnRouting.ts). off (the default): every turn resumes its thread's session on the
    // role's model, as before, and the other TURN_* keys are read but change nothing. on: the kinds in TURN_ROUTES run
    // on their model and context (a hand-back on a small fresh context, re-run on the full session when it says
    // ESCALATE), and a thread session past TURN_SESSION_BUDGET_TOKENS per call is rotated at the next turn's start.
    TURN_ROUTING: z.enum(["on", "off"]).default("off"),
    // The single reply renderer (issue #265, step 1). off (the default): a chat turn's closing reply and its live stream
    // behave exactly as before. on: one renderer (domain/replyRender.ts) decides post or edit, splits every message to
    // fit Slack's limits, stops calling a stream Slack closed or that was deleted, and carries on in a fresh message
    // after Slack closed the stream unless the turn was stopped.
    RENDERER_V2: z.enum(["on", "off"]).default("off"),
    // kind=model:context[:recent], comma separated. Kinds: watch, orca, tell, nudge, background. context: resume|fresh;
    // an empty model keeps the turn's own; recent (fresh only) overrides TURN_FRESH_RECENT for that kind.
    TURN_ROUTES: z
      .string()
      .default(DEFAULT_TURN_ROUTES)
      .superRefine((v, ctx) => {
        try {
          parseTurnRoutes(v);
        } catch (e) {
          ctx.addIssue({ code: "custom", message: e instanceof Error ? e.message : String(e) });
        }
      }),
    // Thread messages a fresh turn sees (the hand-back included).
    TURN_FRESH_RECENT: z.coerce.number().int().min(1).max(50).default(DEFAULT_FRESH_RECENT),
    // Per-call context tokens past which a thread session is replaced by a new one at the next turn's start. 0 = never.
    TURN_SESSION_BUDGET_TOKENS: z.coerce.number().int().nonnegative().default(DEFAULT_SESSION_BUDGET_TOKENS),
    // Not config of the bot: JARVIS_TEST_LOCK, JARVIS_TEST_LOCK_TIMEOUT_MS,
    // JARVIS_TEST_NICE and JARVIS_TEST_LOCK_DIR are read by the `bun test`
    // preload (tests/support/hostLock.ts) so full test runs queue per host.

    // Idle-worker reaper: how often (ms) the bot looks for Orca worker sessions
    // whose task is over and that sit idle at their prompt, and closes them
    // through Orca. 0 turns the reaper off. Default 30 min.
    ORCA_REAP_INTERVAL_MS: z.coerce.number().int().min(0).default(DEFAULT_REAP_INTERVAL_MS),
    // How long (ms) a worker's terminal must be silent before it can be closed.
    // Default 3 h; never below a minute.
    ORCA_REAP_IDLE_MS: z.coerce.number().int().min(60_000).default(DEFAULT_REAP_IDLE_MS),
    // `true`: only log what the reaper would close, close nothing.
    ORCA_REAP_DRY_RUN: boolFromString(false),
    // Stale-promise sweep: how often (ms) the bot looks for threads whose last
    // message is its own promise of further work with nothing pending, and
    // steers that session once. 0 turns it off. Default 15 min.
    STALE_PROMISE_INTERVAL_MS: z.coerce.number().int().min(0).default(DEFAULT_SWEEP_INTERVAL_MS),
    // How old (ms) the promise must be before it counts as stale. Default 30 min.
    STALE_PROMISE_MIN_AGE_MS: z.coerce.number().int().min(60_000).default(DEFAULT_MIN_AGE_MS),
    // Threads the bot was active in within this long (ms) are looked at. Default 24 h.
    STALE_PROMISE_WINDOW_MS: z.coerce.number().int().min(60_000).default(DEFAULT_WINDOW_MS),
    // Most threads nudged in one sweep. Default 3.
    STALE_PROMISE_MAX_NUDGES: z.coerce.number().int().min(1).default(DEFAULT_MAX_NUDGES),
    // The housekeeping coordinator that lives only in the owner's DM. COORDINATOR_NAME is what it
    // signs its messages with and answers to (a personal setting, so the repo carries a neutral
    // default; a top-level owner DM that opens with it is addressed to it; the owner's turns are told it is
    // their coordinator and that a blocker for the owner goes through `coordinator blocker`); then how
    // often (ms) its tick rebuilds the picture (journeys, worker tickets, watches,
    // Orca, own PRs, unanswered threads) and acts. 0 turns it off. Default 30 min.
    COORDINATOR_NAME: z.string().default(DEFAULT_COORDINATOR_NAME),
    // `off` (any case, trimmed) switches the whole coordinator off: no tick, no auto-approval (a
    // bug report goes to the owner's buttons), no chat, and its commands say it is off. Anything
    // else, or unset, leaves it on. Like the `inner_child` setting, but from the environment.
    COORDINATOR: z.string().optional(),
    // `off` (same reading) stops the bot from fixing itself on its own: no fix turn starts when a
    // bug report is approved (a report is still filed and the owner told, with a note), and the
    // coordinator's prod self-fix route is closed and the inner child's autofix stays off whatever its
    // setting says. Anything else leaves it on.
    SELF_FIX: z.string().optional(),
    // The persona's mechanical voice rules, fixed in code on outgoing text before it is posted (`domain/styleFix.ts`):
    // a comma list of `capital` (a paragraph starting with a capital), `dash` (em/en dashes) and `arrow` (Unicode
    // arrows, as -> and <-). Unset or empty (the default) fixes nothing: the rules belong to the instance's persona,
    // so only an instance whose persona declares them names them. An unknown name is refused at startup.
    STYLE_FIX_RULES: z
      .string()
      .optional()
      .refine((v) => parseStyleFixRules(v).ok, `STYLE_FIX_RULES takes a comma list of: ${FIXABLE_RULES.join(", ")}`),
    // Extra lowercase words (comma list) a paragraph may start with that `capital` lowers, on top of the built-in
    // English function words: the common sentence starters of the instance's own language. Never a word that is
    // also a name - a word not on either list is left capitalised for the drift detector to record.
    STYLE_FIX_WORDS: z.string().optional(),
    // Interval of the coordinator's tick (ms). 0 turns the tick off.
    COORDINATOR_INTERVAL_MS: z.coerce.number().int().min(0).default(DEFAULT_INTERVAL_MS),
    // An open journey untouched this long (ms) is stale and handed to the coordinator's turn. Default 3 days.
    COORDINATOR_STALE_JOURNEY_MS: z.coerce.number().int().min(60_000).default(DEFAULT_STALE_JOURNEY_MS),
    // A prod blocker nobody decided is put to the owner again after this long (ms). Default 30 min.
    COORDINATOR_PROD_REPING_MS: z.coerce.number().int().min(60_000).default(DEFAULT_PROD_REPING_MS),
    // Quiet hours (no pings, prod blockers excepted; a critical watch's "it stopped" DM waits them out) as local hours, in the zone COORDINATOR_TZ_OFFSET_MIN
    // names (minutes east of UTC; Asia/Ho_Chi_Minh is 420). Equal hours: never quiet. Default 22 -> 5.
    COORDINATOR_QUIET_START_HOUR: z.coerce.number().int().min(0).max(23).default(DEFAULT_QUIET_START_HOUR),
    // Local hour quiet hours end (see COORDINATOR_QUIET_START_HOUR).
    COORDINATOR_QUIET_END_HOUR: z.coerce.number().int().min(0).max(23).default(DEFAULT_QUIET_END_HOUR),
    // The language of everything the coordinator writes to the owner: the digest, a blocker, and the
    // lines its turn files (`vi` or `en`). The owner talks to the bot in Vietnamese, so `vi` by default.
    COORDINATOR_LANG: z.enum(COORDINATOR_LANGS).default(DEFAULT_LANG),
    // The owner's time zone as minutes east of UTC, for quiet hours and the digest.
    COORDINATOR_TZ_OFFSET_MIN: z.coerce.number().int().min(-720).max(840).default(DEFAULT_OFFSET_MIN),
    // Channel the offline alarm reports to: a notice armed on Slack's side
    // that posts by itself if the host loses its connection, and is edited to
    // "back online" when it returns. Unset: no alarm. An id, not a name: the
    // scheduled list and history only take ids, so with a name the old notices
    // could never be found and cancelled.
    OFFLINE_ALARM_CHANNEL: z
      .string()
      .trim()
      .regex(/^[CG][A-Z0-9]+$/, "OFFLINE_ALARM_CHANNEL must be a channel id like C0123ABC, not a name")
      .optional()
      .or(z.string().trim().length(0).transform(() => undefined)),

    // Channel that gets the owner's copy of other people's slash commands (a
    // header per run, the output in its thread). Unset: the owner's DM.
    SLASH_MIRROR_CHANNEL: z
      .string()
      .trim()
      .regex(/^[CG][A-Z0-9]+$/, "SLASH_MIRROR_CHANNEL must be a channel id like C0123ABC, not a name")
      .optional()
      .or(z.string().trim().length(0).transform(() => undefined)),

    // GitHub App: people call the bot from an issue/PR (mention or label) and
    // the answer is posted back there as the app. Started only when the app id,
    // the private key and the webhook secret can all be found.
    // App id. Unset: read from `app.json` beside the private key.
    GITHUB_APP_ID: z.string().optional(),
    // PEM private key of the app (RS256 JWT -> installation token).
    GITHUB_APP_PRIVATE_KEY_PATH: z.string().default(join(GITHUB_APP_DIR, "private-key.pem")),
    // Webhook secret. Prefer the file; the variable wins when both are set.
    GITHUB_APP_WEBHOOK_SECRET: z.string().optional(),
    // File holding the webhook secret (GITHUB_APP_WEBHOOK_SECRET wins when both are set).
    GITHUB_APP_WEBHOOK_SECRET_PATH: z.string().default(join(GITHUB_APP_DIR, "webhook-secret")),
    // Loopback port of the webhook listener (Tailscale Funnel proxies to it).
    GITHUB_APP_PORT: z.coerce.number().int().positive().default(2003),
    // App slug: `@<slug>` in a comment calls it, `<slug>[bot]` is itself.
    GITHUB_APP_SLUG: z.string().default("jarvis"),
    // The app is public, so it only acts for repositories owned by these
    // accounts (comma separated). Everything else is logged and ignored, so
    // the empty default acts for no owner until this is set.
    GITHUB_APP_ALLOWED_OWNERS: z.string().default(""),
    // Label that calls the app when added to an issue or PR.
    GITHUB_APP_LABEL: z.string().default("jarvis"),
    // Seatbelt (macOS sandbox-exec) around every turn and Orca worker: no keychain, no gh login, no
    // App key, no bot .env / databases, no Orca runtime token, no way to start a process outside
    // it. GitHub and Orca are reached through the bot's ticketed proxy instead. Off (the
    // default) changes nothing; "on" also needs the one-time steps in docs/owner-setup.md ("Seatbelt").
    SEATBELT: z.enum(["on", "off"]).default("off"),
    // The secret that signs seatbelt sessions (created by bin/sandboxed.sh, read by the bot).
    SEATBELT_SECRET_PATH: z.string().default(join(homedir(), ".config", "jarvis", "sandbox-secret")),
    // Where a NON-OWNER turn runs (deny by default; the owner's turns are never touched):
    //   off       (default) nothing changes
    //   seatbelt  every turn through the macOS sandbox-exec wrapper (same as SEATBELT=on)
    //   container each non-owner turn in its own Apple `container` VM that sees only what is mounted,
    //             holds only its own login and tickets, and reaches only the bot's broker on a
    //             host-only network. Needs macOS 26, apple/container and `bin/container-build.sh`.
    TURN_SANDBOX: z.enum(["off", "seatbelt", "container"]).default("off"),
    // A pin: contained turns run in exactly this image and the bot never moves it. Unset: the bot keeps an image at the host's claude CLI version by itself (`application/turnImage.ts`).
    TURN_SANDBOX_IMAGE: z.string().trim().min(1).optional(),
    // The host-only (`--internal`) network the turn VMs join; created on first use.
    TURN_SANDBOX_NETWORK: z.string().trim().min(1).default("jarvis-turn-net"),
    // The broker's port on that network's gateway address (not on loopback, not on the LAN).
    TURN_SANDBOX_BROKER_PORT: z.coerce.number().int().min(1024).max(65535).default(2010),
    // CPUs and memory of each turn VM, and where its per-session state lives (the container CLI path is CONTAINER_BIN).
    TURN_SANDBOX_CPUS: z.coerce.number().int().min(1).max(16).default(2),
    // Memory of each turn VM (e.g. 2G).
    TURN_SANDBOX_MEMORY: z.string().regex(/^\d+[KMGkmg]?$/).default("2G"),
    // Per-session Claude state of container turns (never the host's ~/.claude).
    TURN_SANDBOX_STATE_DIR: z.string().default(join(homedir(), ".jarvis", "container-state")),
    // Path of the container CLI that runs the turn VMs.
    CONTAINER_BIN: z.string().default("/opt/homebrew/bin/container"),
    // The bot's own merge gate (`merge-gate` action): when on, the bot merges a
    // PR itself, with the app's credential, once checks, review and verify hold
    // on the named sha, and `bin/merge-when-green.sh` holds only a ticket. Off
    // (the default) keeps the script on the human token until the host is ready.
    MERGE_GATE: z.enum(["on", "off"]).default("off"),
    // Checks that must be green on the head sha (comma list).
    MERGE_GATE_REQUIRED_CHECKS: z.string().default(DEFAULT_REQUIRED_CHECKS.join(",")),
    // Accounts whose `[review round N]` / `[verify]` words count (comma list).
    // Empty: nobody's do, so no runtime PR merges (the repo is public: "anyone
    // but the author" would let any GitHub user vouch).
    MERGE_GATE_ATTESTERS: z.string().default(""),
    // Verdicts (review, verify) count only as the app's role-stamped
    // comments: the stamp (role, ticket id, dispatch, head sha) is written by the bot
    // for a role ticket and must match the bot's own audit row, so a human login, an
    // unstamped app comment or a writer's comment never counts, and the writer's own
    // dispatch never judges its PR. Replaces the attester list for those two
    // verdicts. Refuses to start unless MERGE_GATE_ROLE_TICKETS=on.
    MERGE_GATE_APP_VERDICTS: z.enum(["on", "off"]).default("off"),
    // Per-role tickets: `worker-ticket <repo> <dispatch|pending> role:reviewer|verifier`
    // mints a comment-only ticket (one dispatch, one role, never a writer's) whose comments
    // the bot stamps and audits. Off (the default): no role can be minted or used. Turn it on
    // before MERGE_GATE_APP_VERDICTS (docs/owner-setup.md, "Verdict identity", says when).
    MERGE_GATE_ROLE_TICKETS: z.enum(["on", "off"]).default("off"),

    // Slack bot ids (comma separated) whose messages are answered as the person
    // they post for. Such a bot posts with a person's user token, so its messages
    // carry a `bot_id` AND that person's `user`; the message is then treated as
    // that user speaking, authorized by the user id like any other, so the bot
    // gets exactly that person's role. A bot message with no user is still
    // dropped. Empty (the default): every bot message is ignored, as before.
    ACCEPTED_BOT_IDS: z.string().default(""),

    // GitHub accounts for the bot's own PRs (gh CLI logins on this host): the
    // author opens the PR and answers reviews, the reviewer posts the review
    // comments, approves and merges. Both or neither; unset keeps whatever gh is active.
    SELF_PR_AUTHOR: z.string().optional(),
    // gh login that reviews, approves and merges the bot's own PRs (set with SELF_PR_AUTHOR, or neither).
    SELF_PR_REVIEWER: z.string().optional(),

    // Review rounds: a PR that had a quick review is followed, and a new head
    // commit pushed to it gets the next round by itself (same thread, same
    // asker's token). REVIEW_ROUNDS_MAX is the rounds in all, the review that
    // was asked for included (0 turns following off); REVIEW_ROUNDS_IDLE_DAYS the
    // days without a push after which a PR is no longer followed.
    REVIEW_ROUNDS_MAX: z.coerce.number().int().min(0).max(50).default(DEFAULT_REVIEW_ROUNDS),
    // Days without a push after which a reviewed PR is no longer followed.
    REVIEW_ROUNDS_IDLE_DAYS: z.coerce.number().int().min(1).max(365).default(DEFAULT_REVIEW_IDLE_DAYS),

    // Local database MCP servers on this host (comma separated names as in
    // `claude mcp list`, e.g. `pg-prod,clickhouse-ro`). Each is denied BY NAME to
    // every role that may not query databases - a denial has to name the
    // server, so a server missing here is reachable by every role. Empty
    // denies nothing: list every database server you configure.
    DB_MCP_SERVERS: z.string().optional(),
    // The subset of DB_MCP_SERVERS the executer role may query. Only list
    // servers whose credential is read only on the server side. Empty: none.
    EXECUTER_DB_MCP_SERVERS: z.string().optional(),
    // User-scope MCP servers (names as in `claude mcp list`) kept out of the Orca
    // workers the bot starts. Every claude session loads every server in
    // ~/.claude.json and a stdio one is a process per session, so a batch of
    // workers multiplied them (17 sessions held ~1.3GB). The prompts run
    // bin/worker-mcp-trim.ts before each worker starts, which writes these into
    // the worker folder's .claude/settings.local.json (deniedMcpServers). Empty
    // keeps every server, as before. The bot's own turns are not affected.
    WORKER_MCP_DENY: z.string().optional(),
    // Servers kept out of one role's workers on top of WORKER_MCP_DENY, as
    // `reviewer=pg-prod,ch-ro;investigator=pg-prod` (roles: writer, reviewer,
    // verifier, investigator, ui-tester). Each role starts in its own folder
    // ($BOT_WORKER_HOME-<role>) whose settings also carry the role's tool rules
    // (a reviewer or investigator cannot edit, push or merge, a writer cannot merge
    // by hand, a ui-tester is read-only and drives the screen only through
    // bin/desktop.ts), written by the same bin/worker-mcp-trim.ts --role <role>.
    WORKER_ROLE_MCP_DENY: z.string().optional(),
    // The shared worker home. Each role's Orca workers start in <it>-<role>
    // (`--worktree path:<it>-<role>`), a folder next to it, so the exclusion above and
    // the role's tool rules are written into folders only workers use and never into
    // one a person works in (~/Workspaces). bin/worker-mcp-trim.ts --role <role>
    // creates it, registers it with Orca as a plain folder and writes it; with no
    // --role it does the same for <it> itself. Blank = ~/.jarvis/worker-home.
    WORKER_HOME_DIR: z.string().optional(),
    // Voice messages (an audio clip with no text) are transcribed locally before
    // their turn: ffmpeg converts to 16 kHz mono wav, whisper.cpp's whisper-cli
    // transcribes it with the language auto-detected. Blank = the defaults below
    // (Homebrew paths, model in ~/.local/share/whisper-models). A missing binary
    // or model, a failure or a timeout never drops the clip: the turn starts with
    // a note that the audio could not be transcribed.
    WHISPER_BIN: z.string().optional(),
    // The whisper model file for voice clips (unset: the default model folder).
    WHISPER_MODEL_PATH: z.string().optional(),
    // The ffmpeg binary that converts voice clips for whisper (unset: the Homebrew path).
    FFMPEG_BIN: z.string().optional(),
    // Timeout of one voice-clip transcription (ms); past it the turn starts with a could-not-transcribe note.
    WHISPER_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
    // Secret-shaped variable names (`*_TOKEN`, `*_SECRET`, `*_API_KEY`...) an agent turn may still
    // inherit. Every other credential-shaped variable is withheld from the spawned CLI, so a
    // prompt-injected turn has nothing to read out of its environment; Slack goes through a
    // ticketed local proxy instead. Empty (the default) passes none.
    TURN_ENV_PASSTHROUGH: z.string().optional(),
  })
  .refine((env) => env.MERGE_GATE_APP_VERDICTS !== "on" || env.MERGE_GATE_ROLE_TICKETS === "on", {
    message: "MERGE_GATE_APP_VERDICTS=on needs MERGE_GATE_ROLE_TICKETS=on (per-role tickets are not configured: an app-posted verdict alone is forgeable by a writer)",
    path: ["MERGE_GATE_APP_VERDICTS"],
  })
  .refine((env) => env.LLM_PROVIDER !== "anthropic" || !!env.ANTHROPIC_API_KEY, {
    message: "ANTHROPIC_API_KEY is required when LLM_PROVIDER=anthropic",
    path: ["ANTHROPIC_API_KEY"],
  });

/** Already validated by the schema; an unknown name cannot reach here. */
const styleFixRules = (raw: string | undefined): ReadonlySet<FixableRule> => {
  const parsed = parseStyleFixRules(raw);
  return parsed.ok ? parsed.rules : new Set();
};

export type LlmProvider = "claude-cli" | "anthropic";

export type AppConfig = {
  slackBotToken: string;
  slackAppToken: string;
  slackStreamUpdates: boolean;
  slackTransport: "socket" | "inbox";
  inboxDatabasePath: string;
  /** Inbox upkeep (INBOX_KEEP_FINISHED_HOURS, INBOX_MAINTAIN_EVERY_MIN, INBOX_VACUUM_*). */
  inboxUpkeep: { keepFinishedMs: number; maintainEveryMs: number; vacuumPages: number; vacuumConvertMaxBytes: number };
  botName: string;
  botThinkingLabels: readonly string[];
  commandPrefix: string;
  slashCommand: string;
  llmProvider: LlmProvider;
  claudeBin: string;
  claudeModel: string;
  claudeModelPal: string;
  /** `MODEL_CATALOG` and its interval; `operator`: the families whose `ANTHROPIC_DEFAULT_*_MODEL` the operator set, which the catalog leaves alone. */
  modelCatalog: { enabled: boolean; refreshMs: number; operator: ModelDefaults };
  claudeAutocompactTokens: number;
  claudeSkipPermissions: boolean;
  /** `SANDBOX_TOOLS`: replaces the default read-only allow-list of non-owner roles. */
  sandboxTools: string[];
  claudeCwd?: string;
  claudeTimeoutMs: number;
  claudeResultGraceMs: number;
  /** Where the bot's own Orca terminal is created; undefined is off. */
  orcaTerminalWorktree?: string;
  anthropicApiKey?: string;
  anthropicModel: string;
  ownerSlackId: string;
  dashboardPort: number;
  /** The dashboard's admin secret file (`DASHBOARD_SECRET_PATH`), made on first boot. */
  dashboardSecretPath: string;
  dashboardAllowedOrigins: string[];
  databasePath: string;
  /** Old location of the database, copied from once when `databasePath` is missing. */
  databaseMigrateFrom?: string;
  /** Mirror directory of the memory adapter, rendered from the database. */
  adapterPath: string;
  /** Bytes of the adapter allowed to load into every prompt. */
  adapterBudget: number;
  /** Commands one turn may trigger through the run helper. */
  commandTicketUses: number;
  /** Live loops one person other than the owner may hold. */
  loopMaxPerUser: number;
  logDir: string;
  sourceRepo?: string;
  releasesDir?: string;
  /** Channel for the restart notice listing waiting threads; unset is silent. */
  drainNoticeChannel?: string;
  /** How long a turn started while a restart waits may run before it is cut. */
  restartTurnBudgetMs: number;
  contextWarnTokens: number;
  /** Turn routing by kind (`TURN_ROUTING`, default off): model and context per turn kind, session rotation past a budget. */
  turnRouting: TurnRouting;
  /** The owner's message ends the thread's running turn so it is read at once (`OWNER_INTERRUPT`, default on). */
  ownerInterrupt: boolean;
  /** The durable job engine owns `watch worker` rows (`JOB_ENGINE`, default off: the shell check polls them as before). */
  jobEngine: boolean;
  /** The single reply renderer for a chat turn's closing reply and stream (`RENDERER_V2`, default off: as before). */
  rendererV2: boolean;
  /** Idle-worker reaper: sweep interval (0 = off), idle threshold, log-only mode. */
  orcaReap: { intervalMs: number; idleMs: number; dryRun: boolean };
  /** The seatbelt (`SEATBELT=on`): every turn is started through `bin/sandboxed-claude.sh`, and the proxy checks sessions signed with `secretPath`. */
  seatbelt: { enabled: boolean; secretPath: string };
  /** `TURN_SANDBOX`: where non-owner turns run. `container` puts each in its own Apple `container` VM (see `domain/turnSandbox.ts`). `image` is where a process starts; unless pinned, `application/turnImage.ts` moves it. */
  turnSandbox: { mode: "off" | "seatbelt" | "container"; image: string; imagePinned: boolean; network: string; brokerPort: number; cpus: number; memory: string; stateDir: string; bin: string };
  /** Stale-promise sweep: interval (0 = off), minimum age of the promise, look-back window, nudges per sweep. */
  stalePromise: { intervalMs: number; minAgeMs: number; windowMs: number; maxNudges: number };
  /** The coordinator (domain/coordinator.ts): its display name (what it signs with), tick interval (0 = off), stale journey age, prod blocker re-ask, quiet hours (local hours) and the zone's offset in minutes east of UTC. */
  coordinator: { enabled: boolean; name: string; intervalMs: number; staleJourneyMs: number; prodRepingMs: number; quietStartHour: number; quietEndHour: number; tzOffsetMin: number; lang: CoordinatorLang };
  /** `SELF_FIX`: false when it is `off` - no fix turn starts on its own (bug report approval, inner child autofix). */
  selfFixEnabled: boolean;
  /** `STYLE_FIX_RULES` / `STYLE_FIX_WORDS`: the voice rules fixed before posting (empty: none) and the extra words casing may lower. */
  styleFix: { rules: ReadonlySet<FixableRule>; words: readonly string[] };
  /** Channel the offline alarm posts to when the host drops off; unset is off. */
  offlineAlarmChannel?: string;
  /** Channel for the owner's copy of other people's slash commands; unset is the owner's DM. */
  slashMirrorChannel?: string;
  githubApp: {
    appId?: string;
    privateKeyPath: string;
    webhookSecret?: string;
    webhookSecretPath: string;
    port: number;
    slug: string;
    allowedOwners: string[];
    label: string;
    mergeGate: { enabled: boolean; requiredChecks: string[]; attesters: string[]; appVerdicts: boolean; roleTickets: boolean };
  };
  /** Who opens the bot's own PRs and who reviews and merges them; unset is one account. */
  selfPrAccounts?: SelfPrAccounts;
  /** Slack bot ids whose messages are answered as the person they post for; empty ignores every bot. */
  acceptedBotIds: string[];
  /** Review rounds a PR is followed for, the first included; 0 is off. */
  reviewRoundsMax: number;
  /** Days without a push after which a reviewed PR is no longer followed. */
  reviewRoundsIdleDays: number;
  /** Local database MCP servers denied by name to roles that may not use databases; empty denies none. */
  dbMcpServers: string[];
  /** Secret-shaped variable names a turn may still inherit; empty is none. */
  turnEnvPassthrough: string[];
  /** The subset of `dbMcpServers` the executer role may query; empty is none. */
  executerDbMcpServers: string[];
  /** User-scope MCP servers kept out of Orca workers; empty keeps every server. */
  workerMcpDeny: string[];
  /** Raw `WORKER_ROLE_MCP_DENY`: per-role server exclusions, read by the trim helper. */
  workerRoleMcpDeny: string;
  /** Absolute shared worker home; each role's workers start in `<it>-<role>` (`roleHomeDir`). */
  workerHomeDir: string;
  /** whisper.cpp CLI, the ggml model and ffmpeg for voice messages, and the limit on each step. */
  whisperBin: string;
  whisperModelPath: string;
  ffmpegBin: string;
  whisperTimeoutMs: number;
};

/**
 * A short human label for the active model, shown on the dashboard. `override` is the dashboard's default model
 * (`default_model`), which replaces `CLAUDE_MODEL` for claude-cli; the API provider ignores it. `resolve` adds the id an alias means now.
 */
export const modelLabel = (config: AppConfig, override?: string, resolve: (model: string) => string = (m) => m): string => {
  if (config.llmProvider !== "claude-cli") return config.anthropicModel;
  const asked = override || config.claudeModel;
  const id = resolve(asked);
  return `claude-cli (${asked}${id === asked ? "" : ` = ${id}`})`;
};

/** Parse `source` (defaults to `process.env`) into a validated config. */
export const loadConfig = (source: Record<string, string | undefined> = process.env): AppConfig => {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${issues.join("\n")}`);
  }
  const env = parsed.data;
  return {
    slackBotToken: env.SLACK_BOT_TOKEN,
    slackAppToken: env.SLACK_APP_TOKEN,
    slackStreamUpdates: env.SLACK_STREAM_UPDATES,
    slackTransport: env.SLACK_TRANSPORT,
    inboxDatabasePath: env.INBOX_DATABASE_PATH,
    inboxUpkeep: {
      keepFinishedMs: env.INBOX_KEEP_FINISHED_HOURS * 60 * 60_000,
      maintainEveryMs: env.INBOX_MAINTAIN_EVERY_MIN * 60_000,
      vacuumPages: env.INBOX_VACUUM_PAGES,
      vacuumConvertMaxBytes: env.INBOX_VACUUM_CONVERT_MAX_MB * 1024 * 1024,
    },
    botName: env.BOT_NAME,
    botThinkingLabels: parseThinkingLabels(env.BOT_THINKING_LABEL, /\|/),
    commandPrefix: env.COMMAND_PREFIX,
    slashCommand: env.SLASH_COMMAND,
    llmProvider: env.LLM_PROVIDER,
    claudeBin: env.CLAUDE_BIN,
    claudeModel: env.CLAUDE_MODEL,
    claudeModelPal: env.CLAUDE_MODEL_PAL,
    modelCatalog: {
      enabled: env.MODEL_CATALOG === "on" && env.LLM_PROVIDER === "claude-cli",
      refreshMs: env.MODEL_CATALOG_REFRESH_HOURS * 60 * 60_000,
      operator: operatorDefaults(source),
    },
    claudeAutocompactTokens: env.CLAUDE_AUTOCOMPACT_TOKENS,
    claudeSkipPermissions: env.CLAUDE_SKIP_PERMISSIONS,
    sandboxTools: parseList(env.SANDBOX_TOOLS),
    claudeCwd: env.CLAUDE_CWD,
    claudeTimeoutMs: env.CLAUDE_TIMEOUT_MS,
    claudeResultGraceMs: env.CLAUDE_RESULT_GRACE_MS,
    ...(env.ORCA_TERMINAL_WORKTREE?.trim() === "off"
      ? {}
      : { orcaTerminalWorktree: env.ORCA_TERMINAL_WORKTREE?.trim() || `path:${join(homedir(), "Workspaces")}` }),
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    anthropicModel: env.ANTHROPIC_MODEL,
    ownerSlackId: env.OWNER_SLACK_ID,
    dashboardPort: env.DASHBOARD_PORT,
    dashboardSecretPath: expandHome(env.DASHBOARD_SECRET_PATH.trim()),
    dashboardAllowedOrigins: (env.DASHBOARD_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean),
    databasePath: expandHome(env.DATABASE_PATH.trim()),
    ...(env.DATABASE_MIGRATE_FROM?.trim() ? { databaseMigrateFrom: expandHome(env.DATABASE_MIGRATE_FROM.trim()) } : {}),
    adapterPath: env.ADAPTER_PATH,
    adapterBudget: env.ADAPTER_BUDGET,
    commandTicketUses: env.COMMAND_TICKET_USES,
    loopMaxPerUser: env.LOOP_MAX_PER_USER,
    logDir: env.LOG_DIR,
    sourceRepo: env.JARVIS_SOURCE_REPO,
    releasesDir: env.JARVIS_RELEASES_DIR,
    ...(env.DRAIN_NOTICE_CHANNEL ? { drainNoticeChannel: env.DRAIN_NOTICE_CHANNEL } : {}),
    restartTurnBudgetMs: env.RESTART_TURN_BUDGET_MS,
    contextWarnTokens: env.CONTEXT_WARN_TOKENS,
    turnRouting: {
      on: env.TURN_ROUTING === "on",
      routes: parseTurnRoutes(env.TURN_ROUTES),
      freshRecent: env.TURN_FRESH_RECENT,
      sessionBudgetTokens: env.TURN_SESSION_BUDGET_TOKENS,
    },
    ownerInterrupt: env.OWNER_INTERRUPT === "on",
    jobEngine: env.JOB_ENGINE === "on",
    rendererV2: env.RENDERER_V2 === "on",
    orcaReap: { intervalMs: env.ORCA_REAP_INTERVAL_MS, idleMs: env.ORCA_REAP_IDLE_MS, dryRun: env.ORCA_REAP_DRY_RUN },
    stalePromise: {
      intervalMs: env.STALE_PROMISE_INTERVAL_MS,
      minAgeMs: env.STALE_PROMISE_MIN_AGE_MS,
      windowMs: env.STALE_PROMISE_WINDOW_MS,
      maxNudges: env.STALE_PROMISE_MAX_NUDGES,
    },
    selfFixEnabled: !isOff(env.SELF_FIX),
    styleFix: { rules: styleFixRules(env.STYLE_FIX_RULES), words: parseList(env.STYLE_FIX_WORDS) },
    coordinator: {
      enabled: !isOff(env.COORDINATOR),
      name: coordinatorName(env.COORDINATOR_NAME),
      intervalMs: env.COORDINATOR_INTERVAL_MS,
      staleJourneyMs: env.COORDINATOR_STALE_JOURNEY_MS,
      prodRepingMs: env.COORDINATOR_PROD_REPING_MS,
      quietStartHour: env.COORDINATOR_QUIET_START_HOUR,
      quietEndHour: env.COORDINATOR_QUIET_END_HOUR,
      tzOffsetMin: env.COORDINATOR_TZ_OFFSET_MIN,
      lang: env.COORDINATOR_LANG,
    },
    ...(env.OFFLINE_ALARM_CHANNEL ? { offlineAlarmChannel: env.OFFLINE_ALARM_CHANNEL } : {}),
    ...(env.SLASH_MIRROR_CHANNEL ? { slashMirrorChannel: env.SLASH_MIRROR_CHANNEL } : {}),
    // TURN_SANDBOX=seatbelt is the same switch as SEATBELT=on
    seatbelt: { enabled: env.SEATBELT === "on" || env.TURN_SANDBOX === "seatbelt", secretPath: expandHome(env.SEATBELT_SECRET_PATH) },
    turnSandbox: {
      mode: env.TURN_SANDBOX,
      image: env.TURN_SANDBOX_IMAGE ?? DEFAULT_TURN_IMAGE,
      imagePinned: env.TURN_SANDBOX_IMAGE !== undefined,
      network: env.TURN_SANDBOX_NETWORK.trim(),
      brokerPort: env.TURN_SANDBOX_BROKER_PORT,
      cpus: env.TURN_SANDBOX_CPUS,
      memory: env.TURN_SANDBOX_MEMORY,
      stateDir: expandHome(env.TURN_SANDBOX_STATE_DIR),
      bin: expandHome(env.CONTAINER_BIN),
    },
    githubApp: {
      ...(env.GITHUB_APP_ID?.trim() ? { appId: env.GITHUB_APP_ID.trim() } : {}),
      privateKeyPath: env.GITHUB_APP_PRIVATE_KEY_PATH,
      ...(env.GITHUB_APP_WEBHOOK_SECRET ? { webhookSecret: env.GITHUB_APP_WEBHOOK_SECRET } : {}),
      webhookSecretPath: env.GITHUB_APP_WEBHOOK_SECRET_PATH,
      port: env.GITHUB_APP_PORT,
      slug: env.GITHUB_APP_SLUG.trim(),
      allowedOwners: parseAllowedOwners(env.GITHUB_APP_ALLOWED_OWNERS),
      label: env.GITHUB_APP_LABEL.trim(),
      mergeGate: {
        enabled: env.MERGE_GATE === "on",
        requiredChecks: parseGateList(env.MERGE_GATE_REQUIRED_CHECKS, DEFAULT_REQUIRED_CHECKS),
        attesters: parseGateList(env.MERGE_GATE_ATTESTERS),
        appVerdicts: env.MERGE_GATE_APP_VERDICTS === "on",
        roleTickets: env.MERGE_GATE_ROLE_TICKETS === "on",
      },
    },
    ...((accounts) => (accounts ? { selfPrAccounts: accounts } : {}))(
      parseSelfPrAccounts(env.SELF_PR_AUTHOR, env.SELF_PR_REVIEWER),
    ),
    acceptedBotIds: parseList(env.ACCEPTED_BOT_IDS),
    reviewRoundsMax: env.REVIEW_ROUNDS_MAX,
    reviewRoundsIdleDays: env.REVIEW_ROUNDS_IDLE_DAYS,
    dbMcpServers: parseList(env.DB_MCP_SERVERS),
    turnEnvPassthrough: parseList(env.TURN_ENV_PASSTHROUGH),
    executerDbMcpServers: parseList(env.EXECUTER_DB_MCP_SERVERS),
    workerMcpDeny: parseDenyList(env.WORKER_MCP_DENY),
    workerRoleMcpDeny: env.WORKER_ROLE_MCP_DENY?.trim() ?? "",
    workerHomeDir: expandHome(env.WORKER_HOME_DIR?.trim() || join(homedir(), ".jarvis", "worker-home")),
    whisperBin: expandHome(env.WHISPER_BIN?.trim() || "/opt/homebrew/bin/whisper-cli"),
    whisperModelPath: expandHome(env.WHISPER_MODEL_PATH?.trim() || join(homedir(), ".local", "share", "whisper-models", "ggml-large-v3-turbo-q5_0.bin")),
    ffmpegBin: expandHome(env.FFMPEG_BIN?.trim() || "/opt/homebrew/bin/ffmpeg"),
    whisperTimeoutMs: env.WHISPER_TIMEOUT_MS,
  };
};
