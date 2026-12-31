/**
 * Settings repository - a small key/value store for editable configuration such
 * as the bot's overridden system prompt.
 */
import type { DbClient } from "./client.ts";

/** Known setting keys. All bot-identity configuration lives here in the DB. */
export const SETTING_KEYS = {
  botName: "bot_name",
  systemPrompt: "system_prompt",
  thinkingLabel: "thinking_label",
  disabledCommands: "disabled_commands",
  /** MCP servers named by hand beyond the databases, Notion and Datadog; each is a `mcp:<server>` grant. Comma separated. */
  roleMcpServers: "role_mcp_servers",
  /** JSON list of the permission ids already seeded into the built-in roles, so a new one is seeded once and a revoke sticks. */
  rolesSeededPerms: "roles_seeded_perms",
  /**
   * The main chat model chosen on the dashboard's Model card, read per run (`application/taskTuning.ts` `defaultModelOf`).
   * Empty = `CLAUDE_MODEL`. A role, channel or `task_model:chat` model still wins over it. claude-cli only.
   */
  defaultModel: "default_model",
  /** The role a person gets when approved from an access request. Empty = the lowest-ranked role. */
  defaultRole: "default_role",
  executerTools: "executer_tools",
  /** Ordered csv of observability backends, e.g. `grafana,datadog`. */
  logSources: "log_sources",
  /** Notion database new tickets are created in. */
  ticketTracker: "ticket_tracker",
  /** The team's "how to raise a ticket" SOP page. */
  ticketSop: "ticket_sop",
  /** The page describing which pod owns what. */
  ticketPods: "ticket_pods",
  /** Repos the bot may open a fix PR in, comma separated. */
  ticketRepos: "ticket_repos",
  /** Ceiling on child agents one review may spawn. */
  reviewAgents: "review_agents",
  /** "off" turns one-session-per-thread back into a cold call per turn. */
  threadSessions: "thread_sessions",
  /** Lowest role that may run `read`, which borrows the host human's access. */
  readMinRole: "read_min_role",
  /** Notion page or database new pages are created under. */
  notionParent: "notion_parent",
  /** Slack ids turned away for good: answered, never raised as a request. */
  snubbed: "snubbed",
  /** What those people are told. Empty falls back to a neutral refusal. */
  snubReply: "snub_reply",
  /** Who may publish a page into Notion with the host's identity. */
  noteMinRole: "note_min_role",
  /** Answer replies under a thread the bot itself started ("off" to disable). */
  followOwnThreads: "follow_own_threads",
  /**
   * "off" removes the gate in front of followed threads: every untagged message
   * there starts a main turn at once, as before. Default on.
   */
  followGate: "follow_gate",
  /** Seconds of quiet in a followed thread before its batch is judged. Default 25. */
  followDebounceSeconds: "follow_debounce_seconds",
  /** Longest a followed thread's batch is held, from its first message. Default 90, at most 600. */
  followDebounceMaxSeconds: "follow_debounce_max_seconds",
  /** Channel the inner child announces and runs its self-fixes in. Empty = off. */
  innerChildChannel: "inner_child_channel",
  /** "off" pauses the inner child without forgetting its channel. */
  innerChild: "inner_child",
  /** "on" lets the inner child fix queued issues itself. Default off: issues are filed and wait. */
  innerChildAutofix: "inner_child_autofix",
  /** Model the inner child's triage runs on. Default `claude-haiku-4-5-20251001`. */
  innerChildModel: "inner_child_model",
  /** Where its last triage stopped (ms), so a restart neither re-reads nor skips. */
  innerChildCursor: "inner_child_cursor",
  /** Channel each voice-drift nudge is logged in. Empty falls back to `DRAIN_NOTICE_CHANNEL`; "off" stops drift steering. */
  innerChildDriftChannel: "inner_child_drift_channel",
  /** The learning harvest (`application/learningHarvest.ts`): `on` turns it on, anything else (absent too) is off. */
  learningHarvest: "learning_harvest",
  /** Model its review runs on. Default the inner child's triage model. */
  learningHarvestModel: "learning_harvest_model",
  /** Where its last review stopped (ms), so a restart neither re-reads nor skips. */
  learningHarvestCursor: "learning_harvest_cursor",
  /** Channel GitHub review requests of the bot's account are posted and reviewed in. Empty = off. */
  reviewInboxChannel: "review_inbox_channel",
  /** ISO time of the last review request handled. */
  reviewInboxCursor: "review_inbox_cursor",
  /** "off" stops reviews from starting by themselves on a GitHub review request; anything else (default) lets them. */
  reviewAuto: "review_auto",
  /** Channel calls from the GitHub App are posted and run in. Empty falls back to `review_inbox_channel`. */
  githubAppChannel: "github_app_channel",
  /** Channel ids (comma or space separated) a watch set in the owner's turn may post a one-line review ping into, with no `--to`. Empty = none. See `domain/writeTargets.ts`. */
  reviewPingChannels: "review_ping_channels",
  /** The bot's own Orca terminal handle, reused across restarts while Orca keeps it. */
  orcaTerminalHandle: "orca_terminal_handle",
  /** JSON of stuck-work items already DMed to the owner, with when, so none repeats within hours. */
  stuckSweepSeen: "stuck_sweep_seen",
  /** JSON of the bot messages the stale-promise sweep already nudged (thread -> message ts), so a restart does not nudge twice. */
  stalePromiseNudged: "stale_promise_nudged",
  /** PR -> thread records written when the bot opens a PR, for the stuck-work report. */
  stuckPrThreads: "stuck_pr_threads",
  /** AWS region `cloudwatch` queries when none is given. Empty = us-west-2. */
  cloudwatchRegion: "cloudwatch_region",
  /** Log group(s) `cloudwatch` queries when none is given, comma separated. Empty = must be named. */
  cloudwatchGroup: "cloudwatch_default_group",
  /** JSON list of Slack Web API methods a turn may call beyond the built-in ones (`slack-methods`); see `domain/slackProxy.ts`. */
  slackExtraMethods: "slack_extra_methods",
} as const;

