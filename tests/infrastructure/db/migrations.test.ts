import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Migration } from "../../../src/infrastructure/db/migrations/migration.ts";
import { MIGRATIONS } from "../../../src/infrastructure/db/migrations/registry.ts";
import { migrate, migrateWith } from "../../../src/infrastructure/db/schema.ts";
import { type DbDump, type SchemaObject, dumpDatabase } from "./migrationDump.ts";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "..", "..", "src", "infrastructure", "db", "migrations");
const FIXTURES_DIR = join(import.meta.dir, "fixtures", "migrations");

/**
 * The history: [version, name, sha256 (first 16 hex) of the step's file], in run order, for EVERY registered step. A
 * step that has shipped is never edited, reordered or renumbered (a schema change is a new step), so this list only
 * grows, at the end: a PR that adds a step appends its entry here in the same PR (the "every registered step is in the
 * history" test prints the line to paste). If you only reworded a comment in a shipped step, update its hash here and
 * say so in the PR.
 */
const HISTORY: readonly (readonly [number, string, string])[] = [
  [1, "base", "31ada4c40ad4a444"],
  [2, "roles", "ed5309f02dc86dda"],
  [3, "slack-ts", "ef463ac147ee2dfe"],
  [4, "thread-ts", "c937edcefea109e9"],
  [5, "workflows", "a9325e1224d78229"],
  [6, "access-requests", "8846e8e4e173c26f"],
  [7, "command-approvals", "3c4032bf3209ecfa"],
  [8, "access-notices", "218f0bf5064ac20d"],
  [9, "thread-sessions", "a64bbb9732d3f4cf"],
  [10, "session-prompt-hash", "696ae1e0b53a5d88"],
  [11, "adapter-revisions", "2b2b16185785241d"],
  [12, "llm-usage", "15896b5b72eee5a2"],
  [13, "turn-log", "de539b0243aa06a4"],
  [14, "watches", "b79cf8fbfc96ba9b"],
  [15, "followed-threads", "e5ced922b5123276"],
  [16, "reminders", "0701350761d3b51b"],
  [17, "self-issues", "ad8add5efa80610b"],
  [18, "unfollowed-threads", "9bf5518d3e397bef"],
  [19, "kit-views", "617a0fb547f3a889"],
  [20, "workflow-continue", "9c9e4fdfe774384d"],
  [21, "workflow-front", "c515d2e961569750"],
  [22, "adapter-files", "6e7cb7f63af7ae5b"],
  [23, "github-app", "caebf86e50741a7b"],
  [24, "role-policies", "7a00f2ed9986064b"],
  [25, "drift-events", "593cafa9805b7bd3"],
  [26, "orca-questions", "34f88be14881b804"],
  [27, "worker-usage", "fcfa22ebd8e203dd"],
  [28, "cloudwatch-requests", "7af08609d398012f"],
  [29, "access-replay", "7ded637b8d682aec"],
  [30, "worker-tickets", "6b11b101e4544707"],
  [31, "loops", "f5bbca46698b3532"],
  [32, "worker-ticket-bound-at", "827fceeb41dd5b25"],
  [33, "loop-names", "00e4c9f693e16682"],
  [34, "thread-briefs", "86291205b5cc0c31"],
  [35, "learning-status", "6ac7adf24dd9a1c8"],
  [36, "loop-origin", "e6d0b18324c76a05"],
  [37, "roles-37", "0b4c4ed2bcb2e903"],
  [38, "journeys", "80bc7ba4fd642a8e"],
  [39, "learning-source", "38c43519be248bb7"],
  [40, "learning-notice-fingerprint", "64ed8c49570d5931"],
  [41, "bug-reports", "b4db2fd89ea92c26"],
  [42, "background-jobs", "ea53160f8ac9a04d"],
  [43, "review-runs", "c71380d44caa24c6"],
  [44, "linked-threads", "e87a541648849bfb"],
  [45, "learning-scope", "8d419e82e6f285f4"],
  [46, "skill-drafts", "8d9174556ef59b4e"],
  [47, "turn-typed", "f602429476a3919a"],
  [48, "watch-write-targets", "226e602b33dea385"],
  [49, "muted-threads", "2a61e98eef01a2c0"],
  [50, "watch-parent", "93919e0fc4ad4353"],
  [51, "status-messages", "2c95aec156687c2d"],
  [52, "message-via-bot", "520d6dd565f512b0"],
  [53, "review-rounds", "8f15e66ef9eeb83a"],
  [57, "coordinator", "4c82415dd45818e8"],
  [55, "writer-claims", "645e5a1cb8785ca2"],
  [56, "coordinator-posts", "4e881e56cc5d4c7f"],
  [58, "watch-critical", "5d6718d3c687e5a8"],
  [59, "verdict-stamps", "cc0ca8a628b903c4"],
  [60, "watch-reply", "3214751e118260a4"],
  [61, "playground-threads", "c3b3bf29ff487a18"],
  [62, "watch-timeouts", "8cb3842ff6da3b83"],
  [63, "write-target-blockers", "cbe6163e98be9d59"],
  [64, "loop-write-targets", "a294345ca4977642"],
  [65, "turn-routing", "5e260260607af928"],
  [66, "jobs", "20febc9cdf97933c"],
  [67, "model-catalog", "2a48cbf518667973"],
];

/** Versions no step carries, with the reason (see registry.ts). */
const KNOWN_GAPS: ReadonlyMap<number, string> = new Map([[54, "v54's legacy tables are renamed or merged by the v57 step"]]);

const fileOf = (m: Pick<Migration, "version" | "name">): string => `${String(m.version).padStart(3, "0")}-${m.name}.ts`;
const sha16 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
/** The steps as they were when the goldens were captured (from the pre-split `migrate`): v1..v66, 65 entries. */
const AT_SPLIT_COUNT = 65;
const AT_SPLIT = MIGRATIONS.slice(0, AT_SPLIT_COUNT);

