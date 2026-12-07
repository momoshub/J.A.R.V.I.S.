import { describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createPlaygroundRepo } from "../../src/infrastructure/db/playgroundRepo.ts";

const entry = (over: Partial<Parameters<ReturnType<typeof createPlaygroundRepo>["start"]>[0]> = {}) => ({
  channelId: "C1",
  threadTs: "1.0",
  role: "pal",
  startedBy: "U1",
  startedAt: 1000,
  expiresAt: 5000,
  ...over,
});

describe("playground repo", () => {
  test("a thread is a playground until it expires or is stopped, and nothing looser", () => {
    const repo = createPlaygroundRepo(openDatabase(":memory:"));
    expect(repo.active("C1", "1.0", 1000)).toBeUndefined();
    repo.start(entry());
    expect(repo.active("C1", "1.0", 4999)).toMatchObject({ role: "pal", expiresAt: 5000, startedBy: "U1" });
    expect(repo.active("C1", "1.0", 5000)).toBeUndefined(); // time is up: not live, no timer needed
    expect(repo.active("C2", "1.0", 2000)).toBeUndefined();
    expect(repo.active("C1", "2.0", 2000)).toBeUndefined();
    expect(repo.stop("C1", "1.0", 2000)).toBe(true);
    expect(repo.active("C1", "1.0", 2000)).toBeUndefined();
    expect(repo.stop("C1", "1.0", 2000)).toBe(false);
  });

  test("it survives a restart (a new repo over the same database)", () => {
    const db = openDatabase(":memory:");
    createPlaygroundRepo(db).start(entry({ role: "executer" }));
    expect(createPlaygroundRepo(db).active("C1", "1.0", 2000)).toMatchObject({ role: "executer" });
  });

  test("starting again changes the role and the expiry instead of adding a second row", () => {
    const repo = createPlaygroundRepo(openDatabase(":memory:"));
    repo.start(entry());
    repo.start(entry({ role: "executer", startedAt: 2000, expiresAt: 9000 }));
    expect(repo.list(2000)).toHaveLength(1);
    expect(repo.active("C1", "1.0", 6000)).toMatchObject({ role: "executer", expiresAt: 9000 });
  });

  test("an expired one is not listed, and stopping an expired one says it was not on", () => {
    const repo = createPlaygroundRepo(openDatabase(":memory:"));
    repo.start(entry());
    repo.start(entry({ threadTs: "2.0", expiresAt: 9000 }));
    expect(repo.list(6000).map((e) => e.threadTs)).toEqual(["2.0"]);
    expect(repo.stop("C1", "1.0", 6000)).toBe(false);
  });
});
