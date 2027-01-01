-- A database at v54: the coordinator tables still under their legacy names, with rows, and no coordinator_* tables.
-- The v57 step renames them (rows and ids kept) and adds the v57 columns. Synthetic ids only.
CREATE TABLE allowed_users (slack_id TEXT PRIMARY KEY, role TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '', added_by TEXT NOT NULL DEFAULT 'system', created_at INTEGER NOT NULL);
INSERT INTO allowed_users VALUES ('U0OWNER', 'owner', 'Owner', 'system', 1000);
CREATE TABLE jueki_actions (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  day   TEXT NOT NULL,
  at    INTEGER NOT NULL,
  kind  TEXT NOT NULL,
  ref   TEXT NOT NULL DEFAULT '',
  line  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_jueki_actions_day ON jueki_actions (day, id);
CREATE INDEX idx_jueki_actions_ref ON jueki_actions (kind, ref, at);
CREATE TABLE jueki_digest (day TEXT PRIMARY KEY, channel TEXT NOT NULL, ts TEXT NOT NULL);
CREATE TABLE jueki_blockers (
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
INSERT INTO jueki_actions (day, at, kind, ref, line) VALUES ('2026-11-27', 5, 'line', '', 'closed journey #4'), ('', 9, 'nudge', 'journey:3', '');
INSERT INTO jueki_digest (day, channel, ts) VALUES ('2026-11-27', 'D0TEST', '7.7');
INSERT INTO jueki_blockers (key, kind, prod, text, state, notice_channel, notice_ts, raised_count, created_at) VALUES ('deploy', 'prod-write', 1, 'deploy to prod', 'pending', 'D0TEST', '8.8', 2, 3), ('ask', 'decision', 0, 'pick one', 'handled', '', '', 1, 4);
PRAGMA user_version = 54;
