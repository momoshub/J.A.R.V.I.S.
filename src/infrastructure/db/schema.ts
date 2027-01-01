/**
 * Database schema and migration.
 *
 * A single idempotent migration keeps things simple: it is safe to run on every
 * boot. When the schema grows, add further `CREATE`/`ALTER` statements guarded
 * so re-running stays a no-op.
 */
import type { Database } from "bun:sqlite";

export const migrate = (db: Database): void => {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  // Roles are validated in the domain, not the DB, so the set can evolve freely.
  db.exec(`
    CREATE TABLE IF NOT EXISTS allowed_users (
      slack_id     TEXT PRIMARY KEY,
      role         TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      added_by     TEXT NOT NULL DEFAULT 'system',
      created_at   INTEGER NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id    TEXT NOT NULL,
      slack_user_id TEXT NOT NULL,
      role          TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content       TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      -- Slack ts of the source message, when there is one (see migration v3).
      slack_ts      TEXT NOT NULL DEFAULT '',
      -- Thread the turn belongs to; memory is scoped to it (see migration v4).
      thread_ts     TEXT NOT NULL DEFAULT ''
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_channel_time
      ON messages (channel_id, id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS learnings (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      content    TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'system',
      created_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS command_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      slack_user_id TEXT NOT NULL,
      command       TEXT NOT NULL,
      args          TEXT NOT NULL DEFAULT '',
      channel_id    TEXT NOT NULL DEFAULT '',
      ok            INTEGER NOT NULL DEFAULT 1,
      result        TEXT NOT NULL DEFAULT '',
      created_at    INTEGER NOT NULL
    );
  `);

  db.exec("CREATE INDEX IF NOT EXISTS idx_command_log_time ON command_log (id DESC);");

  migrateRoles(db);
  migrateSlackTs(db);
  migrateThreadTs(db);
  migrateWorkflows(db);
  migrateAccessRequests(db);
  migrateCommandApprovals(db);
  migrateAccessNotices(db);
  migrateThreadSessions(db);
  migrateSessionPromptHash(db);
  migrateAdapterRevisions(db);
  migrateLlmUsage(db);
  migrateTurnLog(db);
  migrateWatches(db);
  migrateFollowedThreads(db);
  migrateReminders(db);
  migrateSelfIssues(db);
  migrateUnfollowedThreads(db);
  migrateKitViews(db);
  migrateWorkflowContinue(db);
  migrateWorkflowFront(db);
  migrateAdapterFiles(db);
  migrateGithubApp(db);
  migrateRolePolicies(db);
  migrateDriftEvents(db);
  migrateOrcaQuestions(db);
  migrateWorkerUsage(db);
  migrateCloudwatchRequests(db);
  migrateAccessReplay(db);
  migrateWorkerTickets(db);
  migrateLoops(db);
  migrateWorkerTicketBoundAt(db);
  migrateLoopNames(db);
  migrateThreadBriefs(db);
  migrateLearningStatus(db);
  migrateLoopOrigin(db);
  migrateRoles37(db);
  migrateJourneys(db);
  migrateLearningSource(db);
  migrateLearningNoticeFingerprint(db);
  migrateBugReports(db);
  migrateBackgroundJobs(db);
  migrateReviewRuns(db);
  migrateLinkedThreads(db);
  migrateLearningScope(db);
  migrateSkillDrafts(db);
  migrateTurnTyped(db);
  migrateWatchWriteTargets(db);
  migrateMutedThreads(db);
  migrateWatchParent(db);
  migrateStatusMessages(db);
  migrateMessageViaBot(db);
  migrateReviewRounds(db);
  migrateCoordinator(db);
  migrateWriterClaims(db);
  migrateCoordinatorPosts(db);
  migrateWatchCritical(db);
  migrateVerdictStamps(db);
  migrateWatchReply(db);
  migratePlaygroundThreads(db);
  migrateWatchTimeouts(db);
  migrateWriteTargetBlockers(db);
  migrateLoopWriteTargets(db);
  migrateTurnRouting(db);
  migrateJobs(db);
};

/**
 * Migration v45: a learning has a scope.
 *
 * `scope_channels` is a comma-separated list of channel ids the learning applies
 * in; empty means global (every channel), so every existing row keeps injecting
 * exactly as before. Additive column with a default, so a rerun is a no-op.
 */
const migrateLearningScope = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(learnings)").all().map((c) => c.name);
  if (!cols.includes("scope_channels")) db.exec("ALTER TABLE learnings ADD COLUMN scope_channels TEXT NOT NULL DEFAULT ''");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 45) db.exec("PRAGMA user_version = 45;");
};

/**
 * Migration v44: linked threads.
 *
 * `thread_relays` is the one-way link "thread A wrote INTO thread B" that lets B's
 * human messages come back to A as briefs (`domain/threadBrief.ts`, `relay`). It is
 * kept apart from `thread_brief_links` on purpose: those links are symmetric (B can
 * answer A by reference), so they cannot say which side may be told what the other
 * side's people say. Only an owner-started cross-thread write (the proxy's auto-brief,
 * `post`) creates a row, and `last_write_at` is what the TTL counts from.
 * `thread_briefs.source_ts` is the Slack ts of the message a relay brief quotes, the
 * dedupe key for a retried message. New table and column, so a rerun is a no-op.
 */
const migrateLinkedThreads = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_relays (
      source_channel TEXT NOT NULL,
      source_thread  TEXT NOT NULL,
      target_channel TEXT NOT NULL,
      target_thread  TEXT NOT NULL,
      last_write_at  INTEGER NOT NULL,
      PRIMARY KEY (source_channel, source_thread, target_channel, target_thread)
    );
    CREATE INDEX IF NOT EXISTS idx_thread_relays_target ON thread_relays (target_channel, target_thread);
  `);
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(thread_briefs)").all().map((c) => c.name);
  if (!cols.includes("source_ts")) db.exec("ALTER TABLE thread_briefs ADD COLUMN source_ts TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_thread_briefs_source ON thread_briefs (from_channel, from_thread, source_ts) WHERE source_ts IS NOT NULL;");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 44) db.exec("PRAGMA user_version = 44;");
};

/**
 * Migration v43: reviews that start by themselves.
 *
 * `review_threads` is the one Slack thread of a PR (its first event opened it,
 * every later one goes into it). `review_runs` is one review per PR head sha
 * per identity: the unique key is the dedupe, and the row also carries what a
 * pending owner approval needs (who asked, what for) until it is decided. New
 * tables, so a rerun is a no-op.
 */
const migrateReviewRuns = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_threads (
      pr_key     TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_runs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_key          TEXT NOT NULL,
      head_sha        TEXT NOT NULL,
      identity        TEXT NOT NULL,
      state           TEXT NOT NULL DEFAULT 'claimed',
      url             TEXT NOT NULL,
      repo            TEXT NOT NULL,
      number          INTEGER NOT NULL,
      title           TEXT NOT NULL DEFAULT '',
      requester       TEXT NOT NULL DEFAULT '',
      requester_slack TEXT NOT NULL DEFAULT '',
      note            TEXT NOT NULL DEFAULT '',
      installation_id INTEGER NOT NULL DEFAULT 0,
      ask_channel     TEXT NOT NULL DEFAULT '',
      ask_ts          TEXT NOT NULL DEFAULT '',
      ask_reason      TEXT NOT NULL DEFAULT '',
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      UNIQUE (pr_key, head_sha, identity)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 43) db.exec("PRAGMA user_version = 43;");
};

/**
 * Migration v42: the background work each thread's turn has running.
 *
 * One row per thread, replaced as the CLI reports its live task list and
 * deleted when the work is reported dead. A row found at boot belongs to a
 * process that no longer exists: what it listed died with it. A new table, so
 * a rerun is a no-op.
 */
const migrateBackgroundJobs = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS background_jobs (
      channel_id    TEXT NOT NULL,
      thread_ts     TEXT NOT NULL,
      slack_user_id TEXT NOT NULL,
      tasks         TEXT NOT NULL,
      updated_at    INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 42) db.exec("PRAGMA user_version = 42;");
};

/**
 * Migration v41: bug reports the bot raised about itself.
 *
 * One row per `bug-report` the brain filed to the owner: what and where, the
 * state of the owner's decision, and the DM it was asked in. `fingerprint`
 * (thread + issue) is how the same report is not sent twice within a day. A
 * new table, so a rerun is a no-op.
 */
const migrateBugReports = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bug_reports (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint    TEXT NOT NULL,
      thread_link    TEXT NOT NULL,
      issue          TEXT NOT NULL,
      summary        TEXT NOT NULL DEFAULT '',
      plan           TEXT NOT NULL DEFAULT '',
      state          TEXT NOT NULL DEFAULT 'pending',
      reported_in    TEXT NOT NULL DEFAULT '',
      notice_channel TEXT NOT NULL DEFAULT '',
      notice_ts      TEXT NOT NULL DEFAULT '',
      created_at     INTEGER NOT NULL,
      decided_at     INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_bug_reports_fingerprint ON bug_reports (fingerprint, created_at DESC);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 41) db.exec("PRAGMA user_version = 41;");
};

/**
 * Migration v40: the fingerprint of a learning's notice as last rendered.
 *
 * `notice_fingerprint` is `domain/noticeFingerprint.ts` over the blocks the bot
 * last posted or rewrote, so a press is only honoured on that exact message.
 * Empty for rows whose notice predates this (or was settled without buttons).
 */
const migrateLearningNoticeFingerprint = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(learnings)").all().map((c) => c.name);
  if (!cols.includes("notice_fingerprint")) db.exec("ALTER TABLE learnings ADD COLUMN notice_fingerprint TEXT NOT NULL DEFAULT ''");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 40) db.exec("PRAGMA user_version = 40;");
};

/**
 * Migration v39: a learning remembers the turn that proposed it.
 *
 * Channel + thread of the turn (and its session id when the turn sent one), so
 * the owner's Approve / Reject notice can sit in that thread and a notice
 * posted elsewhere can link back to it. Existing rows get empty strings: their
 * source is unknown and they were decided long ago.
 */
const migrateLearningSource = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(learnings)").all().map((c) => c.name);
  if (!cols.includes("source_channel")) db.exec("ALTER TABLE learnings ADD COLUMN source_channel TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("source_thread_ts")) db.exec("ALTER TABLE learnings ADD COLUMN source_thread_ts TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("source_run_id")) db.exec("ALTER TABLE learnings ADD COLUMN source_run_id TEXT NOT NULL DEFAULT ''");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 39) db.exec("PRAGMA user_version = 39;");
};

/**
 * Migration v38: journeys, the bot's own record of its work.
 *
 * `journeys` is one row per piece of work; `journey_events` is append-only and
 * never rewritten, so "what happened last week" is a query over `at`. Both are
 * new tables, so nothing existing is touched and a rerun is a no-op.
 */
const migrateJourneys = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS journeys (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      title       TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'doing',
      area        TEXT NOT NULL DEFAULT '',
      channel_id  TEXT NOT NULL DEFAULT '',
      thread_ts   TEXT NOT NULL DEFAULT '',
      permalink   TEXT NOT NULL DEFAULT '',
      prs         TEXT NOT NULL DEFAULT '[]',
      progress    INTEGER NOT NULL DEFAULT 0,
      now_text    TEXT NOT NULL DEFAULT '',
      next_text   TEXT NOT NULL DEFAULT '',
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      done_at     INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_journeys_status ON journeys (status, updated_at DESC);");
  db.exec(`
    CREATE TABLE IF NOT EXISTS journey_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      journey_id  INTEGER NOT NULL,
      at          INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      text        TEXT NOT NULL DEFAULT '',
      actor       TEXT NOT NULL DEFAULT ''
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_journey_events_journey ON journey_events (journey_id, id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_journey_events_at ON journey_events (at);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 38) db.exec("PRAGMA user_version = 38;");
};

