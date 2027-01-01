-- The oldest database shape: the base tables as they were first created, before any numbered step ran.
-- allowed_users still has the owner/admin/member CHECK (v2 rebuilds it and maps member to pal), messages has no
-- slack_ts/thread_ts (v3, v4) and learnings none of its later columns (v35, v39, v40, v45). Synthetic ids only.
CREATE TABLE allowed_users (
  slack_id     TEXT PRIMARY KEY,
  role         TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  display_name TEXT NOT NULL DEFAULT '',
  added_by     TEXT NOT NULL DEFAULT 'system',
  created_at   INTEGER NOT NULL
);
CREATE TABLE messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id    TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content       TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_messages_channel_time ON messages (channel_id, id);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE learnings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  content    TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL
);
CREATE TABLE command_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slack_user_id TEXT NOT NULL,
  command       TEXT NOT NULL,
  args          TEXT NOT NULL DEFAULT '',
  channel_id    TEXT NOT NULL DEFAULT '',
  ok            INTEGER NOT NULL DEFAULT 1,
  result        TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);
INSERT INTO allowed_users VALUES ('U0OWNER', 'owner', 'Owner', 'system', 1000);
INSERT INTO allowed_users VALUES ('U0ADMIN', 'admin', 'Admin', 'U0OWNER', 1001);
INSERT INTO allowed_users VALUES ('U0USER', 'member', 'Member', 'U0OWNER', 1002);
INSERT INTO messages (channel_id, slack_user_id, role, content, created_at) VALUES ('C0TEST', 'U0USER', 'user', 'hello', 2000);
INSERT INTO messages (channel_id, slack_user_id, role, content, created_at) VALUES ('C0TEST', 'U0USER', 'assistant', 'hi', 2001);
INSERT INTO settings VALUES ('bot_name', 'Test');
INSERT INTO learnings (content, created_by, created_at) VALUES ('a learning from before scopes', 'U0OWNER', 3000);
INSERT INTO command_log (slack_user_id, command, args, created_at) VALUES ('U0OWNER', 'help', '', 4000);
PRAGMA user_version = 0;