type Golden = { user_version: number; objectsUnlikeFresh: SchemaObject[]; rows: Record<string, string[]> };
const goldens = JSON.parse(readFileSync(join(FIXTURES_DIR, "goldens.json"), "utf8")) as { fresh: DbDump } & Record<string, Golden>;

/** A fixture's expected schema: the fresh one, with the objects the golden records as different put in their place. */
const expectedObjects = (g: Golden): SchemaObject[] => {
  const key = (o: SchemaObject) => `${o.type}:${o.name}`;
  const byKey = new Map(goldens.fresh.objects.map((o) => [key(o), o]));
  for (const o of g.objectsUnlikeFresh) byKey.set(key(o), o);
  return [...byKey.values()].sort((a, b) => (a.type === b.type ? (a.name < b.name ? -1 : 1) : a.type < b.type ? -1 : 1));
};

describe("migration registry", () => {
  test("every registered step is in the history (a new step appends its entry in the same PR)", () => {
    const missing = MIGRATIONS.slice(HISTORY.length).map(
      (m) => `[${m.version}, "${m.name}", "${sha16(readFileSync(join(MIGRATIONS_DIR, fileOf(m)), "utf8"))}"],`,
    );
    expect(missing).toEqual([]);
  });

  test("the history is unchanged: same steps, same order, same versions, same files", () => {
    expect(MIGRATIONS.slice(0, HISTORY.length).map((m) => [m.version, m.name])).toEqual(HISTORY.map(([v, n]) => [v, n]));
    const changed = HISTORY.filter(([v, n, h]) => sha16(readFileSync(join(MIGRATIONS_DIR, fileOf({ version: v, name: n })), "utf8")) !== h);
    expect(changed.map(([v, n]) => fileOf({ version: v, name: n }))).toEqual([]);
  });

  test("no version is missing, duplicated or out of order", () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    const max = Math.max(...versions);
    const missing = Array.from({ length: max }, (_, i) => i + 1).filter((v) => !versions.includes(v) && !KNOWN_GAPS.has(v));
    expect(missing).toEqual([]);
    // after the steps that existed at the split, every step comes at the end, one number above the last
    expect(Math.max(...AT_SPLIT.map((m) => m.version))).toBe(66);
    const added = MIGRATIONS.slice(AT_SPLIT_COUNT).map((m) => m.version);
    expect(added).toEqual(added.map((_, i) => 67 + i));
  });

  test("every step file is registered exactly once, under the version and name its file name says", () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{3}-.+\.ts$/.test(f)).sort();
    expect(MIGRATIONS.map(fileOf).sort()).toEqual(files);
    for (const f of files) {
      const text = readFileSync(join(MIGRATIONS_DIR, f), "utf8");
      const m = /^(\d{3})-(.+)\.ts$/.exec(f)!;
      expect(text).toContain(`export const migration: Migration = { version: ${Number(m[1])}, name: "${m[2]}", up: `);
    }
  });

  test("migrate runs every registered step, in registry order", () => {
    const ran: string[] = [];
    const spy = MIGRATIONS.map((m) => ({ ...m, up: (db: Database) => (ran.push(m.name), m.up(db)) }));
    migrateWith(new Database(":memory:"), spy);
    expect(ran).toEqual(MIGRATIONS.map((m) => m.name));
  });
});

describe("migrating a database", () => {
  test("a fresh database gets the shipped schema (golden captured from the pre-split migrate)", () => {
    const db = new Database(":memory:");
    migrateWith(db, AT_SPLIT);
    expect(dumpDatabase(db)).toEqual(goldens.fresh);
  });

  const fixtures = readdirSync(FIXTURES_DIR).filter((f) => f.endsWith(".sql")).sort();
  test("every fixture has a golden", () => {
    expect(fixtures.map((f) => f.replace(/\.sql$/, ""))).toEqual(Object.keys(goldens).filter((k) => k !== "fresh").sort());
  });

  for (const f of fixtures) {
    test(`an older database upgrades exactly as before the split: ${f}`, () => {
      const db = new Database(":memory:");
      db.exec(readFileSync(join(FIXTURES_DIR, f), "utf8"));
      migrateWith(db, AT_SPLIT);
      const golden = goldens[f.replace(/\.sql$/, "")]!;
      const dump = dumpDatabase(db);
      expect(dump.objects).toEqual(expectedObjects(golden));
      expect(dump.user_version).toBe(golden.user_version);
      expect(dump.rows).toEqual(golden.rows);
    });
  }

  test("stopped at any position of the list, the rest brings a database to the same schema as a fresh one", () => {
    const freshDb = new Database(":memory:");
    migrateWith(freshDb, MIGRATIONS);
    const fresh = dumpDatabase(freshDb);
    for (let k = 0; k <= MIGRATIONS.length; k++) {
      const db = new Database(":memory:");
      migrateWith(db, MIGRATIONS.slice(0, k));
      migrateWith(db, MIGRATIONS);
      const dump = dumpDatabase(db);
      expect({ k, objects: dump.objects, user_version: dump.user_version }).toEqual({
        k,
        objects: fresh.objects,
        user_version: fresh.user_version,
      });
    }
  });

  test("migrate on a current database is a no-op, fixtures included", () => {
    const sources = ["", ...fixtures.map((f) => readFileSync(join(FIXTURES_DIR, f), "utf8"))];
    for (const sql of sources) {
      const db = new Database(":memory:");
      if (sql) db.exec(sql);
      migrate(db);
      const once = dumpDatabase(db);
      migrate(db);
      expect(dumpDatabase(db)).toEqual(once);
    }
  });
});