/**
 * Migration v36: a loop remembers the message that created it.
 *
 * `channel_id` and `thread_ts` were always stored; what a thread link needs
 * besides them is the ts of the creating message itself. The column defaults to
 * `''` (no origin), so every existing row survives untouched and renders with
 * no link; nothing is rewritten here, so a rerun is a no-op.
 */
const migrateLoopOrigin = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(loops)").all().map((c) => c.name);
  if (!cols.includes("origin_ts")) db.exec("ALTER TABLE loops ADD COLUMN origin_ts TEXT NOT NULL DEFAULT ''");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 36) db.exec("PRAGMA user_version = 36;");
};

/**
 * Migration v35: a learning has a status, and only `active` ones are injected.
 *
 * Every row that exists was taught before approval existed and is carried
 * into every reply today, so the column defaults to `active`: the migration
 * keeps them all. New rows from a member or from the agent arrive `pending`
 * and stay out of every prompt until the owner approves them
 * (`domain/learning.ts`). The notice columns hold the owner's Approve / Reject
 * message, so a press is only honoured on the message that was posted for it.
 */
const migrateLearningStatus = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(learnings)").all().map((c) => c.name);
  if (!cols.includes("status")) db.exec("ALTER TABLE learnings ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  if (!cols.includes("notice_channel")) db.exec("ALTER TABLE learnings ADD COLUMN notice_channel TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("notice_ts")) db.exec("ALTER TABLE learnings ADD COLUMN notice_ts TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("decided_by")) db.exec("ALTER TABLE learnings ADD COLUMN decided_by TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("decided_at")) db.exec("ALTER TABLE learnings ADD COLUMN decided_at INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 35) db.exec("PRAGMA user_version = 35;");
};

/**
 * Migration v33: a name on every loop.
 *
 * `loop #3` told nobody what it was. The column defaults to `''`, so every
 * existing row survives untouched and the repo derives its name from the
 * prompt on read; nothing is rewritten here, so a rerun is a no-op.
 */
const migrateLoopNames = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(loops)").all().map((c) => c.name);
  if (!cols.includes("name")) db.exec("ALTER TABLE loops ADD COLUMN name TEXT NOT NULL DEFAULT ''");
};

/**
 * Migration v34: briefs between threads.
 *
 * A brief is a note one thread's session writes for another's (see
 * `domain/threadBrief.ts`). Read state is per access tier (`thread_brief_reads`):
 * a thread has one CLI session per tier, and a session only knows a brief once a
 * turn on THAT session carried it, so a read by one tier must not hide it from
 * another. `thread_brief_links` records which threads have written to each
 * other, so the receiver can answer an opaque reference without ever being
 * handed the source's channel or timestamp, and `thread_brief_secret` is the one
 * random key those references are an HMAC under.
 */
const migrateThreadBriefs = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_briefs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      from_channel TEXT NOT NULL,
      from_thread  TEXT NOT NULL,
      to_channel   TEXT NOT NULL,
      to_thread    TEXT NOT NULL,
      author       TEXT NOT NULL DEFAULT '',
      text         TEXT NOT NULL,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_briefs_to ON thread_briefs (to_channel, to_thread, id);
    CREATE TABLE IF NOT EXISTS thread_brief_reads (
      brief_id INTEGER NOT NULL,
      tier     TEXT NOT NULL,
      read_at  INTEGER NOT NULL,
      PRIMARY KEY (brief_id, tier)
    );
    CREATE TABLE IF NOT EXISTS thread_brief_secret (
      id     INTEGER PRIMARY KEY CHECK (id = 1),
      secret TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS thread_brief_links (
      channel_id   TEXT NOT NULL,
      thread_ts    TEXT NOT NULL,
      peer_channel TEXT NOT NULL,
      peer_thread  TEXT NOT NULL,
      ref          TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts, peer_channel, peer_thread)
    );
    CREATE INDEX IF NOT EXISTS idx_thread_brief_links_ref ON thread_brief_links (channel_id, thread_ts, ref);
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 34) db.exec("PRAGMA user_version = 34;");
};

/**
 * Migration v37: roles as data.
 *
 * One row per role except `owner`, which is code. `grants` is a JSON array of
 * permission ids (`domain/permissions.ts`), `denied_tools` extra CLI deny patterns,
 * `seed` the built-in a row was seeded as (it is how a permission added later finds
 * the roles to seed it into, whatever they were renamed to). The rows are filled
 * once at boot by `seedRoles` (application/roles.ts), which also folds the old
 * `role_policies` deny lists in; that table stays only as the source of that fold.
 */
const migrateRoles37 = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS roles (
      name         TEXT PRIMARY KEY,
      rank         INTEGER NOT NULL DEFAULT 0,
      description  TEXT NOT NULL DEFAULT '',
      enabled      INTEGER NOT NULL DEFAULT 1,
      grants       TEXT NOT NULL DEFAULT '[]',
      denied_tools TEXT NOT NULL DEFAULT '[]',
      seed         TEXT,
      updated_by   TEXT NOT NULL DEFAULT '',
      updated_at   INTEGER NOT NULL DEFAULT 0
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 37) db.exec("PRAGMA user_version = 37;");
};

/**
 * Migration v32: when a worker ticket was bound.
 *
 * The absolute lifetime of a ticket (renewals stop there) counts from the bind,
 * and `expires_at` moves with every renewal, so the bind time needs its own
 * column. A ticket already bound had `expires_at = bound + ttl_ms`, so its bind
 * time is recovered from that; a pending one stays 0.
 */