/** Model override for one role, e.g. `model:pal`. Empty means "use the default". */
export const modelKey = (role: string): string => `model:${role}`;

/** Model pinned for one task (`domain/taskTuning.ts`), e.g. `task_model:quick-review`. Empty means "use the default". */
export const taskModelKey = (task: string): string => `task_model:${task}`;
/** Effort pinned for one task, e.g. `task_effort:quick-review`. Empty means the CLI's default. */
export const taskEffortKey = (task: string): string => `task_effort:${task}`;

/** Review policy for one repository, e.g. `review_policy:owner/repo`. */
export const reviewPolicyKey = (repo: string): string => `review_policy:${repo.toLowerCase()}`;
/** Same, keyed by PR author login (already normalised by `authorRefOf`). */
export const authorReviewPolicyKey = (login: string): string => `review_policy_author:${login.toLowerCase()}`;

export type SettingsRepo = {
  get: (key: string) => string | undefined;
  set: (key: string, value: string) => void;
  remove: (key: string) => void;
  /** Every stored setting, for listing a family of keys. */
  list: () => { key: string; value: string }[];
};

export const createSettingsRepo = (db: DbClient): SettingsRepo => {
  const getStmt = db.query<{ value: string }, [string]>(
    "SELECT value FROM settings WHERE key = ?",
  );
  const setStmt = db.query(
    `INSERT INTO settings (key, value) VALUES ($key, $value)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  const removeStmt = db.query("DELETE FROM settings WHERE key = $key");
  const listStmt = db.query<{ key: string; value: string }, []>("SELECT key, value FROM settings ORDER BY key");

  return {
    get: (key) => getStmt.get(key)?.value,
    set: (key, value) => {
      setStmt.run({ $key: key, $value: value });
    },
    remove: (key) => {
      removeStmt.run({ $key: key });
    },
    list: () => listStmt.all(),
  };
};
