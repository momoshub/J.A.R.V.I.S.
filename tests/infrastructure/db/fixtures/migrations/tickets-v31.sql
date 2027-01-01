-- A database at v31: worker_tickets exists in its v30 shape with rows and no bound_at. v32 adds the column and backfills
-- it (expires_at - ttl_ms) for a ticket that was bound to a dispatch, and leaves an unbound one at 0. Synthetic ids only.
CREATE TABLE allowed_users (
  slack_id     TEXT PRIMARY KEY,
  role         TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  added_by     TEXT NOT NULL DEFAULT 'system',
  created_at   INTEGER NOT NULL
);
INSERT INTO allowed_users VALUES ('U0OWNER', 'owner', 'Owner', 'system', 1000);
CREATE TABLE worker_tickets (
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
INSERT INTO worker_tickets VALUES ('hash-bound', 'tk1', 'U0OWNER', 'C0TEST', '1.0001', 'example/repo', 'pr-create', 600000, 'ctx_bound', 5000, 605000, NULL);
INSERT INTO worker_tickets VALUES ('hash-free', 'tk2', 'U0OWNER', 'C0TEST', '1.0002', 'example/repo', 'comment', 600000, '', 6000, 606000, NULL);
PRAGMA user_version = 31;