const migrateWorkerTicketBoundAt = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(worker_tickets)").all();
  if (!cols.some((c) => c.name === "bound_at")) {
    db.exec("ALTER TABLE worker_tickets ADD COLUMN bound_at INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE worker_tickets SET bound_at = expires_at - ttl_ms WHERE dispatch_id != ''");
  }
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 32) db.exec("PRAGMA user_version = 32;");
};

/**
 * Migration v31: recurring loops.
 *
 * `schedule` is the canonical text (`every monday at 09:00`) rather than a
 * decoded shape, so a row stays readable and the parser is the one authority.
 * `next_at` is indexed like `watches.next_at`: the timer asks "what is due" on
 * every tick.
 */
const migrateLoops = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loops (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id  TEXT NOT NULL,
      thread_ts   TEXT NOT NULL,
      created_by  TEXT NOT NULL,
      schedule    TEXT NOT NULL,
      prompt      TEXT NOT NULL,
      command     TEXT NOT NULL DEFAULT '',
      next_at     INTEGER NOT NULL,
      last_run_at INTEGER,
      runs        INTEGER NOT NULL DEFAULT 0,
      state       TEXT NOT NULL DEFAULT 'active',
      last_error  TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_loops_due ON loops (state, next_at);");
  // A script loop a turn wrote waits as `pending`; these remember its Approve / Reject message.
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(loops)").all().map((c) => c.name);
  if (!cols.includes("notice_channel")) db.exec("ALTER TABLE loops ADD COLUMN notice_channel TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("notice_ts")) db.exec("ALTER TABLE loops ADD COLUMN notice_ts TEXT NOT NULL DEFAULT ''");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 31) db.exec("PRAGMA user_version = 31;");
};

/**
 * Migration v30: scoped GitHub App tickets for Orca workers.
 *
 * Only the sha-256 of the bearer token is stored (`token_hash`), never the token:
 * this database is committed. `id` is the first 8 hex of that hash, the public
 * handle logs and `worker-ticket bind|revoke` use. A revoked row stays until it
 * would have expired, so a later redeem says "revoked", not "unknown".
 */
const migrateWorkerTickets = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS worker_tickets (
      token_hash  TEXT PRIMARY KEY,
      id          TEXT NOT NULL,
      actor       TEXT NOT NULL,
      channel     TEXT NOT NULL,
      thread_ts   TEXT NOT NULL DEFAULT '',
      repo        TEXT NOT NULL,
      actions     TEXT NOT NULL,
      ttl_ms      INTEGER NOT NULL,
      dispatch_id TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      revoked_at  INTEGER
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_worker_tickets_id ON worker_tickets (id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_worker_tickets_dispatch ON worker_tickets (dispatch_id);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 30) db.exec("PRAGMA user_version = 30;");
};

/**
 * Migration v29: what an access request needs to be answered once approved.
 *
 * `text` is the whole message (`asked` stays the clipped excerpt shown to the
 * owner) and `message_ts` finds the original in Slack. Both default to empty,
 * so a request opened before this simply is not replayed.
 */
const migrateAccessReplay = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(access_requests)").all();
  if (!cols.some((c) => c.name === "text")) {
    db.exec("ALTER TABLE access_requests ADD COLUMN text TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.some((c) => c.name === "message_ts")) {
    db.exec("ALTER TABLE access_requests ADD COLUMN message_ts TEXT NOT NULL DEFAULT ''");
  }
};

/**
 * Migration v28: CloudWatch Logs Insights requests (`cloudwatch` command).
 *
 * One row per request, which is both the parked Confirm / Cancel state and the
 * audit log: who asked, the query, the range, who confirmed it and what the
 * scan came to. `status` runs pending -> running -> done|failed, or ends at
 * cancelled|expired without ever running.
 */
const migrateCloudwatchRequests = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cloudwatch_requests (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      requested_by    TEXT NOT NULL,
      requester_role  TEXT NOT NULL,
      channel_id      TEXT NOT NULL,
      thread_ts       TEXT NOT NULL DEFAULT '',
      mode            TEXT NOT NULL,
      region          TEXT NOT NULL,
      log_groups      TEXT NOT NULL,
      query           TEXT NOT NULL,
      start_ms        INTEGER NOT NULL,
      end_ms          INTEGER NOT NULL,
      row_limit       INTEGER NOT NULL,
      estimate_bytes  INTEGER NOT NULL DEFAULT 0,
      costly          INTEGER NOT NULL DEFAULT 0,
      status          TEXT NOT NULL,
      confirmed_by    TEXT NOT NULL DEFAULT '',
      notice_channel  TEXT NOT NULL DEFAULT '',
      notice_ts       TEXT NOT NULL DEFAULT '',
      scanned_bytes   INTEGER,
      records_matched INTEGER,
      error           TEXT NOT NULL DEFAULT '',
      created_at      INTEGER NOT NULL,
      decided_at      INTEGER,
      finished_at     INTEGER
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_cloudwatch_requests_status ON cloudwatch_requests (status, created_at);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 28) db.exec("PRAGMA user_version = 28;");
};

/**
 * Migration v27: what each Orca worker used.
 *
 * Orca keeps no tokens, cost or session id for a worker, so this row is the
 * dispatch -> Claude session link plus the usage summed from its transcript,
 * written when a `watch worker` fires and whenever `worker-cost` measures it.
 * `models` is the per-model JSON (`ModelUsage[]`); `cost_usd` is list price,
 * NULL when no model in it has a price.
 */
const migrateWorkerUsage = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orca_worker_usage (
      dispatch_id TEXT PRIMARY KEY,
      run_id      TEXT NOT NULL DEFAULT '',
      session_id  TEXT NOT NULL,
      started_at  INTEGER,
      models      TEXT NOT NULL,
      tokens      INTEGER NOT NULL,
      cost_usd    REAL,
      measured_at INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_orca_worker_usage_run ON orca_worker_usage (run_id);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 27) db.exec("PRAGMA user_version = 27;");
};

/**
 * Migration v26: Orca questions bridged back to Slack.
 *
 * `orca_threads` remembers which thread started each Orca worker, keyed by
 * its dispatch id and by its Run id (`ctx_...` / `run_...`); the first thread
 * to name an id keeps it. `orca_questions` is one row per worker question the
 * bridge has acted on, so it is put to the thread at most once and a restart
 * picks up a delivery that was cut. `state` runs `delivering -> delivered`,
 * or ends `answered` / `closed` / `refused` / `gave_up` without a turn.
 */
