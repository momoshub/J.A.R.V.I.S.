import { describe, expect, test } from "bun:test";
import { dispatchCommand, listCommandInfo, type CommandDeps } from "../../src/application/commands.ts";
import { bugPressNotice, decideBugReportPress } from "../../src/application/bugReportApproval.ts";
import { BUG_APPROVE_ACTION, BUG_REJECT_ACTION, SELF_FIX_OFF_LINE } from "../../src/domain/bugReport.ts";
import { seededBook } from "../../src/domain/roleSeed.ts";
import { createBugReportRepo } from "../../src/infrastructure/db/bugReportRepo.ts";
import { OWNER, actor, build, db, slackCalls } from "./commandsFixture.ts";

const LINK = "https://acme.slack.com/archives/C1/p1700000000000100";
const THREAD = "1700000000.000100";
const REPORT = `bug-report --thread ${LINK} --issue "reply posted twice" --summary "the retry re-sent it" --plan "dedupe on message ts"`;

type Turn = { channelId: string; threadTs: string; slackUserId: string; text: string };

const setup = (selfFix?: boolean) => {
  const base = build();
  const bugReports = createBugReportRepo(db);
  const turns: Turn[] = [];
  const deps: CommandDeps = {
    ...base,
    bugReports,
    slack: { ...base.slack, threadRoot: async (_channel: string, ts: string) => ts } as CommandDeps["slack"],
    clock: () => 1_000_000_000,
    roles: seededBook({ commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })) }),
    runTurn: async (req: Turn) => void turns.push(req),
    ...(selfFix === undefined ? {} : { selfFix }),
  };
  const approval = { bugReports, slack: deps.slack, clock: () => 2_000_000_000, ownerSlackId: OWNER, ...(selfFix === undefined ? {} : { selfFix }) };
  return { deps, bugReports, turns, approval };
};

const owner = actor();
const pal = actor({ slackId: "U0PAL000001", role: "pal" });
const ownerInThread = (deps: CommandDeps, line: string) =>
  dispatchCommand(deps, owner, "C1", line, { fromBrainRun: true, threadTs: THREAD, messageTs: "1700000000.000900", ownerTurn: { named: [] } });
const settle = () => new Promise((r) => setTimeout(r, 5));
const press = (over: Partial<Parameters<typeof decideBugReportPress>[1]> = {}) => ({
  slackUserId: OWNER,
  actionId: BUG_APPROVE_ACTION,
  value: "1",
  channel: OWNER,
  messageTs: "notice-1",
  ...over,
});

describe("SELF_FIX: the DM line", () => {
  test("off: one extra line says self-fix is off, and the buttons stay", async () => {
    const { deps } = setup(false);
    await dispatchCommand(deps, pal, "C1", REPORT, { fromBrainRun: true });
    const text = slackCalls.posts[0]!.text;
    expect(text.split("\n").filter((l) => l === SELF_FIX_OFF_LINE)).toHaveLength(1);
    expect(text).toContain("SELF_FIX=off");
    expect(slackCalls.buttons).toEqual(["jv:bug-report:approve:1", "jv:bug-report:reject:1"]);
  });
  test("on and unset: no such line, and the two DMs are identical", async () => {
    const a = setup(true);
    await dispatchCommand(a.deps, pal, "C1", REPORT, { fromBrainRun: true });
    const onText = slackCalls.posts[0]!.text;
    const b = setup();
    await dispatchCommand(b.deps, pal, "C1", REPORT, { fromBrainRun: true });
    expect(slackCalls.posts[0]!.text).toBe(onText);
    expect(onText).not.toContain("Self-fix is off");
  });
});

