import { describe, expect, test } from "bun:test";
import { dispatchCommand } from "../../src/application/commands.ts";
import { createSettingsRepo, SETTING_KEYS } from "../../src/infrastructure/db/settingsRepo.ts";
import { actor, build, db } from "./commandsFixture.ts";

const setup = () => {
  const deps = build();
  const settings = createSettingsRepo(db);
  settings.remove(SETTING_KEYS.reviewPingChannels);
  deps.settings = settings;
  const run = (line: string, opts?: { fromBrainRun?: boolean }) => dispatchCommand(deps, actor(), "D0SRC", `review-ping ${line}`.trim(), opts);
  return { run, stored: () => settings.get(SETTING_KEYS.reviewPingChannels) };
};

describe("review-ping command", () => {
  test("starts empty, adds and removes a channel", async () => {
    const { run, stored } = setup();
    expect(await run("list")).toContain("No review-ping channels");
    expect(await run("add <#C0TEST00001|reviews>")).toContain("Added");
    expect(stored()).toBe("C0TEST00001");
    expect(await run("add C0TEST00001")).toContain("already");
    expect(await run("list")).toContain("<#C0TEST00001>");
    expect(await run("remove C0TEST00001")).toContain("Removed");
    expect(stored()).toBeUndefined();
  });

  test("refuses a non-channel id", async () => {
    const { run, stored } = setup();
    expect(await run("add U0OWNER0001")).toContain("channel id");
    expect(stored()).toBeUndefined();
  });

  test("a turn cannot change it, only a typed line", async () => {
    const { run, stored } = setup();
    expect(await run("add C0TEST00001", { fromBrainRun: true })).toContain("Type the");
    expect(stored()).toBeUndefined();
  });
});