const migrateOrcaQuestions = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orca_threads (
      orca_id       TEXT PRIMARY KEY,
      channel_id    TEXT NOT NULL,
      thread_ts     TEXT NOT NULL,
      slack_user_id TEXT NOT NULL,
      created_at    INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_orca_threads_created ON orca_threads (created_at);");
  db.exec(`
    CREATE TABLE IF NOT EXISTS orca_questions (
      message_id  TEXT PRIMARY KEY,
      run_id      TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      channel_id  TEXT NOT NULL,
      thread_ts   TEXT NOT NULL,
      state       TEXT NOT NULL,
      attempts    INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 26) db.exec("PRAGMA user_version = 26;");
};

/**
 * Migration v24: per-role policy edited from the dashboard.
 *
 * One row per role that has been edited; a role with no row is on and denies
 * nothing beyond what the code already denies it. The lists are JSON arrays.
 * The owner's row, should one ever be written, is ignored by the domain.
 */
const migrateRolePolicies = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS role_policies (
      role               TEXT PRIMARY KEY,
      enabled            INTEGER NOT NULL DEFAULT 1,
      denied_commands    TEXT NOT NULL DEFAULT '[]',
      denied_tools       TEXT NOT NULL DEFAULT '[]',
      denied_mcp_servers TEXT NOT NULL DEFAULT '[]',
      updated_by         TEXT NOT NULL DEFAULT '',
      updated_at         INTEGER NOT NULL DEFAULT 0
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 24) db.exec("PRAGMA user_version = 24;");
};

/**
 * Migration v25: voice drift the inner child steered.
 *
 * One row per drifted reply, UNIQUE on (channel, reply key) so the same reply
 * is nudged at most once. The reply key is the Slack ts of the drifted reply
 * when it could be found, else `m<message id>`. Everything the owner reviews
 * afterwards is here: the rule broken, the excerpt, the nudge sent, the log
 * message, and what the session answered. `outcome` runs
 * `steering -> corrected|no_change|no_reply|failed`.
 */
const migrateDriftEvents = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS drift_events (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id     TEXT NOT NULL,
      thread_ts      TEXT NOT NULL,
      reply_key      TEXT NOT NULL,
      reply_ts       TEXT NOT NULL DEFAULT '',
      rules          TEXT NOT NULL,
      excerpt        TEXT NOT NULL DEFAULT '',
      nudge          TEXT NOT NULL DEFAULT '',
      log_channel    TEXT NOT NULL DEFAULT '',
      log_ts         TEXT NOT NULL DEFAULT '',
      steered_at     INTEGER NOT NULL DEFAULT 0,
      follow_up_text TEXT NOT NULL DEFAULT '',
      follow_up_ts   TEXT NOT NULL DEFAULT '',
      outcome        TEXT NOT NULL DEFAULT 'steering',
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      UNIQUE (channel_id, reply_key)
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_drift_events_steered ON drift_events (steered_at);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 25) db.exec("PRAGMA user_version = 25;");
};

/**
 * Migration v23: calls from the GitHub App.
 *
 * `github_app_deliveries` is the webhook's queue and its dedupe: one row per
 * `X-GitHub-Delivery` that was a real call, so a redelivery after a restart is
 * recognised and never run twice, and a call that arrived while a restart was
 * draining waits on its row for the next process. The request itself is kept
 * only until it is handled - this database is committed, and a private repo's
 * comment has no business in git. `github_app_threads` binds the Slack thread a
 * call runs in to the issue/PR it came from, which is what lets a turn post its
 * answer back to THAT issue and nowhere else.
 */
const migrateGithubApp = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_app_deliveries (
      id            TEXT PRIMARY KEY,
      trigger       TEXT NOT NULL DEFAULT '',
      state         TEXT NOT NULL DEFAULT 'pending',
      slack_channel TEXT NOT NULL DEFAULT '',
      slack_ts      TEXT NOT NULL DEFAULT '',
      received_at   INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_github_app_deliveries_state ON github_app_deliveries (state, received_at);");
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_app_threads (
      channel_id      TEXT NOT NULL,
      thread_ts       TEXT NOT NULL,
      repo            TEXT NOT NULL,
      number          INTEGER NOT NULL,
      installation_id INTEGER NOT NULL,
      comments        INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 23) db.exec("PRAGMA user_version = 23;");
};

/**
 * Migration v22: the memory adapter lives in the database.
 *
 * It used to be a directory under `data/adapter`, written by the bot and
 * committed by hand - so the folder in git drifted from what the bot actually
 * knew, and looked like a stale copy of memory that had moved to the DB. One
 * row per adapter file now, keyed by its relative path. The directory the
 * prompt points at is a mirror rendered from these rows, never edited.
 */
const migrateAdapterFiles = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS adapter_files (
      path    TEXT PRIMARY KEY,
      content TEXT NOT NULL
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 22) db.exec("PRAGMA user_version = 22;");
};

/**
 * Migration v21: a workflow's front and its worker.
 *
 * Human messages in a workflow thread go to a front session of their own, so
 * "status?" is answered while a step runs. `front_session_id` is that session,
 * claimed on its first turn. `steers` holds what the front passed on that the
 * worker has not seen yet (JSON), so a restart does not lose it, and
 * `worker_replies` keeps the worker's last few replies for the front's digest.
 */
const migrateWorkflowFront = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(workflows)").all();
  if (!cols.some((c) => c.name === "front_session_id")) {
    db.exec("ALTER TABLE workflows ADD COLUMN front_session_id TEXT");
    db.exec("ALTER TABLE workflows ADD COLUMN steers TEXT NOT NULL DEFAULT '[]'");
    db.exec("ALTER TABLE workflows ADD COLUMN worker_replies TEXT NOT NULL DEFAULT '[]'");
  }
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 21) db.exec("PRAGMA user_version = 21;");
};

/**
 * Migration v20: workflows that carry on by themselves.
 *
 * A turn that asks to continue records who the next step runs as, so a
 * restart between two steps resumes the chain instead of dropping it. The
 * count of steps taken on its own is what the cap is checked against.
 */
const migrateWorkflowContinue = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(workflows)").all();
  if (!cols.some((c) => c.name === "continue_as")) {
    db.exec("ALTER TABLE workflows ADD COLUMN continue_as TEXT");
    db.exec("ALTER TABLE workflows ADD COLUMN continue_seq INTEGER NOT NULL DEFAULT 0");
    db.exec("ALTER TABLE workflows ADD COLUMN auto_turns INTEGER NOT NULL DEFAULT 0");
  }
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 20) db.exec("PRAGMA user_version = 20;");
};

/**
 * Migration v19: modals the brain built, waiting for a click to open them.
 *
 * A turn cannot open a modal - only a click carries the trigger_id - so the
 * view is stored first and the button names it. Kept in the database rather
 * than in memory so a button posted before a restart still opens.
 */
const migrateKitViews = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kit_views (
      id         TEXT PRIMARY KEY,
      view       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 19) db.exec("PRAGMA user_version = 19;");
};

/**
 * Migration v18: threads it was told to stop following.
 *
 * A thread that starts as one person and the bot is followed by itself. Once
 * the owner turns that off, the next one-on-one line must not quietly turn it
 * back on, so the "off" is a row of its own rather than a missing follow.
 */
const migrateUnfollowedThreads = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS unfollowed_threads (
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 18) db.exec("PRAGMA user_version = 18;");
};

/**
 * Migration v17: defects the inner child found in the bot itself.
 *
 * `fingerprint` is unique so the same defect is filed once, whatever the
 * triage calls it next time. `state` runs
 * `queued -> fixing -> fixed|not_fixed|failed`: one fix runs at a time.
 */
const migrateSelfIssues = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS self_issues (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint    TEXT NOT NULL UNIQUE,
      title          TEXT NOT NULL,
      severity       TEXT NOT NULL,
      evidence       TEXT NOT NULL DEFAULT '',
      source_channel TEXT NOT NULL,
      source_thread  TEXT NOT NULL DEFAULT '',
      fix_channel    TEXT NOT NULL DEFAULT '',
      fix_thread     TEXT NOT NULL DEFAULT '',
      state          TEXT NOT NULL DEFAULT 'queued',
      started_at     INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 17) db.exec("PRAGMA user_version = 17;");
};

/**
 * Migration v16: reminders people asked for.
 *
 * A time and a line to post, nothing else - no predicate, no turn. `due_at`
 * is indexed for the same reason `watches.next_at` is: the timer asks "what is
 * due" on every tick for as long as the bot is up.
 */
const migrateReminders = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reminders (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id  TEXT NOT NULL,
      thread_ts   TEXT NOT NULL DEFAULT '',
      created_by  TEXT NOT NULL,
      targets     TEXT NOT NULL,
      text        TEXT NOT NULL,
      due_at      INTEGER NOT NULL,
      state       TEXT NOT NULL DEFAULT 'waiting',
      attempts    INTEGER NOT NULL DEFAULT 0,
      last_error  TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders (state, due_at);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 16) db.exec("PRAGMA user_version = 16;");
};

/**
 * Migration v15: threads it was ASKED to follow.
 *
 * Following was ownership and nothing else - a reply under a thread the bot
 * opened is addressed to it, anything else needs a tag. That is the right
 * default for a room it is a guest in, and it is not what somebody means by
 * "auto reply to this thread": they are pointing at a conversation started by
 * a person, and asking the bot to keep up with it without being tagged on
 * every line. Asked for that twice, it answered "I can't auto-reply to every
 * message in a thread", which was true and useless.
 *
 * One row per thread, added deliberately and removed the same way. There is
 * no expiry: a thread that goes quiet costs nothing, and a follow that
 * silently lapsed would be worse than one that has to be turned off.
 */
const migrateFollowedThreads = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS followed_threads (
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      added_by   TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 15) db.exec("PRAGMA user_version = 15;");
};

/**
 * Migration v14: things the bot is waiting for.
 *
 * A turn cannot wait - it ends - so anything promised "once the build is done"
 * never happened, and the thread sat on "waiting on it before promoting" until
 * a person came back. The row outlives the turn: a predicate polled on a timer
 * outside any session, and a follow-up turn when it finally passes.
 *
 * `next_at` is indexed because the poller asks one question on every tick -
 * what is due - and asks it for as long as the bot is up.
 */
const migrateWatches = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS watches (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id    TEXT NOT NULL,
      thread_ts     TEXT NOT NULL,
      slack_user_id TEXT NOT NULL,
      note          TEXT NOT NULL,
      check_cmd     TEXT NOT NULL DEFAULT '',
      every_ms      INTEGER NOT NULL,
      deadline_at   INTEGER NOT NULL,
      next_at       INTEGER NOT NULL,
      state         TEXT NOT NULL DEFAULT 'waiting',
      attempts      INTEGER NOT NULL DEFAULT 0,
      errors        INTEGER NOT NULL DEFAULT 0,
      last_error    TEXT NOT NULL DEFAULT '',
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_watches_due ON watches (state, next_at);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 14) db.exec("PRAGMA user_version = 14;");
};

/**
 * Migration v13: how each turn ENDED.
 *
 * Nothing recorded this. A command's outcome went to `command_log`, a run's
 * tokens now go to `llm_usage`, and the live registry knows what is in flight -
 * but a chat turn that failed left only a line on stderr and an apology in a
 * thread, so "what went wrong this afternoon, and where" could not be answered
 * at all without reading the log by hand.
 *
 * The request text is kept (truncated) rather than looked up in `messages`,
 * because the one thing worth doing with a failed turn is running it again,
 * and a retry that depends on a table a `forget` can empty is a retry that
 * stops working exactly when someone needs it.
 */
const migrateTurnLog = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS turn_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id        TEXT NOT NULL DEFAULT '',
      channel_id    TEXT NOT NULL,
      thread_ts     TEXT NOT NULL DEFAULT '',
      slack_user_id TEXT NOT NULL DEFAULT '',
      kind          TEXT NOT NULL DEFAULT 'chat',
      request       TEXT NOT NULL DEFAULT '',
      outcome       TEXT NOT NULL DEFAULT 'ok',
      error         TEXT NOT NULL DEFAULT '',
      started_at    INTEGER NOT NULL,
      ended_at      INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_turn_log_time ON turn_log (ended_at);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_turn_log_thread ON turn_log (channel_id, thread_ts);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 13) db.exec("PRAGMA user_version = 13;");
};

/**
 * Migration v12: what each run of the model consumed.
 *
 * Every turn spawns a CLI process, a long review runs for ten minutes, and
 * nothing anywhere recorded what any of it came to - not per person, not per
 * command, not in total. Asked what it was still bad at, the bot put this
 * first: "no dashboard says what the tokens cost, per person or per command".
 *
 * `cost_usd` is the CLI's own list-price figure. On a subscription credential
 * nobody is invoiced it, so it measures consumption rather than money, and
 * `payer` records whose credential carried it: the bot's own, the caller's
 * token (a review), or the host login (a ticket).
 */
const migrateLlmUsage = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_usage (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      slack_user_id TEXT NOT NULL DEFAULT '',
      kind          TEXT NOT NULL DEFAULT 'chat',
      channel_id    TEXT NOT NULL DEFAULT '',
      model         TEXT NOT NULL DEFAULT '',
      payer         TEXT NOT NULL DEFAULT 'bot',
      input_tokens  INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read    INTEGER NOT NULL DEFAULT 0,
      cache_write   INTEGER NOT NULL DEFAULT 0,
      cost_usd      REAL NOT NULL DEFAULT 0,
      duration_ms   INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_llm_usage_time ON llm_usage (created_at);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 12) db.exec("PRAGMA user_version = 12;");
};

/**
 * Migration v11: adapter revisions.
 *
 * Memory moved out of the `learnings` table and into a checked directory, so
 * every change to it is now a commit that can be read back and undone. The
 * table stores a whole snapshot rather than a diff: an adapter is a few dozen
 * small text files, and a revert that cannot itself fail is worth far more
 * than the bytes it saves.
 */
const migrateAdapterRevisions = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS adapter_revisions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL DEFAULT '',
      reason     TEXT NOT NULL DEFAULT '',
      files      TEXT NOT NULL
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 11) db.exec("PRAGMA user_version = 11;");
};

/**
 * Migration v10: a session records the rules it was opened under.
 *
 * The system prompt is sent on every turn, but a resumed session also carries
 * everything it has already said, and that wins. A rule change therefore never
 * reached a thread that was already running - verifiably correct prompt, old
 * behaviour, three times over. A session whose rules have changed is dropped
 * and reopened instead.
 */
const migrateSessionPromptHash = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(thread_sessions)").all();
  if (cols.some((c) => c.name === "prompt_hash")) return;
  db.exec("ALTER TABLE thread_sessions ADD COLUMN prompt_hash TEXT NOT NULL DEFAULT ''");
  db.exec("PRAGMA user_version = 10;");
};

/**
 * Migration v9: one CLI session per Slack thread.
 *
 * A thread is one conversation, so it gets one session that the model keeps its
 * context and its files in, instead of a cold start replayed from the bot's own
 * transcript every turn.
 *
 * Keyed by tier as well as thread, and not by accident: full-access and
 * sandboxed roles run the CLI in different working directories, and the CLI
 * stores a session under the directory it ran in - so a sandboxed turn could
 * not resume a full-access session even if we wanted it to, and wanting it to
 * would hand a pal whatever an admin's session had read.
 */
const migrateThreadSessions = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_sessions (
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      tier       TEXT NOT NULL,
      session_id TEXT NOT NULL,
      last_ts    TEXT NOT NULL DEFAULT '',
      turns      INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      used_at    INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts, tier)
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_thread_sessions_used ON thread_sessions (used_at DESC);");
  db.exec("PRAGMA user_version = 9;");
};

/**
 * Migration v8: an access request can be put to several people.
 *
 * Admins decide these as well as the owner, and a DM only the owner can see is
 * not something an admin can react to - so each notice is its own row and a
 * reaction on any of them resolves the request.
 */
const migrateAccessNotices = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_request_notices (
      request_id INTEGER NOT NULL,
      channel    TEXT NOT NULL,
      ts         TEXT NOT NULL,
      PRIMARY KEY (channel, ts)
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_access_notices_request ON access_request_notices (request_id);");
  db.exec("PRAGMA user_version = 8;");
};

/**
 * Migration v7: commands held for approval.
 *
 * A rate-limited role does not simply get refused - the command is parked here
 * and the owner is asked. `notice_ts` is the message carrying the buttons, so a
 * click finds its way back to what it was approving.
 */
const migrateCommandApprovals = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS command_approvals (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      slack_user_id  TEXT NOT NULL,
      display_name   TEXT NOT NULL DEFAULT '',
      channel_id     TEXT NOT NULL,
      thread_ts      TEXT NOT NULL DEFAULT '',
      line           TEXT NOT NULL,
      notice_channel TEXT NOT NULL DEFAULT '',
      notice_ts      TEXT NOT NULL DEFAULT '',
      status         TEXT NOT NULL DEFAULT 'pending',
      decided_by     TEXT NOT NULL DEFAULT '',
      created_at     INTEGER NOT NULL,
      decided_at     INTEGER
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_command_approvals_status ON command_approvals (status, id DESC);");
  db.exec("PRAGMA user_version = 7;");
};

/**
 * Migration v6: pending access requests.
 *
 * Someone the bot does not know is not turned away any more - the owner is
 * asked. `notice_ts` is the DM the owner reacts on, which is how a reaction
 * finds its way back to the person who is waiting.
 */
const migrateAccessRequests = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_requests (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      slack_user_id TEXT NOT NULL,
      display_name  TEXT NOT NULL DEFAULT '',
      channel_id    TEXT NOT NULL,
      thread_ts     TEXT NOT NULL DEFAULT '',
      asked         TEXT NOT NULL DEFAULT '',
      notice_channel TEXT NOT NULL DEFAULT '',
      notice_ts     TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'pending',
      created_at    INTEGER NOT NULL,
      decided_at    INTEGER
    );
  `);
  // One open request per person; decided ones stay for the record.
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_access_requests_pending
      ON access_requests (slack_user_id) WHERE status = 'pending';
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_access_requests_notice
      ON access_requests (notice_channel, notice_ts);
  `);
  db.exec("PRAGMA user_version = 6;");
};

/**
 * Migration v5: long-running workflow sessions.
 *
 * One row per thread that is driving a durable CLI session. `session_id` is the
 * id the CLI was started with, so the session survives a bot restart: the next
 * message in that thread resumes it.
 */
const migrateWorkflows = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflows (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id  TEXT NOT NULL,
      thread_ts   TEXT NOT NULL,
      session_id  TEXT NOT NULL,
      task        TEXT NOT NULL,
      started_by  TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'active',
      turns       INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `);
  // At most one live workflow per thread; stopped ones stay for the record.
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflows_active
      ON workflows (channel_id, thread_ts) WHERE status = 'active';
  `);
  db.exec("PRAGMA user_version = 5;");
};

/**
 * Migration v4: remember which thread a turn belongs to.
 *
 * Memory used to be keyed by channel alone, so every thread in a channel (and
 * every separate DM exchange, since the bot always replies in a thread) shared
 * one window and bled into the others. Rows written before this have an empty
 * thread and simply fall out of scope.
 */
const migrateThreadTs = (db: Database): void => {
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(messages)").all();
  if (!columns.some((c) => c.name === "thread_ts")) {
    db.exec("ALTER TABLE messages ADD COLUMN thread_ts TEXT NOT NULL DEFAULT '';");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_thread_time
      ON messages (channel_id, thread_ts, id);
  `);
  db.exec("PRAGMA user_version = 4;");
};