describe("SELF_FIX: the owner's Approve press", () => {
  test("off: refused privately, the row stays pending, nothing is settled or started", async () => {
    const { deps, bugReports, approval } = setup(false);
    await dispatchCommand(deps, pal, "C1", REPORT, { fromBrainRun: true });
    const out = await decideBugReportPress(approval, press());
    expect(out).toEqual({ kind: "refused", why: "self-fix-off", id: 1 });
    expect(bugPressNotice(out)).toContain("Self-fix is off");
    expect(bugPressNotice(out)).toContain("Nothing changed");
    expect(bugReports.get(1)?.state).toBe("pending");
    expect(slackCalls.settled).toHaveLength(0);
  });
  test("off: the refused report can be approved once self-fix is back on", async () => {
    const { deps, bugReports, approval } = setup(false);
    await dispatchCommand(deps, pal, "C1", REPORT, { fromBrainRun: true });
    await decideBugReportPress(approval, press());
    expect(await decideBugReportPress({ ...approval, selfFix: true }, press())).toMatchObject({ kind: "approved", id: 1 });
    expect(bugReports.get(1)?.state).toBe("approved");
  });
  test("off: Reject still works", async () => {
    const { deps, bugReports, approval } = setup(false);
    await dispatchCommand(deps, pal, "C1", REPORT, { fromBrainRun: true });
    expect(await decideBugReportPress(approval, press({ actionId: BUG_REJECT_ACTION }))).toEqual({ kind: "rejected", id: 1 });
    expect(bugReports.get(1)?.state).toBe("rejected");
  });
  test("on and unset: approves as before", async () => {
    for (const selfFix of [true, undefined]) {
      const { deps, approval } = setup(selfFix);
      await dispatchCommand(deps, pal, "C1", REPORT, { fromBrainRun: true });
      expect(await decideBugReportPress(approval, press())).toMatchObject({ kind: "approved", id: 1 });
    }
  });
});

describe("SELF_FIX: the coordinator's approval at filing", () => {
  test("on: the owner's own ask is approved by the coordinator and a fix turn starts", async () => {
    const { deps, bugReports, turns } = setup(true);
    const out = await ownerInThread(deps, `${REPORT} --owner-asked`);
    await settle();
    expect(out).toContain("approved by the coordinator");
    expect(bugReports.get(1)).toMatchObject({ state: "approved", decidedBy: "coordinator" });
    expect(turns).toHaveLength(1);
  });
  test("off: the same report goes to the owner's Approve / Reject, nothing is decided, no turn runs", async () => {
    const { deps, bugReports, turns } = setup(false);
    const out = await ownerInThread(deps, `${REPORT} --owner-asked`);
    await settle();
    expect(out).toContain("sent to the owner for approval");
    expect(bugReports.get(1)).toMatchObject({ state: "pending" });
    expect(slackCalls.buttons).toEqual(["jv:bug-report:approve:1", "jv:bug-report:reject:1"]);
    expect(slackCalls.posts[0]!.text).toContain(SELF_FIX_OFF_LINE);
    expect(turns).toHaveLength(0);
  });
  test("off: the low-risk lane is closed too", async () => {
    const { deps, bugReports, turns } = setup(false);
    await ownerInThread(deps, `${REPORT} --reversible`);
    await settle();
    expect(bugReports.get(1)?.state).toBe("pending");
    expect(turns).toHaveLength(0);
  });
});

describe("SELF_FIX: agent approve in the owner's own turn", () => {
  const filePending = async (selfFix?: boolean) => {
    const s = setup(selfFix);
    await dispatchCommand(s.deps, pal, "C1", REPORT, { fromBrainRun: true });
    return s;
  };
  test("on: approved, and the fix turn is started", async () => {
    const { deps, bugReports, turns } = await filePending(true);
    const out = await dispatchCommand(deps, owner, OWNER, "bug-report approve 1", { fromBrainRun: true, ownerTurn: { named: [] }, threadTs: "9.9", messageTs: "9.9" });
    await settle();
    expect(out).toContain("approved by me");
    expect(bugReports.get(1)).toMatchObject({ state: "approved", decidedBy: "agent" });
    expect(turns).toHaveLength(1);
  });
  test("off: refused with a clear answer, nothing changed, no turn, no do-the-fix instruction", async () => {
    const { deps, bugReports, turns } = await filePending(false);
    const posts = slackCalls.posts.length;
    const out = await dispatchCommand(deps, owner, OWNER, "bug-report approve 1", { fromBrainRun: true, ownerTurn: { named: [] }, threadTs: "9.9", messageTs: "9.9" });
    await settle();
    expect(out).toContain("Self-fix is off");
    expect(out).toContain("Nothing changed");
    expect(out).not.toContain("Do the fix in this turn");
    expect(bugReports.get(1)?.state).toBe("pending");
    expect(slackCalls.posts).toHaveLength(posts);
    expect(turns).toHaveLength(0);
  });
  test("off: agent reject still works", async () => {
    const { deps, bugReports } = await filePending(false);
    const out = await dispatchCommand(deps, owner, OWNER, "bug-report reject 1", { fromBrainRun: true, ownerTurn: { named: [] } });
    expect(out).toContain("rejected");
    expect(bugReports.get(1)?.state).toBe("rejected");
  });
});
