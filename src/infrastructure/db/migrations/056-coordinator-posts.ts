/**
 * Migration v56: the messages the coordinator posted in the owner's DM (`coordinator_posts`: the digest, a blocker
 * and each re-ask of it, a self-fix note, and the root of a thread the owner opened by addressing it by name). A reply under
 * one is routed to the coordinator's own session, so which ts are its is a lookup, never a guess from the text. A blocker
 * keeps only its latest notice ts, which is why this is its own table.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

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

export const migration: Migration = { version: 56, name: "coordinator-posts", up: migrateCoordinatorPosts };