/**
 * Migration v3: remember which Slack message a stored turn came from, so the bot
 * can point at earlier messages in the conversation (reacting to them, say).
 * Rows written before this have an empty ts and are simply not addressable.
 */
const migrateSlackTs = (db: Database): void => {
  // Keyed off the column itself, not user_version: a fresh database already gets
  // it from CREATE TABLE, an existing one needs the ALTER.
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(messages)").all();
  if (!columns.some((c) => c.name === "slack_ts")) {
    db.exec("ALTER TABLE messages ADD COLUMN slack_ts TEXT NOT NULL DEFAULT '';");
  }
  db.exec("PRAGMA user_version = 3;");
};

/**
 * Migration v2: older databases created `allowed_users` with a CHECK constraint
 * limiting roles to owner/admin/member. Rebuild the table without the CHECK and
 * map the legacy `member` role to `pal`.
 */
const migrateRoles = (db: Database): void => {
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version >= 2) return;

  db.exec("BEGIN");
  try {
    db.exec(`
      CREATE TABLE allowed_users_v2 (
        slack_id     TEXT PRIMARY KEY,
        role         TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        added_by     TEXT NOT NULL DEFAULT 'system',
        created_at   INTEGER NOT NULL
      );
    `);
    db.exec(`
      INSERT INTO allowed_users_v2 (slack_id, role, display_name, added_by, created_at)
      SELECT slack_id, CASE role WHEN 'member' THEN 'pal' ELSE role END, display_name, added_by, created_at
      FROM allowed_users;
    `);
    db.exec("DROP TABLE allowed_users;");
    db.exec("ALTER TABLE allowed_users_v2 RENAME TO allowed_users;");
    db.exec("PRAGMA user_version = 2;");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
};

/**
 * Migration v46: skill drafts the learning harvest proposes.
 *
 * One row per proposal, kept after the decision: a rejected row is how the same
 * skill is never raised again, and `fingerprint` (name + text) is how the same
 * draft is never asked twice. `base` is the skill file the draft was written
 * against ('' for a new skill), so an approval is refused if it changed since.
 */
const migrateSkillDrafts = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_drafts (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint        TEXT NOT NULL,
      name               TEXT NOT NULL,
      content            TEXT NOT NULL,
      base               TEXT,
      state              TEXT NOT NULL DEFAULT 'pending',
      source_channel     TEXT NOT NULL DEFAULT '',
      source_thread_ts   TEXT NOT NULL DEFAULT '',
      notice_channel     TEXT NOT NULL DEFAULT '',
      notice_ts          TEXT NOT NULL DEFAULT '',
      notice_fingerprint TEXT NOT NULL DEFAULT '',
      created_at         INTEGER NOT NULL,
      decided_at         INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_skill_drafts_fingerprint ON skill_drafts (fingerprint);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 46) db.exec("PRAGMA user_version = 46;");
};

/**
 * Migration v47: whether a person wrote a turn's request.
 *
 * `typed` is set when `respond` logs the turn, from the flags the inbound
 * message carries (not started by the bot: no trigger, not unprompted, not an
 * auto-continue), because the text alone cannot say: a hand-back or a nudge
 * the bot wrote to itself reads like any message. Rows from before it are 0,
 * so the learning harvest never reviews them.
 */
const migrateTurnTyped = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(turn_log)").all().map((c) => c.name);
  if (!cols.includes("typed")) db.exec("ALTER TABLE turn_log ADD COLUMN typed INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 47) db.exec("PRAGMA user_version = 47;");
};

/**
 * Migration v48: a watch remembers who set it and where its fired turn may write.
 *
 * A fired watch's turn has no owner rights, so a watch the owner set to post somewhere else could never do it. `created_by` is
 * the owner's id when the watch was created in the owner's own turn (empty otherwise), `write_targets` the channels and threads
 * that turn named, as JSON (`domain/writeTargets.ts`). Both default to empty, so every row from before the migration fires as it
 * always did.
 */
const migrateWatchWriteTargets = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().map((c) => c.name);
  if (!cols.includes("created_by")) db.exec("ALTER TABLE watches ADD COLUMN created_by TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("write_targets")) db.exec("ALTER TABLE watches ADD COLUMN write_targets TEXT NOT NULL DEFAULT ''");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 48) db.exec("PRAGMA user_version = 48;");
};

/**
 * Migration v49: threads the bot was told to stay out of.
 *
 * One row per muted thread, added and removed deliberately (`mute`, `mute
 * off`), no expiry. It lives apart from `followed_threads`: a mute suppresses
 * a follow without deleting it, so lifting the mute brings the follow back.
 */
const migrateMutedThreads = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS muted_threads (
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      muted_by   TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 49) db.exec("PRAGMA user_version = 49;");
};

/**
 * Migration v50: a watch re-armed by a watch's fired turn remembers that watch.
 *
 * `parent_watch_id` is the id of the watch whose fired turn set this one and handed it (a subset of) its grant, so a cross-channel
 * write can be traced back along a re-arm chain. 0 for every other watch, and every row from before the column.
 */
const migrateWatchParent = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().map((c) => c.name);
  if (!cols.includes("parent_watch_id")) db.exec("ALTER TABLE watches ADD COLUMN parent_watch_id INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 50) db.exec("PRAGMA user_version = 50;");
};

/**
 * Migration v51: the status messages a turn has posted and not yet taken down.
 *
 * A turn shows its tool steps in one message of their own, deleted (or
 * collapsed to its failures) when the turn ends. A process that dies in
 * between leaves that message behind for good, so each one is written here
 * when it is posted and removed when it is finished; whatever a boot finds
 * here belongs to a process that no longer exists and is swept.
 */
const migrateStatusMessages = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS status_messages (
      channel_id TEXT NOT NULL,
      ts         TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 51) db.exec("PRAGMA user_version = 51;");
};

/**
 * Migration v52: which stored turns came from an allowlisted bot.
 *
 * A bot that posts with a person's user token arrives as that person
 * (`ACCEPTED_BOT_IDS`). The turn's context marks it "via bot" so the model
 * can tell the post from the person themself, and history is rebuilt from
 * this table on every turn, so the mark is stored with the message.
 */
const migrateMessageViaBot = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(messages)").all();
  if (!cols.some((c) => c.name === "via_bot")) {
    db.exec("ALTER TABLE messages ADD COLUMN via_bot INTEGER NOT NULL DEFAULT 0;");
  }
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 52) db.exec("PRAGMA user_version = 52;");
};

/**
 * Migration v53: PRs followed for review rounds.
 *
 * One row per PR that had a quick review: the head the last round reviewed
 * (`last_head`, the base of the next delta), the last head the poll dealt with
 * whether or not a review came of it (`handled_head`, so it is never retried),
 * the round number, who asked (whose token pays), as which identity the
 * comments go out and the Slack thread they go to. `observed_head` and
 * `observed_at` carry the quiet period of a new push, `last_push_at` the idle
 * window, and `running` is the guard that keeps two rounds of one PR from
 * running at once. A new table, so a rerun is a no-op.
 */
const migrateReviewRounds = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_rounds (
      pr_key        TEXT PRIMARY KEY,
      url           TEXT NOT NULL,
      repo          TEXT NOT NULL,
      number        INTEGER NOT NULL,
      identity      TEXT NOT NULL,
      actor_slack   TEXT NOT NULL,
      channel_id    TEXT NOT NULL,
      thread_ts     TEXT NOT NULL,
      last_head     TEXT NOT NULL,
      handled_head  TEXT NOT NULL,
      round         INTEGER NOT NULL,
      observed_head TEXT NOT NULL DEFAULT '',
      observed_at   INTEGER NOT NULL DEFAULT 0,
      last_push_at  INTEGER NOT NULL,
      status        TEXT NOT NULL DEFAULT 'following',
      stop_reason   TEXT NOT NULL DEFAULT '',
      running       INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_review_rounds_status ON review_rounds (status);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 53) db.exec("PRAGMA user_version = 53;");
};

/**
 * The coordinator's own state (domain/coordinator.ts): the day's digest lines and
 * dedupe marks (`coordinator_actions`), the one message the digest is edited on
 * (`coordinator_digest`), what the day's ticks cost (`coordinator_usage`, one row per
 * local day) and the walls it raised to the owner
 * (`coordinator_blockers`, one row per key, so the same non-prod one is never
 * put twice).
 *
 * Migration v55. v54 created these as `<personal name>_actions` / `_digest` /
 * `_blockers` before the feature was made generic, so on an upgrade the tables are
 * RENAMED, rows and ids kept, and the old index names are replaced. Every step
 * checks what exists, so a rerun is a no-op: no legacy table (a new database, or
 * already renamed) only creates what is missing; both generations present (a rename
 * that was cut short, or a database that was run by a build from before the rename)
 * moves the legacy rows into the new tables without losing any, then drops the legacy
 * tables: a pre-rename build recreates its tables empty, so its AUTOINCREMENT ids start
 * again from 1 and clash with ids the new tables already hold. Digest lines get fresh
 * ids (nothing points at an action id); a blocker keeps its id when it is free and
 * takes a fresh one when not (a posted button is matched on its message channel and ts
 * as well as its id, so a moved id is refused, never applied to another blocker); a key
 * the new table already has stays as it is, except that a prod flag is never lost; the
 * digest message of a day the new table already has stays.
 */
const LEGACY_COORDINATOR_TABLES = [
  ["jueki_actions", "coordinator_actions"],
  ["jueki_digest", "coordinator_digest"],
  ["jueki_blockers", "coordinator_blockers"],
] as const;

type LegacyBlockerRow = {
  id: number;
  key: string;
  kind: string;
  prod: number;
  text: string;
  state: string;
  notice_channel: string;
  notice_ts: string;
  raised_count: number;
  last_raised_at: number;
  handled_at: number;
  created_at: number;
  decided_at: number;
};

/** Both generations exist: move the legacy rows over (see the comment above for the rules). */
const mergeLegacyCoordinatorRows = (db: Database, legacy: string): void => {
  if (legacy === "jueki_actions") {
    db.exec("INSERT INTO coordinator_actions (day, at, kind, ref, line) SELECT day, at, kind, ref, line FROM jueki_actions ORDER BY id;");
  } else if (legacy === "jueki_digest") {
    db.exec("INSERT OR IGNORE INTO coordinator_digest (day, channel, ts) SELECT day, channel, ts FROM jueki_digest;");
  } else {
    const byKey = db.query<{ id: number; prod: number }, [string]>("SELECT id, prod FROM coordinator_blockers WHERE key = ?");
    const byId = db.query<{ id: number }, [number]>("SELECT id FROM coordinator_blockers WHERE id = ?");
    const raiseProd = db.query("UPDATE coordinator_blockers SET prod = 1 WHERE id = ?");
    const insert = db.query(
      `INSERT INTO coordinator_blockers
         (id, key, kind, prod, text, state, notice_channel, notice_ts, raised_count, last_raised_at, handled_at, created_at, decided_at)
       VALUES ($id, $key, $kind, $prod, $text, $state, $notice_channel, $notice_ts, $raised_count, $last_raised_at, $handled_at, $created_at, $decided_at)`,
    );
    for (const r of db.query<LegacyBlockerRow, []>("SELECT * FROM jueki_blockers ORDER BY id").all()) {
      const same = byKey.get(r.key);
      if (same) {
        if (r.prod > same.prod) raiseProd.run(same.id);
        continue;
      }
      insert.run({
        $id: byId.get(r.id) ? null : r.id,
        $key: r.key,
        $kind: r.kind,
        $prod: r.prod,
        $text: r.text,
        $state: r.state,
        $notice_channel: r.notice_channel,
        $notice_ts: r.notice_ts,
        $raised_count: r.raised_count,
        $last_raised_at: r.last_raised_at,
        $handled_at: r.handled_at,
        $created_at: r.created_at,
        $decided_at: r.decided_at,
      });
    }
  }
};

const migrateCoordinator = (db: Database): void => {
  const tableExists = (name: string): boolean =>
    db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.n === 1;

  db.exec("BEGIN");
  try {
    for (const [legacy, current] of LEGACY_COORDINATOR_TABLES) {
      if (!tableExists(legacy)) continue;
      if (!tableExists(current)) {
        db.exec(`ALTER TABLE ${legacy} RENAME TO ${current};`);
        continue;
      }
      mergeLegacyCoordinatorRows(db, legacy);
      db.exec(`DROP TABLE ${legacy};`);
    }
    db.exec(`
      DROP INDEX IF EXISTS idx_jueki_actions_day;
      DROP INDEX IF EXISTS idx_jueki_actions_ref;
      CREATE TABLE IF NOT EXISTS coordinator_actions (
        id    INTEGER PRIMARY KEY AUTOINCREMENT,
        day   TEXT NOT NULL,
        at    INTEGER NOT NULL,
        kind  TEXT NOT NULL,
        ref   TEXT NOT NULL DEFAULT '',
        line  TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_coordinator_actions_day ON coordinator_actions (day, id);
      CREATE INDEX IF NOT EXISTS idx_coordinator_actions_ref ON coordinator_actions (kind, ref, at);
      CREATE TABLE IF NOT EXISTS coordinator_digest (
        day     TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        ts      TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS coordinator_usage (
        day    TEXT PRIMARY KEY,
        ticks  INTEGER NOT NULL DEFAULT 0,
        cost   REAL NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        last   TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS coordinator_blockers (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        key            TEXT NOT NULL UNIQUE,
        kind           TEXT NOT NULL,
        prod           INTEGER NOT NULL DEFAULT 0,
        text           TEXT NOT NULL,
        state          TEXT NOT NULL DEFAULT 'pending',
        notice_channel TEXT NOT NULL DEFAULT '',
        notice_ts      TEXT NOT NULL DEFAULT '',
        raised_count   INTEGER NOT NULL DEFAULT 0,
        last_raised_at INTEGER NOT NULL DEFAULT 0,
        handled_at     INTEGER NOT NULL DEFAULT 0,
        created_at     INTEGER NOT NULL,
        decided_at     INTEGER NOT NULL DEFAULT 0
      );
    `);
    // v57: a blocker may be about a person other than the owner (who is stuck, and where their thread is).
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(coordinator_blockers)").all().map((c) => c.name);
    for (const col of ["for_user", "channel_id", "thread_ts", "permalink", "plan"]) {
      if (!cols.includes(col)) db.exec(`ALTER TABLE coordinator_blockers ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
    }
    const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
      user_version: 0,
    };
    if (user_version < 57) db.exec("PRAGMA user_version = 57;");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
};

/**
 * Migration v55: one writer per job, and who decided a bug report.
 *
 * `writer_claims`: a row per job (`bug:<id>`, `journey:<id>`, `branch:<name>`) a writer was started for, with
 * the dispatch it runs as (empty until `worker-start` printed it), the thread that holds it, and when it ended.
 * `bug_reports.decided_by`: `coordinator` when the coordinator approved the report, so the owner's Reject can still stop it.
 */
const migrateWriterClaims = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS writer_claims (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      key         TEXT NOT NULL,
      dispatch_id TEXT NOT NULL DEFAULT '',
      channel_id  TEXT NOT NULL DEFAULT '',
      thread_ts   TEXT NOT NULL DEFAULT '',
      actor       TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      released_at INTEGER,
      released_why TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_writer_claims_key ON writer_claims (key, released_at);
    CREATE INDEX IF NOT EXISTS idx_writer_claims_dispatch ON writer_claims (dispatch_id);
  `);
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(bug_reports)").all();
  if (!cols.some((c) => c.name === "decided_by")) {
    db.exec("ALTER TABLE bug_reports ADD COLUMN decided_by TEXT NOT NULL DEFAULT ''");
  }
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 55) db.exec("PRAGMA user_version = 55;");
};

/**
 * Migration v56: the messages the coordinator posted in the owner's DM (`coordinator_posts`: the digest, a blocker
 * and each re-ask of it, a self-fix note, and the root of a thread the owner opened by addressing it by name). A reply under
 * one is routed to the coordinator's own session, so which ts are its is a lookup, never a guess from the text. A blocker
 * keeps only its latest notice ts, which is why this is its own table.
 */
const migrateCoordinatorPosts = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coordinator_posts (
      channel TEXT NOT NULL,
      ts      TEXT NOT NULL,
      kind    TEXT NOT NULL,
      at      INTEGER NOT NULL,
      PRIMARY KEY (channel, ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 56) db.exec("PRAGMA user_version = 56;");
};

/**
 * Migration v58: a watch can be critical (`watch --critical`). `critical` marks one that must never stop without a
 * successor; `alert` is where the owner's single "it stopped" DM stands for that watch and the ones re-armed from it:
 * empty = none owed, `held:turn-failed` / `held:no-successor` = owed (waiting for quiet hours to end, or for the next tick), `sent` = told once; `successor_of` names the fired critical watch a critical watch was set to follow (`watch --critical --of <id>`).
 * Additive columns with defaults, so every existing row is a plain watch and a rerun is a no-op.
 */
const migrateWatchCritical = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().map((c) => c.name);
  if (!cols.includes("critical")) db.exec("ALTER TABLE watches ADD COLUMN critical INTEGER NOT NULL DEFAULT 0");
  if (!cols.includes("alert")) db.exec("ALTER TABLE watches ADD COLUMN alert TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("successor_of")) db.exec("ALTER TABLE watches ADD COLUMN successor_of INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 58) db.exec("PRAGMA user_version = 58;");
};

/**
 * Migration v59: the audit row of every role-stamped verdict.
 *
 * A role ticket (reviewer, verifier) comments through the bot, which appends a hidden marker to the body and writes
 * one row here for the comment GitHub gave back. The merge gate counts a stamped verdict only when its marker matches the row of
 * that comment id (`domain/verdictStamp.ts`), so a marker typed by a writer finds no row.
 */
const migrateVerdictStamps = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS verdict_stamps (
      repo        TEXT NOT NULL,
      comment_id  INTEGER NOT NULL,
      pr_number   INTEGER NOT NULL,
      ticket_id   TEXT NOT NULL,
      role        TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      sha         TEXT NOT NULL,
      kind        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      body_hash   TEXT NOT NULL,
      PRIMARY KEY (repo, comment_id)
    );
    CREATE INDEX IF NOT EXISTS idx_verdict_stamps_pr ON verdict_stamps (repo, pr_number);
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 59) db.exec("PRAGMA user_version = 59;");
};

/**
 * Migration v60: a reply watch is findable by the thread it waits on, so the Slack event can fire it at once.
 *
 * `reply_channel` + `reply_root` name the thread (root ts), `reply_from` the person or bot it waits for (empty: anyone) and
 * `reply_after` the ts a message must exceed (set when armed; after a fire, the ts of the message that fired it, which the next
 * watch on that thread starts from). Additive columns with defaults, so every existing row is a watch with no thread (polled only).
 */
const migrateWatchReply = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().map((c) => c.name);
  for (const c of ["reply_channel", "reply_root", "reply_from", "reply_after"]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE watches ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_watches_reply ON watches (reply_channel, reply_root, state);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 60) db.exec("PRAGMA user_version = 60;");
};

/**
 * Migration v61: threads the owner marked as a playground (`playground on`).
 *
 * One row per thread, live until `expires_at` (ms). Stored so a restart does not end it; an expired row is simply never
 * returned and is pruned on the next write.
 */
const migratePlaygroundThreads = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS playground_threads (
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      role       TEXT NOT NULL,
      started_by TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 61) db.exec("PRAGMA user_version = 61;");
};

/**
 * Migration v62: `watches.timeouts` counts the consecutive check TIMEOUTS of a critical watch (bug #70). A timeout of a
 * critical watch does not feed `errors` (the give-up streak), so the host stalling cannot kill it; this is its own streak,
 * reset by any answer. Additive column with a default, so a rerun is a no-op.
 */
const migrateWatchTimeouts = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().map((c) => c.name);
  if (!cols.includes("timeouts")) db.exec("ALTER TABLE watches ADD COLUMN timeouts INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 62) db.exec("PRAGMA user_version = 62;");
};

/**
 * Migration v63: a coordinator blocker of kind `write-target` (bug #100) stores the watch that asked, the one place it asked to
 * post into and the exact text the owner's Approve posts there. Additive columns with defaults, so a rerun is a no-op.
 */
const migrateWriteTargetBlockers = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(coordinator_blockers)").all().map((c) => c.name);
  if (!cols.includes("watch_id")) db.exec("ALTER TABLE coordinator_blockers ADD COLUMN watch_id INTEGER NOT NULL DEFAULT 0");
  for (const col of ["target_channel", "target_thread", "post_text"]) {
    if (!cols.includes(col)) db.exec(`ALTER TABLE coordinator_blockers ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
  }
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 63) db.exec("PRAGMA user_version = 63;");
};

/**
 * Migration v64: a script loop remembers the channels its runs may post in (bug #113). `write_targets` holds the whole channels
 * named with `--to` when the loop was created, as JSON (`domain/writeTargets.ts`); they are shown on the owner's approval DM and
 * never changed after the insert. Defaults to empty, so every existing loop keeps its read-only Slack ticket; a rerun is a no-op.
 */
const migrateLoopWriteTargets = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(loops)").all().map((c) => c.name);
  if (!cols.includes("write_targets")) db.exec("ALTER TABLE loops ADD COLUMN write_targets TEXT NOT NULL DEFAULT ''");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 64) db.exec("PRAGMA user_version = 64;");
};

/**
 * Migration v65: turn routing by kind (issue #260). `thread_sessions.ctx_tokens` is the per-call context of the last turn
 * run on the session, so one past the size budget is rotated at the next turn's start; a claim resets it. Each `llm_usage`
 * row says what kind of turn it was (`person`, `watch`, ...), how its context was built (`resume`, `cold`, `fresh`,
 * `rotated`), its per-call context tokens and whether it was a fresh turn's escalation to the full session. Additive
 * columns with defaults (old rows read as unknown), so a rerun is a no-op. `thread_sessions.carry`: what fresh turns were
 * handed and answered outside the thread's session, handed to its next run and cleared by `touch`.
 */
const migrateTurnRouting = (db: Database): void => {
  const sessionCols = db.query<{ name: string }, []>("PRAGMA table_info(thread_sessions)").all().map((c) => c.name);
  if (!sessionCols.includes("ctx_tokens")) db.exec("ALTER TABLE thread_sessions ADD COLUMN ctx_tokens INTEGER");
  if (!sessionCols.includes("carry")) db.exec("ALTER TABLE thread_sessions ADD COLUMN carry TEXT");
  const usageCols = db.query<{ name: string }, []>("PRAGMA table_info(llm_usage)").all().map((c) => c.name);
  if (!usageCols.includes("turn_kind")) db.exec("ALTER TABLE llm_usage ADD COLUMN turn_kind TEXT NOT NULL DEFAULT ''");
  if (!usageCols.includes("context_mode")) db.exec("ALTER TABLE llm_usage ADD COLUMN context_mode TEXT NOT NULL DEFAULT ''");
  if (!usageCols.includes("context_tokens")) db.exec("ALTER TABLE llm_usage ADD COLUMN context_tokens INTEGER NOT NULL DEFAULT 0");
  if (!usageCols.includes("escalated")) db.exec("ALTER TABLE llm_usage ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 65) db.exec("PRAGMA user_version = 65;");
};

/**
 * Migration v66: the durable job engine (issue #261, step 1).
 *
 * `jobs` is one row per thing the bot is waiting on through the engine; step 1 has one kind, `worker` (a `watch worker` row it
 * adopted, `watch_id`). `step` is where it stands: waiting for an event, backing off after errors, owed a turn, or done.
 * `payload` is JSON the row cannot hold (the chain of dispatches a hand-on was followed through). `job_events` is every event
 * seen, deduped by `event_key` (`INSERT OR IGNORE`): a re-poll that sees the same finish records nothing new. `applied_at` is
 * NULL until its handler ran. Additive: no existing table changes, and with `JOB_ENGINE=off` nothing reads or writes these.
 */
const migrateJobs = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT    NOT NULL,
      watch_id    INTEGER NOT NULL UNIQUE,
      subject     TEXT    NOT NULL DEFAULT '',
      step        TEXT    NOT NULL DEFAULT 'wait-for-event' CHECK (step IN ('wait-for-event', 'timer', 'run-turn', 'done')),
      payload     TEXT    NOT NULL DEFAULT '{}',
      next_at     INTEGER NOT NULL DEFAULT 0,
      errors      INTEGER NOT NULL DEFAULT 0,
      last_error  TEXT    NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_step_next ON jobs(step, next_at);
    CREATE TABLE IF NOT EXISTS job_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id      INTEGER NOT NULL,
      event_key   TEXT    NOT NULL UNIQUE,
      kind        TEXT    NOT NULL,
      body        TEXT    NOT NULL DEFAULT '',
      seen_check  TEXT    NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      applied_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_job_events_pending ON job_events(job_id, applied_at);
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? { user_version: 0 };
  if (user_version < 66) db.exec("PRAGMA user_version = 66;");
};
