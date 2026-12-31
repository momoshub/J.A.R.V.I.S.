/**
 * The coordinator: the housekeeping coordinator that lives only in the owner's DM.
 *
 * The owner forgets open work: journeys go quiet for days, a worker ticket
 * lapses under a worker that is still going, a watch runs out, a PR waits on a
 * reviewer. It is a recurring tick (not a process) that rebuilds its picture
 * from the bot's own records every time, acts on what it can inside the owner's
 * role, and raises to the owner only what really needs them.
 *
 * Everything here is pure: when it is quiet, which journey needs what, which
 * ticket to renew, how a blocker is routed (the prod rule included), and the
 * words of the digest and of a blocker. The tick is `application/coordinator.ts`, the
 * rows are `infrastructure/db/coordinatorRepo.ts`.
 */
import { SLACK_LINK_RE, linkThread } from "./bugReport.ts";
import { ciStatusOf, type RollupEntry } from "./ciGate.ts";
import { cleanLine, tokenize, unwrapLink } from "./journey.ts";
import { touchesSensitive } from "./lowRisk.ts";
import { compactTokens, usageFooter, type FooterUsage } from "./usageFooter.ts";
import { humanDuration, watchesWorker } from "./watch.ts";
import { WORKER_LIFETIME_MAX_MS } from "./workerTicket.ts";

/**
 * What the coordinator is called when `COORDINATOR_NAME` is not set. Every instance
 * is personalized through config, so the name it signs with and answers to is a
 * setting, never a constant (normal threads sign "Jarvis").
 */
export const DEFAULT_COORDINATOR_NAME = "Coordinator";

/** The configured display name, or the neutral default when it is blank. */
export const coordinatorName = (configured?: string): string => configured?.trim() || DEFAULT_COORDINATOR_NAME;

/** Longest coordinator name the context line carries. */
export const COORDINATOR_CONTEXT_NAME_MAX = 64;

/** The name as one short line of plain text: control characters and runs of whitespace become one space, trimmed, capped. */
const contextName = (name: string): string =>
  name.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, COORDINATOR_CONTEXT_NAME_MAX).trim() || DEFAULT_COORDINATOR_NAME;

/**
 * One line for the owner's per-turn context block: who the configured coordinator is and that a
 * blocker or a decision for the owner goes through it, not straight to the owner. The name is the
 * operator's own config, so it is stated as data.
 */
export const coordinatorContextLine = (name: string, prefix: string): string =>
  `Your coordinator is ${contextName(name)} (the owner's housekeeping coordinator). A blocker or a decision that needs the owner: run \`${prefix} coordinator blocker\`, do not ask the owner directly.`;

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** The owner's clock: Asia/Ho_Chi_Minh, UTC+7, no daylight saving. */
export const DEFAULT_OFFSET_MIN = 420;
/** No pings from 22:00 to 05:00 local (prod blockers excepted). */
export const DEFAULT_QUIET_START_HOUR = 22;
export const DEFAULT_QUIET_END_HOUR = 5;

export const DEFAULT_INTERVAL_MS = 30 * MINUTE_MS;
/** An open journey untouched this long is stale. */
export const DEFAULT_STALE_JOURNEY_MS = 3 * DAY_MS;
/** A prod blocker is put to the owner again after this long without a decision. */
export const DEFAULT_PROD_REPING_MS = 30 * MINUTE_MS;
/** The same stale journey (or other item) is nudged at most this often. */
export const NUDGE_REPEAT_MS = DAY_MS;
/** A worker ticket this close to its expiry is renewed. */
export const TICKET_RENEW_WINDOW_MS = 45 * MINUTE_MS;
/** How many lines one digest message shows; older ones fold into a count. */
export const DIGEST_MAX_LINES = 40;
export const MAX_LINE = 200;

// ---------------------------------------------------------------- language

/** The language of everything the coordinator writes to the owner: the digest, a blocker, and the lines its turn files. */
export const COORDINATOR_LANGS = ["vi", "en"] as const;
export type CoordinatorLang = (typeof COORDINATOR_LANGS)[number];
/** The owner talks to the bot in Vietnamese. */
export const DEFAULT_LANG: CoordinatorLang = "vi";

/** The fixed words of the coordinator's own lines (the ones code writes, not its turn), per language. */
export type Words = {
  readonly digestTitle: (day: string) => string;
  readonly earlierNotShown: (n: number) => string;
  readonly blockersWaiting: (n: number) => string;
  readonly usageToday: (ticks: number, costUsd: number, tokens: number) => string;
  readonly blockerHead: (prod: boolean, id: number, kind: string, repeat: number) => string;
  readonly blockerProdHint: string;
  readonly blockerHint: string;
  readonly approve: string;
  readonly reject: string;
  readonly settled: (id: number, kind: string, text: string, verdict: "approved" | "rejected", by: string) => string;
  /** The line of a blocker about another person: who is stuck, what is in the way, the plan and a link to their thread. */
  readonly unblockAsk: (user: string, need: string, plan: string, link: string) => string;
  readonly unblockHint: string;
  readonly unblockSettled: (id: number, kind: string, user: string, text: string, verdict: "approved" | "rejected", by: string) => string;
  /** A watch-fired turn asks to post once somewhere its watch was not set to write (`write-target`): the exact text and what a press does. */
  readonly writeTargetAsk: (ask: string, post: string) => string;
  readonly writeTargetHint: string;
  readonly closedAsked: (id: number, kind: string, text: string, why: string) => string;
  readonly askedAgain: (id: number) => string;
  readonly selfFixDm: (key: string, line: string) => string;
  readonly closedJourney: (id: number, title: string) => string;
  readonly renewedTicket: (id: string, dispatchId: string, lapsed: boolean, left: string) => string;
  readonly finishedWorker: (dispatchId: string, oldId: number, why: JobDone, stopped: boolean) => string;
  readonly blockerPut: (prod: boolean, id: number, kind: string, text: string) => string;
  readonly blockerClosed: (id: number, why: string) => string;
  readonly nowFixed: string;
  /** A write-target ask that waited longer than its Approve may post, closed as the same thread asks again (bug #114). */
  readonly staleAskClosed: string;
  readonly fixedByMe: string;
  readonly prodFix: (line: string) => string;
  readonly note: (text: string) => string;
  /** The line posted when the owner wrote to the coordinator and the turn could not answer. */
  readonly chatFailed: string;
};

const REFUSAL_EN: Readonly<Record<JobDone, string>> = {
  "pr-merged": "its PR is merged",
  "pr-closed": "its PR is closed",
  "journey-ended": "its journey is done or dropped",
  "claim-released": "its claim is released",
};
const REFUSAL_VI: Readonly<Record<JobDone, string>> = {
  "pr-merged": "PR của nó đã merge",
  "pr-closed": "PR của nó đã đóng",
  "journey-ended": "journey của nó đã xong hoặc đã bỏ",
  "claim-released": "claim của nó đã được nhả",
};

const WORDS: Readonly<Record<CoordinatorLang, (name: string) => Words>> = {
  en: (name) => ({
    digestTitle: (day) => `*${name}* - housekeeping digest, ${day}`,
    earlierNotShown: (n) => `_${n} earlier line${n === 1 ? "" : "s"} not shown_`,
    blockersWaiting: (n) => `_${n} blocker${n === 1 ? "" : "s"} waiting on you, asked above_`,
    usageToday: (ticks, costUsd, tokens) => `today ${ticks} tick${ticks === 1 ? "" : "s"} · $${costUsd.toFixed(2)} · ${compactTokens(tokens)} tokens`,
    blockerHead: (prod, id, kind, repeat) =>
      `*${name}* - ${prod ? "🚨 prod blocker" : "blocker"} #${id} (${kind})${repeat > 0 ? `, asked ${repeat + 1} times` : ""}`,
    blockerProdHint: "_Prod: I keep asking until you act. Approve = go ahead as you; Reject = leave it._",
    blockerHint: "_Approve = go ahead as you; Reject = leave it. I ask this once._",
    approve: "Approve",
    reject: "Reject",
    settled: (id, kind, text, verdict, by) => `*${name}* - blocker #${id} (${kind}): ${text}\n_${verdict === "approved" ? "Approved" : "Rejected"} by <@${by}>._`,
    unblockAsk: (user, need, plan, link) => `<@${user}> is stuck: ${need}.${plan ? ` Plan: ${plan}.` : ""}${link ? ` <${link}|Their thread>` : ""}`,
    unblockHint: "_Approve = unblock them, I continue in their thread; Reject = I tell them no._",
    unblockSettled: (id, kind, user, text, verdict, by) =>
      `*${name}* - blocker #${id} (${kind}): <@${user}> is stuck: ${text}\n_${verdict === "approved" ? "Approved" : "Rejected"} by <@${by}>${verdict === "approved" ? ": unblocking them, I continue in their thread" : ": I tell them no"}._`,
    writeTargetAsk: (ask, post) => `${ask}\nThe message, exactly:\n${quoted(post)}`,
    writeTargetHint: "_Approve = I post exactly this message there, once; Reject = I tell the watch's thread no. I ask this once._",
    closedAsked: (id, kind, text, why) => `*${name}* - blocker #${id} (${kind}): ${text}\n_${why}._`,
    askedAgain: (id) => `*${name}* - blocker #${id} asked again below.`,
    selfFixDm: (key, line) => `*${name}* - fixed a prod item myself (urgent and low-risk, inside your role): ${line} (\`${key}\`)`,
    closedJourney: (id, title) => `closed journey #${id} "${title}": it sat at 100%`,
    renewedTicket: (id, dispatchId, lapsed, left) => `renewed worker ticket ${id} for ${dispatchId}${lapsed ? " (it had lapsed)" : ""}: good for ${left} more`,
    finishedWorker: (d, oldId, why, stopped) =>
      `the watch on worker ${d} (#${oldId}) ran out and is closed for good; its job is done (${REFUSAL_EN[why]}): ${stopped ? "stopped the idle worker" : "could not stop the idle worker, it stays open"}`,
    blockerPut: (prod, id, kind, text) => `${prod ? "prod " : ""}blocker #${id} (${kind}) put to you: ${text}`,
    blockerClosed: (id, why) => `prod blocker #${id} closed: ${why}`,
    nowFixed: "now fixed by me (urgent, low-risk)",
    staleAskClosed: "closed: it waited more than a day, and the same thread asked again in a newer message",
    fixedByMe: "fixed by me (urgent, low-risk)",
    prodFix: (line) => `prod fix by me (urgent, low-risk): ${line}`,
    note: (text) => `note: ${text}`,
    chatFailed: `*${name}* - I could not answer that just now. Please write again in a moment.`,
  }),
  vi: (name) => ({
    digestTitle: (day) => `*${name}* - bản tin dọn dẹp, ${day}`,
    earlierNotShown: (n) => `_${n} dòng trước đó không hiển thị_`,
    blockersWaiting: (n) => `_${n} việc vướng đang chờ anh quyết, đã hỏi ở trên_`,
    usageToday: (ticks, costUsd, tokens) => `hôm nay ${ticks} lượt · $${costUsd.toFixed(2)} · ${compactTokens(tokens)} token`,
    blockerHead: (prod, id, kind, repeat) =>
      `*${name}* - ${prod ? "🚨 vướng việc prod" : "vướng việc"} #${id} (${kind})${repeat > 0 ? `, đã hỏi ${repeat + 1} lần` : ""}`,
    blockerProdHint: "_Prod: em hỏi tiếp cho tới khi anh xử lý. Duyệt = cứ làm theo quyền của anh; Từ chối = để đó._",
    blockerHint: "_Duyệt = cứ làm theo quyền của anh; Từ chối = để đó. Em chỉ hỏi một lần._",
    approve: "Duyệt",
    reject: "Từ chối",
    settled: (id, kind, text, verdict, by) => `*${name}* - việc vướng #${id} (${kind}): ${text}\n_${verdict === "approved" ? "Đã duyệt" : "Đã từ chối"} bởi <@${by}>._`,
    unblockAsk: (user, need, plan, link) => `<@${user}> đang bị vướng: ${need}.${plan ? ` Kế hoạch: ${plan}.` : ""}${link ? ` <${link}|Thread của họ>` : ""}`,
    unblockHint: "_Duyệt = em gỡ vướng cho họ, em làm tiếp trong thread của họ; Từ chối = em báo họ là không._",
    unblockSettled: (id, kind, user, text, verdict, by) =>
      `*${name}* - việc vướng #${id} (${kind}): <@${user}> đang bị vướng: ${text}\n_${verdict === "approved" ? "Đã duyệt" : "Đã từ chối"} bởi <@${by}>${verdict === "approved" ? ": gỡ vướng cho họ, em làm tiếp trong thread của họ" : ": em báo họ là không"}._`,
    writeTargetAsk: (ask, post) => `${ask}\nNguyên văn tin nhắn:\n${quoted(post)}`,
    writeTargetHint: "_Duyệt = em đăng đúng tin nhắn này ở đó, một lần; Từ chối = em báo thread của watch là không. Em chỉ hỏi một lần._",
    closedAsked: (id, kind, text, why) => `*${name}* - việc vướng #${id} (${kind}): ${text}\n_${why}._`,
    askedAgain: (id) => `*${name}* - việc vướng #${id} đã hỏi lại ở tin dưới.`,
    selfFixDm: (key, line) => `*${name}* - em vừa tự sửa một việc prod (gấp và rủi ro thấp, trong quyền của anh): ${line} (\`${key}\`)`,
    closedJourney: (id, title) => `đã đóng journey #${id} "${title}": đã 100% mà chưa ai đóng`,
    renewedTicket: (id, dispatchId, lapsed, left) => `đã gia hạn ticket worker ${id} cho ${dispatchId}${lapsed ? " (đã hết hạn)" : ""}: dùng được thêm ${left}`,
    finishedWorker: (d, oldId, why, stopped) =>
      `watch trên worker ${d} (#${oldId}) đã hết hạn và đóng hẳn; việc đã xong (${REFUSAL_VI[why]}): ${stopped ? "đã dừng worker đang rảnh" : "không dừng được worker đang rảnh, nó vẫn mở"}`,
    blockerPut: (prod, id, kind, text) => `đã hỏi anh việc vướng${prod ? " prod" : ""} #${id} (${kind}): ${text}`,
    blockerClosed: (id, why) => `việc vướng prod #${id} đã đóng: ${why}`,
    nowFixed: "em đã tự sửa xong (gấp, rủi ro thấp)",
    staleAskClosed: "đã đóng: việc này chờ quá một ngày, và cùng thread đó đã hỏi lại ở một tin mới hơn",
    fixedByMe: "em đã tự sửa (gấp, rủi ro thấp)",
    prodFix: (line) => `em tự sửa việc prod (gấp, rủi ro thấp): ${line}`,
    note: (text) => `ghi chú: ${text}`,
    chatFailed: `*${name}* - em chưa trả lời được lúc này. Anh nhắn lại giúp em sau ít phút nhé.`,
  }),
};

/** Every line of `text` as a Slack quote. */
const quoted = (text: string): string =>
  text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

export const wordsOf = (name: string, lang: CoordinatorLang = DEFAULT_LANG): Words => WORDS[lang](name);

// ---------------------------------------------------------------- time

const shifted = (now: number, offsetMin: number): Date => new Date(now + offsetMin * MINUTE_MS);
const pad = (n: number): string => String(n).padStart(2, "0");

/** `2026-11-27`, the owner's calendar day: the digest's key and the daily session's name. */
export const localDay = (now: number, offsetMin: number): string => {
  const d = shifted(now, offsetMin);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

/** `09:05`, the owner's clock, for a digest line. */
export const localClock = (now: number, offsetMin: number): string => {
  const d = shifted(now, offsetMin);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

/** Whether `now` is inside the quiet window; the window may wrap midnight (22 -> 5). Equal hours mean never quiet. */
export const inQuietHours = (
  now: number,
  offsetMin: number = DEFAULT_OFFSET_MIN,
  startHour: number = DEFAULT_QUIET_START_HOUR,
  endHour: number = DEFAULT_QUIET_END_HOUR,
): boolean => {
  if (startHour === endHour) return false;
  const h = shifted(now, offsetMin).getUTCHours();
  return startHour < endHour ? h >= startHour && h < endHour : h >= startHour || h < endHour;
};

// ---------------------------------------------------------------- journeys

export type JourneyFacts = {
  readonly id: number;
  readonly status: "planned" | "doing" | "blocked" | "done" | "dropped";
  readonly progress: number;
  readonly updatedAt: number;
};

export type JourneyAction =
  /** Open at 100%: it is done, only never closed. */
  | { readonly kind: "close" }
  /** Open and silent for `idleMs`: nudge or resume it. */
  | { readonly kind: "nudge"; readonly idleMs: number };

const isOpen = (s: JourneyFacts["status"]): boolean => s === "planned" || s === "doing" || s === "blocked";

export const journeyAction = (j: JourneyFacts, now: number, staleMs: number): JourneyAction | undefined => {
  if (!isOpen(j.status)) return undefined;
  if (j.progress >= 100) return { kind: "close" };
  const idleMs = now - j.updatedAt;
  return idleMs >= staleMs ? { kind: "nudge", idleMs } : undefined;
};

/** A thread with work going on in it, as the coordinator sees it. */
export type ThreadKey = { readonly channelId: string; readonly threadTs: string };

/**
 * Owner threads nobody tracks: active threads that no open journey is linked to and no waiting watch is set in.
 * The tick looks at journeys, so work that moved to a thread with no journey was invisible to it. `skip` holds
 * threads another section of the picture already carries (an unanswered one) or that are not work (the coordinator's own).
 */
export const untrackedThreads = <T extends ThreadKey>(
  active: readonly T[],
  tracked: readonly ThreadKey[],
  skip: readonly ThreadKey[],
): T[] => {
  const key = (t: ThreadKey): string => `${t.channelId}/${t.threadTs}`;
  const seen = new Set([...tracked, ...skip].map(key));
  return active.filter((t) => !seen.has(key(t)));
};

// ---------------------------------------------------------------- worker tickets

export type TicketFacts = {
  readonly id: string;
  readonly dispatchId: string;
  readonly boundAt: number;
  readonly expiresAt: number;
};

export type TicketAction =
  /** Expiring soon or lapsed, under a worker still watched, and inside its lifetime: renew it. */
  | { readonly kind: "renew"; readonly lapsed: boolean }
  /** Past the absolute lifetime: no renewal can help, the worker needs a new ticket. */
  | { readonly kind: "replace" };

/**
 * What a worker ticket needs. A ticket is renewed only while someone still
 * waits on its worker (`liveDispatch`): a ticket of a finished worker is ended
 * by the watch, and extending it would widen a grant nobody is using.
 */
export const ticketAction = (
  t: TicketFacts,
  now: number,
  liveDispatch: boolean,
  windowMs: number = TICKET_RENEW_WINDOW_MS,
): TicketAction | undefined => {
  if (!t.dispatchId || !liveDispatch) return undefined;
  const lifetimeEnd = t.boundAt + WORKER_LIFETIME_MAX_MS;
  if (now >= lifetimeEnd) return { kind: "replace" };
  if (t.expiresAt - now > windowMs) return undefined;
  // Already at the end of its life and about to lapse: a renewal would move nothing, only a new ticket helps.
  if (t.expiresAt >= lifetimeEnd) return { kind: "replace" };
  return { kind: "renew", lapsed: t.expiresAt <= now };
};

// ---------------------------------------------------------------- watches

export type LapsedWatch = {
  readonly id: number;
  readonly check: string;
  readonly state: string;
};

/** The dispatch a lapsed `watch worker` was waiting on. */
export const lapsedWorkerDispatch = (w: LapsedWatch, dispatchIds: readonly string[]): string | undefined =>
  w.state === "expired" || w.state === "failed" ? dispatchIds.find((d) => watchesWorker(w.check, d)) : undefined;

/** `ctx_...` ids a `watch worker` check names. */
export const dispatchIdsOf = (check: string): string[] =>
  check.includes("orca-worker-wait") ? [...check.matchAll(/'(ctx_[A-Za-z0-9_-]+)'/g)].map((m) => m[1] ?? "") : [];

/** A critical watch armed again after its fired turn failed runs this long before it needs arming again. */
export const REARM_DEADLINE_MS = 12 * HOUR_MS;
/** One fired watch sets at most this many children that inherit its grant (the rule of `watch` in a fired turn). */
export const MAX_GRANT_CHILDREN = 5;
/** A chain with less than this left carries no grant any more. */
const CHAIN_END_MARGIN_MS = MINUTE_MS;
/** The longest one watch, and so one re-arm chain counted from its first watch, may last. */
export const CHAIN_MAX_MS = 30 * DAY_MS;

/** What is known of the job a lapsed worker watch followed, read from its claim and PR. */
export type JobFacts = {
  /** States of the job's PRs (the claim's branch, the journey's PR links). Empty when none is known. */
  readonly prs?: readonly ("open" | "merged" | "closed")[];
  /** The job had a claim bound to this dispatch and it has been released: the work was handed in or called off. */
  readonly claimReleased?: boolean;
  /** A journey claimed for this dispatch (`journey:<id>`) is `done` or `dropped`: the job was finished or called off, whatever its claim and PRs say. */
  readonly journeyEnded?: boolean;
};

/** Why a lapsed worker watch's job counts as done: its PR merged or closed, its journey done or dropped, or its claim released. */
export type JobDone = "pr-merged" | "pr-closed" | "journey-ended" | "claim-released";

export type RearmPlan = {
  /** When the new watch runs out. */
  readonly deadlineAt: number;
  /** Carry the write grant over (never wider than the lapsed watch's, never past the chain's 30 days). */
  readonly grant: boolean;
};

/**
 * PR states out of `gh pr list --json state,createdAt` (an array) or `gh pr view --json state,createdAt` (one object):
 * `MERGED` and `CLOSED` as is, anything else (`OPEN`) open. With `since`, only a PR created at or after it counts (a PR
 * that predates the job's claim is another job's: a reused branch name, an earlier PR of the same journey); one with no
 * readable creation time is dropped then too. Unreadable output is no state at all, so it refuses nothing.
 */
export const parsePrStates = (stdout: string, since?: number): ("open" | "merged" | "closed")[] => {
  let v: unknown;
  try {
    v = JSON.parse(stdout);
  } catch {
    return [];
  }
  const states = (Array.isArray(v) ? v : [v]).flatMap((x) => {
    if (typeof x !== "object" || x === null) return [];
    const { state, createdAt } = x as { state?: unknown; createdAt?: unknown };
    if (typeof state !== "string") return [];
    if (since !== undefined) {
      const at = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
      if (!(at >= since)) return [];
    }
    return [state.toUpperCase()];
  });
  return states.map((st) => (st === "MERGED" ? "merged" : st === "CLOSED" ? "closed" : "open"));
};

/**
 * Whether the job a lapsed worker watch followed is finished: none of its PRs still open (merged wins over closed), or its
 * journey done or dropped, or claim released. Unknown facts say nothing, so they never count as done.
 */
export const jobDone = (job: JobFacts | undefined): JobDone | undefined => {
  const prs = job?.prs ?? [];
  if (prs.length > 0 && !prs.includes("open")) return prs.includes("merged") ? "pr-merged" : "pr-closed";
  if (job?.journeyEnded) return "journey-ended";
  return job?.claimReleased ? "claim-released" : undefined;
};

/**
 * How a critical watch whose fired turn failed is armed again. The grant it carries is the one a fired turn's re-arm
 * inherits, under the same limits: counted from the FIRST watch of the chain (`rootCreatedAt`), 30 days in all, and at
 * most `MAX_GRANT_CHILDREN` waiting children per parent. Past either, the new watch is plain.
 *
 * A watch that lapsed (ran past its `--until`, or its check kept failing) is NEVER armed again: its hand-back already
 * told the thread once, and a second watch would hand back the same lapse every 12 hours (bug #72).
 */
export const rearmPlan = (
  w: { readonly writeTargets: readonly unknown[]; readonly createdBy: string },
  now: number,
  rootCreatedAt: number,
  waitingChildren: number,
): RearmPlan => {
  const chainEnd = rootCreatedAt + CHAIN_MAX_MS;
  const grant = !!w.createdBy && chainEnd - now > CHAIN_END_MARGIN_MS && waitingChildren < MAX_GRANT_CHILDREN;
  return { grant, deadlineAt: grant ? Math.min(now + REARM_DEADLINE_MS, chainEnd) : now + REARM_DEADLINE_MS };
};

// ---------------------------------------------------------------- pull requests

export type OwnPr = {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly draft: boolean;
  /** `red` = a failing check, `green`, or `pending`. */
  readonly ci: "red" | "green" | "pending";
  /** Reviewers asked and not yet answered, by login. */
  readonly waitingOn: readonly string[];
  readonly updatedAt: number;
};

/** A reviewer who has had the request this long is chased. */
export const REVIEW_CHASE_MS = 24 * HOUR_MS;

export const prFindings = (prs: readonly OwnPr[], now: number): { red: OwnPr[]; chase: OwnPr[] } => ({
  red: prs.filter((p) => !p.draft && p.ci === "red"),
  chase: prs.filter((p) => !p.draft && p.ci !== "red" && p.waitingOn.length > 0 && now - p.updatedAt >= REVIEW_CHASE_MS),
});

/** `app/jarvis-at-momos` (how `gh pr list` names an App) and `jarvis-at-momos[bot]` (how the API does) are one login. */
export const loginKey = (login: string): string => login.trim().toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * The open PRs `gh pr list --json number,title,url,isDraft,updatedAt,author,statusCheckRollup,reviewRequests`
 * printed, as the bot's own (`authors` are logins, case-insensitive; empty means every one). Undefined when
 * the output is not a list.
 */
export const parseOwnPrs = (stdout: string, authors: readonly string[]): OwnPr[] | undefined => {
  let r: unknown;
  try {
    r = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(r)) return undefined;
  const mine = new Set(authors.map(loginKey));
  return r.filter(isRecord).flatMap((p) => {
    const url = typeof p.url === "string" ? p.url : "";
    const login = isRecord(p.author) && typeof p.author.login === "string" ? loginKey(p.author.login) : "";
    if (typeof p.number !== "number" || !url || (mine.size > 0 && !mine.has(login))) return [];
    const rollup = Array.isArray(p.statusCheckRollup) ? (p.statusCheckRollup.filter(isRecord) as RollupEntry[]) : [];
    const verdict = ciStatusOf(rollup).verdict;
    const waitingOn = (Array.isArray(p.reviewRequests) ? p.reviewRequests : []).flatMap((q) => {
      if (!isRecord(q)) return [];
      const who = typeof q.login === "string" ? q.login : typeof q.name === "string" ? q.name : "";
      return who ? [who] : [];
    });
    const updated = typeof p.updatedAt === "string" ? Date.parse(p.updatedAt) : NaN;
    return [
      {
        number: p.number,
        title: cleanLine(typeof p.title === "string" ? p.title : "", 100),
        url,
        draft: p.isDraft === true,
        ci: verdict === "red" ? ("red" as const) : verdict === "green" ? ("green" as const) : ("pending" as const),
        waitingOn,
        updatedAt: Number.isFinite(updated) ? updated : 0,
      },
    ];
  });
};

// ---------------------------------------------------------------- blockers

/** What kind of wall the coordinator hit. `unblock` is a person other than the owner stuck on something only the owner can give (it always has a subject). */
export const BLOCKER_KINDS = ["permission", "prod-write", "decision", "repeat-failure", "other", "unblock", "write-target"] as const;
export type BlockerKind = (typeof BLOCKER_KINDS)[number];
export const isBlockerKind = (v: string): v is BlockerKind => (BLOCKER_KINDS as readonly string[]).includes(v);

/**
 * The facts the rules read, each stated by whoever hit the blocker. The rules
 * below are the only place they turn into a route.
 */
export type BlockerFacts = {
  /** It touches production. */
  readonly prod: boolean;
  /** An incident is live. */
  readonly incident: boolean;
  /** Customers feel it now. */
  readonly customerImpact: boolean;
  /** Minutes until something breaks for good (a deadline, an expiry); absent when nothing is timed. */
  readonly deadlineMin?: number;
  /** The fix can be undone as it was. */
  readonly reversible: boolean;
  /** It writes, changes or deletes data. */
  readonly dataWrite: boolean;
  /** It changes a schema (migration, index, table). */
  readonly schemaChange: boolean;
  /** It touches a secret, a credential or IAM / access. */
  readonly secretOrIam: boolean;
  /** It needs a grant the owner's role does not hold. */
  readonly beyondRole: boolean;
  /** Only the owner can decide it (a choice, a trade-off, a spend). */
  readonly ownerDecision: boolean;
};

/** Within this many minutes of a timed breakage counts as urgent. */
export const URGENT_DEADLINE_MIN = 120;

/** Urgent: a live incident, customers feeling it, or something timed that breaks within two hours. */
export const isUrgent = (f: BlockerFacts): boolean =>
  f.incident || f.customerImpact || (f.deadlineMin !== undefined && f.deadlineMin <= URGENT_DEADLINE_MIN);

/** Low-risk: reversible, and no data write or delete, no schema change, no secret or IAM change. All four, never some. */
export const isLowRisk = (f: BlockerFacts): boolean => f.reversible && !f.dataWrite && !f.schemaChange && !f.secretOrIam;

/**
 * The prod exception: a prod blocker that is BOTH urgent AND low-risk is fixed
 * by the coordinator itself, inside the owner's role. Something past the owner's role or
 * that only the owner can decide is never self-fixed, however urgent.
 */
export const mayFixProdItself = (f: BlockerFacts): boolean =>
  f.prod && isUrgent(f) && isLowRisk(f) && !f.beyondRole && !f.ownerDecision;

/**
 * Who is stuck, when it is not the owner: a blocker with a subject is put to the owner as "unblock THAT
 * person", and an approval carries on in THEIR thread, not in the owner's DM.
 */
export type BlockerSubject = {
  /** Slack user id of the person who is stuck. */
  readonly forUser: string;
  readonly channelId: string;
  readonly threadTs: string;
  /** The Slack link of their thread, as the owner is shown it. */
  readonly permalink: string;
  /** What Jarvis will do once approved; may be empty. */
  readonly plan: string;
};

/** A Slack user id, from a bare id or a `<@U...>` mention. */
export const parseUserId = (token: string): string | undefined => {
  const m = /^(?:<@([UW][A-Z0-9]{2,})(?:\|[^>]*)?>|([UW][A-Z0-9]{2,}))$/.exec(token.trim());
  return m?.[1] ?? m?.[2];
};

/** The subject a `--for <user> --thread <link>` pair names, or why it does not. */
const subjectOf = (
  forUser: string | undefined,
  thread: string | undefined,
  plan: string,
): { ok: true; subject: BlockerSubject } | { ok: false; error: string } => {
  const user = parseUserId(forUser ?? "");
  if (!user) return { ok: false, error: "`--for` is the Slack user id (or mention) of the person who is stuck" };
  const link = unwrapLink((thread ?? "").trim());
  const where = SLACK_LINK_RE.test(link) ? linkThread(link) : undefined;
  if (!where) return { ok: false, error: "`--thread` is the Slack link of the thread (or DM) where that person is stuck" };
  return { ok: true, subject: { forUser: user, channelId: where.channelId, threadTs: where.threadTs, permalink: link, plan } };
};

/**
 * The non-prod rule: the coordinator approves a blocker itself, the small approvals the owner built it to take off
 * their hands. Only a plain `other` wall (a `permission` wall needs a grant, a `prod-write` one writes prod,
 * a `decision` is the owner's, a `repeat-failure` is a stuck fix and wants a human look) that is not prod,
 * is low-risk by the same four facts as the prod rule, is within the owner's role, needs no owner decision,
 * and whose sentence names no role, permission, auth, ticket, token, secret, approval or prod word.
 */
export const mayApproveItself = (f: BlockerFacts, kind: BlockerKind, text: string): boolean =>
  !f.prod && kind === "other" && isLowRisk(f) && !f.beyondRole && !f.ownerDecision && !touchesSensitive(text);

export type BlockerRow = {
  /** `fixed`: the coordinator fixed it itself under the prod rule; a later recurrence of the key is a new blocker. */
  readonly state: "pending" | "approved" | "rejected" | "fixed";
  /** Stored as prod. A non-prod row raised again as prod is asked at once under the prod rule, however recently it was asked as non-prod. */
  readonly prod: boolean;
  /** When it was last put to the owner; 0 when never. */
  readonly lastRaisedAt: number;
};

export type BlockerRoute =
  /** Prod, urgent and low-risk: do it, report it in the digest and one direct DM line. */
  | { readonly route: "self-fix" }
  /** Put it to the owner with Approve / Reject. `repeat` = a prod blocker, which is raised again until decided. */
  | { readonly route: "raise"; readonly repeat: boolean }
  /** Non-prod and low-risk: the coordinator approves it itself and carries on; nothing is put to the owner. */
  | { readonly route: "approve" }
  /** Already put to the owner (non-prod, once only), or not yet due to be put again. */
  | { readonly route: "hold"; readonly why: "already-raised" | "decided" | "not-due" | "quiet-hours" };

/**
 * How a blocker is routed. A non-prod blocker is raised once, ever (the key is
 * its identity: the same wall is never repeated), and waits out quiet hours. A
 * prod blocker is raised again every `repingMs` until the owner acts, quiet
 * hours do not hold it back, and the one exception is `mayFixProdItself`. A non-prod blocker that
 * `mayApproveItself` is approved by the coordinator and never raised, unless the owner was already asked about it.
 */
export const routeBlocker = (
  f: BlockerFacts,
  stored: BlockerRow | undefined,
  now: number,
  opts: { readonly quiet: boolean; readonly repingMs?: number; readonly kind?: BlockerKind; readonly text?: string },
): BlockerRoute => {
  // Fixed by the coordinator: the wall is gone, a new one under the same key starts from nothing.
  const prior = stored?.state === "fixed" ? undefined : stored;
  if (prior && (prior.state === "approved" || prior.state === "rejected")) return { route: "hold", why: "decided" };
  if (f.prod) {
    if (mayFixProdItself(f)) return { route: "self-fix" };
    if (prior?.prod && now - prior.lastRaisedAt < (opts.repingMs ?? DEFAULT_PROD_REPING_MS)) return { route: "hold", why: "not-due" };
    return { route: "raise", repeat: true };
  }
  if (prior && prior.lastRaisedAt > 0) return { route: "hold", why: "already-raised" };
  if (opts.kind !== undefined && mayApproveItself(f, opts.kind, opts.text ?? "")) return { route: "approve" };
  if (opts.quiet) return { route: "hold", why: "quiet-hours" };
  return { route: "raise", repeat: false };
};

/**
 * Whether a stored, still undecided blocker is due to be put to the owner now.
 * A stored prod blocker was routed `raise` (a self-fixable one is never stored),
 * so it is asked again every `repingMs`, quiet hours or not; a non-prod one is
 * asked once, when it has never been asked and it is not quiet.
 */
export const blockerDue = (
  b: { readonly prod: boolean; readonly state: string; readonly lastRaisedAt: number },
  now: number,
  quiet: boolean,
  repingMs: number = DEFAULT_PROD_REPING_MS,
): boolean => {
  if (b.state !== "pending") return false;
  if (b.prod) return now - b.lastRaisedAt >= repingMs;
  return b.lastRaisedAt === 0 && !quiet;
};

const BOOL_FLAGS: Readonly<Record<string, keyof BlockerFacts>> = {
  prod: "prod",
  incident: "incident",
  "customer-impact": "customerImpact",
  reversible: "reversible",
  "data-write": "dataWrite",
  "schema-change": "schemaChange",
  "secret-iam": "secretOrIam",
  "beyond-role": "beyondRole",
  "owner-decision": "ownerDecision",
};

/**
 * `<key> --kind K [--prod] [--incident] [--customer-impact] [--deadline-min N]
 * [--reversible] [--data-write] [--schema-change] [--secret-iam] [--beyond-role]
 * [--owner-decision] [--for <user> --thread <link>] <sentence>`. A fact not stated
 * is false, and `reversible` is a claim that must be made: silence is never
 * low-risk. `--for` and `--thread` come together: the wall is that person's, and
 * the kind is then `unblock`.
 */
export const parseBlockerArgs = (
  tokens: readonly string[],
): { ok: true; key: string; kind: BlockerKind; text: string; facts: BlockerFacts; subject?: BlockerSubject } | { ok: false; error: string } => {
  const words: string[] = [];
  const facts: { -readonly [K in keyof BlockerFacts]: BlockerFacts[K] } = {
    prod: false,
    incident: false,
    customerImpact: false,
    reversible: false,
    dataWrite: false,
    schemaChange: false,
    secretOrIam: false,
    beyondRole: false,
    ownerDecision: false,
  };
  let kind: BlockerKind = "other";
  let forUser: string | undefined;
  let thread: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (!t.startsWith("--") || t === "--") {
      words.push(t);
      continue;
    }
    const name = t.slice(2).toLowerCase();
    const flag = BOOL_FLAGS[name];
    if (flag) {
      (facts as Record<string, unknown>)[flag] = true;
    } else if (name === "kind") {
      const v = (tokens[++i] ?? "").toLowerCase();
      // `write-target` rows are opened only by the `write-target` command, with the target and the exact text stored beside them.
      if (!isBlockerKind(v) || v === "write-target") return { ok: false, error: `\`--kind\` is one of ${BLOCKER_KINDS.filter((k) => k !== "write-target").join(", ")}` };
      kind = v;
    } else if (name === "for") {
      forUser = tokens[++i] ?? "";
    } else if (name === "thread") {
      thread = tokens[++i] ?? "";
    } else if (name === "deadline-min") {
      const n = Number(tokens[++i]);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: "`--deadline-min` is a number of minutes" };
      facts.deadlineMin = n;
    } else {
      return { ok: false, error: `I do not know \`--${name}\`` };
    }
  }
  const key = cleanKey(words[0] ?? "");
  const text = words.slice(1).join(" ").trim();
  if (!key) return { ok: false, error: "name the wall with a short key first" };
  if (!text) return { ok: false, error: "say what is in the way in a sentence" };
  if (forUser === undefined && thread === undefined) {
    return kind === "unblock" ? { ok: false, error: "`--kind unblock` needs `--for <user> --thread <link>`" } : { ok: true, key, kind, text, facts };
  }
  const who = subjectOf(forUser, thread, "");
  if (!who.ok) return who;
  return { ok: true, key, kind: "unblock", text, facts, subject: who.subject };
};

/** Buttons are code-handled: the press never reaches a model (`application/coordinatorApproval.ts`). */
export const COORDINATOR_ACTION_PREFIX = "jv:coordinator:";
export const COORDINATOR_APPROVE_ACTION = `${COORDINATOR_ACTION_PREFIX}approve`;
export const COORDINATOR_REJECT_ACTION = `${COORDINATOR_ACTION_PREFIX}reject`;

/**
 * The ids this feature's buttons carried before it was made generic. A blocker
 * message posted back then still has them in Slack, so a press on one keeps working:
 * the listener matches both prefixes and `coordinatorPressKind` reads either.
 * Nothing posts these any more.
 */
export const LEGACY_ACTION_PREFIX = "jv:jueki:";
const LEGACY_APPROVE_ACTION = `${LEGACY_ACTION_PREFIX}approve`;
const LEGACY_REJECT_ACTION = `${LEGACY_ACTION_PREFIX}reject`;

/** Whether `actionId` belongs to a coordinator blocker button, current or legacy. */
export const isCoordinatorAction = (actionId: string): boolean =>
  actionId.startsWith(COORDINATOR_ACTION_PREFIX) || actionId.startsWith(LEGACY_ACTION_PREFIX);

/** What a press means, whichever generation of id it carries; undefined for anything else. */
export const coordinatorPressKind = (actionId: string): "approve" | "reject" | undefined =>
  actionId === COORDINATOR_APPROVE_ACTION || actionId === LEGACY_APPROVE_ACTION
    ? "approve"
    : actionId === COORDINATOR_REJECT_ACTION || actionId === LEGACY_REJECT_ACTION
      ? "reject"
      : undefined;

/** A key names one wall: `lowercase-words-and-dashes`, so the same one is recognised again. */
export const cleanKey = (v: string): string =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

/** What the owner is shown about a blocker: its words, and who is stuck when it is somebody else. */
export type BlockerView = {
  id: number;
  kind: BlockerKind;
  prod: boolean;
  text: string;
  forUser?: string;
  permalink?: string;
  plan?: string;
  /** Kind `write-target`: the exact message the owner's Approve posts. */
  postText?: string;
};

/** A blocker that is a person other than the owner being stuck (its approval continues in their thread). */
export const hasSubject = (b: { forUser?: string; channelId?: string; threadTs?: string }): boolean =>
  !!b.forUser && !!b.channelId && !!b.threadTs;

export const blockerText = (name: string, b: BlockerView, repeat: number, lang: CoordinatorLang = DEFAULT_LANG): string => {
  const w = wordsOf(name, lang);
  const body = b.forUser
    ? [w.unblockAsk(b.forUser, b.text, b.plan ?? "", b.permalink ?? ""), w.unblockHint]
    : b.kind === "write-target" && b.postText
      ? [w.writeTargetAsk(b.text, b.postText), w.writeTargetHint]
      : [b.text, b.prod ? w.blockerProdHint : w.blockerHint];
  return [w.blockerHead(b.prod, b.id, b.kind, repeat), ...body].join("\n");
};

export const settledBlockerText = (
  name: string,
  b: BlockerView,
  verdict: "approved" | "rejected",
  by: string,
  lang: CoordinatorLang = DEFAULT_LANG,
): string => {
  const w = wordsOf(name, lang);
  return b.forUser ? w.unblockSettled(b.id, b.kind, b.forUser, b.text, verdict, by) : w.settled(b.id, b.kind, b.text, verdict, by);
};

/** What the turn the owner's Approve starts in the stuck person's thread is told. */
export const unblockApprovedBrief = (b: { id: number; forUser: string; text: string; plan: string }): string =>
  [
    `Blocker #${b.id} is approved by the owner (they pressed Approve): the owner is unblocking <@${b.forUser}>, who was stuck in this thread. Carry on here for that person, within the owner's grant, and tell them in one line that the owner approved.`,
    `need: ${b.text}`,
    ...(b.plan ? [`plan: ${b.plan}`] : []),
  ].join("\n");

/** What the owner's Reject posts in the stuck person's thread: code writes it, no model turn. */
export const unblockRejectedText = (b: { forUser: string; text: string }): string =>
  `<@${b.forUser}> the owner looked at this and said no: ${b.text}. Nothing changes on my side.`;

// ---------------------------------------------------------------- unblock (any session)

export const MAX_NEED = 300;
export const MAX_PLAN = 500;
/** Unblock asks that go to the owner within a day, so a looping turn cannot flood the DM. */
export const MAX_UNBLOCKS_PER_DAY = 10;

export type UnblockInput = { readonly need: string; readonly subject: BlockerSubject };

const UNBLOCK_FLAGS = ["thread", "for", "need", "plan"] as const;

/** `--thread <link> --for <user> --need "..." [--plan "..."]`, in any order, `--flag=value` too. */
export const parseUnblock = (rest: string): { ok: true; input: UnblockInput } | { ok: false; error: string } => {
  const found: Record<string, string> = {};
  const tokens = tokenize(rest);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    const m = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(t);
    const name = m?.[1];
    if (!name || !(UNBLOCK_FLAGS as readonly string[]).includes(name)) return { ok: false, error: `I do not know \`${t}\`` };
    const value = m[2] ?? tokens[++i];
    if (value === undefined || value.startsWith("--")) return { ok: false, error: `\`--${name}\` needs a value` };
    found[name] = value;
  }
  const need = cleanLine(found.need ?? "", MAX_NEED);
  if (!need) return { ok: false, error: "`--need` says what is blocking them" };
  const who = subjectOf(found.for, found.thread, cleanLine(found.plan ?? "", MAX_PLAN));
  return who.ok ? { ok: true, input: { need, subject: who.subject } } : who;
};

const hash = (v: string): string => {
  let h = 5381;
  for (let i = 0; i < v.length; i++) h = ((h << 5) + h + v.charCodeAt(i)) >>> 0;
  return h.toString(36);
};

/** What makes two unblock asks the same one: the thread and the need's words, case and punctuation aside. */
export const unblockKey = (i: UnblockInput): string =>
  cleanKey(`unblock:${i.subject.channelId}:${i.subject.threadTs}:${hash(i.need.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim())}`);

// ---------------------------------------------------------------- another person's journey

/** A journey somebody other than the owner asked for: whose it is and where they asked. */
export const journeySubject = (
  j: { readonly createdBy: string; readonly permalink: string },
  ownerSlackId: string,
): { readonly user: string; readonly link: string } | undefined => {
  const user = parseUserId(j.createdBy);
  return user && user !== ownerSlackId ? { user, link: j.permalink } : undefined;
};

/** The note on a stale journey that is not the owner's own: raise it as an unblock for that person, never as the owner's work. */
export const otherJourneyNote = (s: { user: string; link: string }, prefix: string): string =>
  s.link
    ? ` - NOT the owner's own: <@${s.user}> asked for it (${s.link}); if it needs the owner, raise it with \`${prefix} coordinator blocker <key> --for ${s.user} --thread ${s.link} "<what ${s.user} needs from the owner>"\`, never as the owner's work`
    : ` - NOT the owner's own: <@${s.user}> asked for it (no thread link kept); if it needs the owner, say who is stuck by name in the blocker sentence, never as the owner's work`;

export const selfFixDmText = (name: string, key: string, line: string, lang: CoordinatorLang = DEFAULT_LANG): string =>
  wordsOf(name, lang).selfFixDm(key, cleanLine(line, MAX_LINE));

// ---------------------------------------------------------------- digest

export type DigestLine = { readonly at: number; readonly text: string };

/** One digest line is a short sentence of plain text. */
export const digestLine = (text: string): string => cleanLine(text, MAX_LINE);

/** What the ticks of one local day cost: the last one in full, the day's running total. */
export type DayUsage = {
  readonly ticks: number;
  readonly costUsd: number;
  /** Input, output and cache tokens added up. */
  readonly tokens: number;
  readonly last: FooterUsage;
};

/** The digest's context footer: the last tick's usage line, then the day's total. Undefined when no tick has reported. */
export const digestFooter = (name: string, u: DayUsage | undefined, lang: CoordinatorLang = DEFAULT_LANG): string | undefined =>
  u ? `${usageFooter(u.last)} · ${wordsOf(name, lang).usageToday(u.ticks, u.costUsd, u.tokens)}` : undefined;

/** Adds one tick's usage to the day's total (the first tick starts it). */
export const addDayUsage = (prev: DayUsage | undefined, u: FooterUsage): DayUsage => ({
  ticks: (prev?.ticks ?? 0) + 1,
  costUsd: (prev?.costUsd ?? 0) + u.costUsd,
  tokens: (prev?.tokens ?? 0) + u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens,
  last: u,
});

/** The whole day's message, edited in place through the day. */
export const renderDigest = (
  name: string,
  day: string,
  lines: readonly DigestLine[],
  offsetMin: number,
  blockers: number,
  lang: CoordinatorLang = DEFAULT_LANG,
): string => {
  const w = wordsOf(name, lang);
  const shown = lines.slice(-DIGEST_MAX_LINES);
  const folded = lines.length - shown.length;
  return [
    w.digestTitle(day),
    ...(folded > 0 ? [w.earlierNotShown(folded)] : []),
    ...shown.map((l) => `- ${localClock(l.at, offsetMin)} ${l.text}`),
    ...(blockers > 0 ? [w.blockersWaiting(blockers)] : []),
  ].join("\n");
};

// ---------------------------------------------------------------- the turn

export type PictureItem = { readonly ref: string; readonly line: string };

/** What the judgment turn is handed: only items code cannot settle by itself. */
export type Picture = {
  readonly staleJourneys: readonly PictureItem[];
  readonly deadWorkers: readonly PictureItem[];
  readonly replaceTickets: readonly PictureItem[];
  readonly redPrs: readonly PictureItem[];
  readonly chasePrs: readonly PictureItem[];
  readonly unansweredThreads: readonly PictureItem[];
  readonly untrackedThreads: readonly PictureItem[];
  readonly approvedBlockers: readonly PictureItem[];
};

export const emptyPicture: Picture = {
  staleJourneys: [],
  deadWorkers: [],
  replaceTickets: [],
  redPrs: [],
  chasePrs: [],
  unansweredThreads: [],
  untrackedThreads: [],
  approvedBlockers: [],
};

export const pictureSize = (p: Picture): number =>
  p.staleJourneys.length +
  p.deadWorkers.length +
  p.replaceTickets.length +
  p.redPrs.length +
  p.chasePrs.length +
  p.unansweredThreads.length +
  p.untrackedThreads.length +
  p.approvedBlockers.length;

const section = (title: string, items: readonly PictureItem[]): string[] =>
  items.length === 0 ? [] : [`${title}:`, ...items.map((i) => `- ${i.ref}: ${i.line}`), ""];

/**
 * The text of one coordinator turn. It starts cold (a fresh session per day), so
 * everything it needs is here or in the journeys, never in carried context.
 */
export const coordinatorTurnText = (name: string, day: string, quiet: boolean, p: Picture, prefix: string, lang: CoordinatorLang = DEFAULT_LANG): string =>
  [
    `[coordinator ${day}] You are ${name}, the owner's housekeeping coordinator. This is a scheduled tick, nobody typed it, and you live only in the owner's DM. Your state is the journeys, watches, Orca runs, open PRs and threads, never memory: read them back (\`${prefix} journey list\`, \`${prefix} journey show <id>\`) before you act.`,
    "",
    "The picture below is what code could not settle by itself. Work through it, acting inside the owner's existing role:",
    "- stale journey: read it, then close it if it is done (`journey done`), resume it (start or steer the work), or `journey update --now` with what you found. Never leave it as it was.",
    `- stale journey marked NOT the owner's own: another person asked for it, in their own thread, so it is not the owner's work to start or drop. If it is stuck on something only the owner can give or decide, raise it as an unblock for that person (\`${prefix} coordinator blocker <key> --for <user> --thread <link> "<what they need>"\`); the owner's Approve continues in THEIR thread, not here. Otherwise \`journey update --now\` with what you found.`,
    "- dead worker: look at its task and decide redo, resume or drop; renew or re-bind what lapsed (`worker-ticket renew`, a new `watch worker`), inside the owner's role.",
    "- ticket past its lifetime: mint a replacement bound to the same dispatch the way the parallel guide says.",
    "- red CI on an own PR: read the failure and fix it through the self-fix procedure.",
    "- PR waiting on a reviewer: chase them in the PR, once, short.",
    "- unanswered owner thread: answer it or say what is blocking.",
    `- owner thread with no journey and no watch: read it. If it is the work of a journey that moved here, \`${prefix} journey move <id> --thread <slack link of that thread>\` (you run in a made-up daily thread, so always name it); if it is real work, \`journey add\` it or set a watch; if errors or a silent bot are in it, look into them or say what blocks. Nothing to track: say so in one \`coordinator act\` line.`,
    "- approved blocker: the owner said go ahead, do it.",
    "",
    "Rules that do not bend:",
    `- You never grant yourself anything beyond the owner's role and never write to prod. A blocker that needs a grant beyond the role, a prod write, a decision only the owner can make, or the same fix failing twice goes through \`${prefix} coordinator blocker <key> --kind <permission|prod-write|decision|repeat-failure|other> "<what, in one or two sentences>"\` and nowhere else: code puts it to the owner once (prod ones again and again). Add \`--prod\` when it touches prod, then state the facts it asks for.`,
    `- A prod item that is urgent and low-risk is the one thing code lets you fix yourself: \`coordinator blocker\` answers \`self-fix\` only then. After you fix it run \`${prefix} coordinator fixed <key> "<what you did>"\`.`,
    `- Every action you take is one short line: \`${prefix} coordinator act "<what you did>"\`. That is the digest; do not post anywhere yourself, and do not post in this thread.`,
    lang === "vi"
      ? `- Language: the owner talks to you in Vietnamese, so write the text of every \`coordinator act\`, \`coordinator blocker\` and \`coordinator fixed\` call, and any closing note, in Vietnamese (call the owner "anh", yourself "em"). Same style as ever: no capital at the start of a line, no trailing dot, no em dashes. Keep ids, keys, commands and PR numbers as they are.`
      : `- Language: write the text of every \`coordinator act\`, \`coordinator blocker\` and \`coordinator fixed\` call, and any closing note, in English. Same style as ever: no capital at the start of a line, no trailing dot, no em dashes.`,
    quiet
      ? "- It is quiet hours: do not message anyone, comment on GitHub or ping a person. Work that pings waits for morning."
      : "- Ping people sparingly: one chase per PR, no repeats.",
    "- Never repeat a blocker already raised: code refuses it.",
    `- Sign nothing as Jarvis: everything you write on the owner's behalf in the DM is ${name}.`,
    "- When you are done end with NO_REPLY.",
    "",
    ...section("Stale or finished-looking journeys", p.staleJourneys),
    ...section("Dead, blocked or idle Orca workers", p.deadWorkers),
    ...section("Worker tickets past their lifetime", p.replaceTickets),
    ...section("Own PRs with red CI", p.redPrs),
    ...section("Own PRs waiting on a reviewer", p.chasePrs),
    ...section("Owner threads nobody answered", p.unansweredThreads),
    ...section("Owner threads with work going on, no open journey and no watch", p.untrackedThreads),
    ...section("Blockers the owner approved", p.approvedBlockers),
  ]
    .join("\n")
    .trimEnd();

export const ageLine = (ms: number): string => humanDuration(ms);

// ---------------------------------------------------------------- talking to it

/** What a message the coordinator posted is (`chat`: the root of a thread the owner opened by addressing it by name), so a reply under it says what it answers. */
export const COORDINATOR_POST_KINDS = ["digest", "blocker", "fixed", "chat"] as const;
export type CoordinatorPostKind = (typeof COORDINATOR_POST_KINDS)[number];
export const isPostKind = (v: string): v is CoordinatorPostKind => (COORDINATOR_POST_KINDS as readonly string[]).includes(v);

/** What may follow the name for it to count as addressing: a space, punctuation or the end (so `Aidean` is not `Aide`). */
const SEPARATORS = /^[\s,.:;!?\u2026-]+/u;

/** The text after the name and its separator, when the text opens with the name; "" for the bare name. Undefined when it does not open with it. */
const afterName = (name: string, text: string, botUserId?: string): string | undefined => {
  const n = name.trim().normalize("NFC").toLowerCase();
  let t = text.trim().normalize("NFC");
  // The bot's own tag in front ("<@BOT> Name ...") is how a person calls it in a DM; a tag of anyone else is a message for them.
  if (botUserId) {
    const tag = new RegExp(`^<@${botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\|[^>]*)?>[\\s,.:;!?\u2026-]*`, "u");
    for (let m = tag.exec(t); m; m = tag.exec(t)) t = t.slice(m[0].length);
  }
  if (!n || !t.toLowerCase().startsWith(n)) return undefined;
  const rest = t.slice(n.length);
  if (rest !== "" && !SEPARATORS.test(rest)) return undefined;
  return rest.replace(SEPARATORS, "").trim();
};

/**
 * The owner's top-level message addressed to the coordinator by its name ("<name> oi ...", "<name>, ...", also behind the
 * bot's own tag: "<@BOT> <name> ..."), case as typed, with the tag, the name and its separator cut off. Undefined when the
 * text does not open with the name, or is only the name (see `opensWithName` for that). Only the start counts: a name inside
 * a sentence is a sentence about it, not to it.
 */
export const addressedTo = (name: string, text: string, botUserId?: string): string | undefined => afterName(name, text, botUserId) || undefined;

/** True when the text opens with the name, the bare name alone included (the owner calling it): what opens a thread with the coordinator. */
export const opensWithName = (name: string, text: string, botUserId?: string): boolean => afterName(name, text, botUserId) !== undefined;

/** What a reply is under, per kind of post. */
const UNDER: Readonly<Record<CoordinatorPostKind, string>> = {
  digest: "your digest",
  blocker: "a blocker you raised",
  fixed: "a self-fix note of yours",
  chat: "a thread the owner opened by addressing you",
};

/**
 * The text of a turn the owner started by writing to the coordinator (a reply under one of its messages, or a message
 * that opens with its name). Same session and same powers as the tick's turn, never the owner bit; the answer is its
 * closing reply, which code posts in the thread the owner wrote in, signed with the name.
 */
export const coordinatorChatText = (
  name: string,
  day: string,
  under: CoordinatorPostKind | "name" | "called",
  said: string,
  prefix: string,
  lang: CoordinatorLang = DEFAULT_LANG,
): string =>
  [
    `[coordinator ${day}] You are ${name}, the owner's housekeeping coordinator. The owner wrote to you in their DM${under === "name" ? ", addressing you by name" : under === "called" ? ", calling you by name and nothing else" : `, as a reply under ${UNDER[under]}`}. Nobody else can reach you this way.`,
    `Your state is the journeys, watches, Orca runs, open PRs and threads, never memory: read them back (\`${prefix} journey list\`, \`${prefix} journey show <id>\`, \`${prefix} coordinator status\`) before you answer what you are tracking.`,
    "",
    "- They are awake and talking to you: answer now. Quiet hours do not apply to this turn.",
    `- Answer as a person would: short and direct, in your final reply. Code posts that reply in the thread they wrote in, signed ${name}. Do not post it yourself, and do not end with NO_REPLY unless there is truly nothing to say.`,
    `- You have the same powers as your tick, inside the owner's role and nothing beyond it: close or update a journey they name, renew what lapsed, drop a blocker (\`${prefix} coordinator blocker\` still decides in code, \`${prefix} coordinator act "<what I did>"\` records it in the digest). Do what they ask when it is inside that; say plainly when it is not. A prod write, a grant beyond the role or a decision that is theirs is still theirs.`,
    lang === "vi"
      ? `- Language: the owner talks to you in Vietnamese: answer in Vietnamese (call the owner "anh", yourself "em"), and write the text of every \`coordinator act\` in Vietnamese too, same style as ever: no capital at the start of a line, no trailing dot, no em dashes. Keep ids, keys, commands and PR numbers as they are.`
      : `- Language: answer in English, and write the text of every \`coordinator act\` in English, same style as ever: no capital at the start of a line, no trailing dot, no em dashes.`,
    `- Sign nothing as Jarvis: you are ${name}.`,
    "",
    ...(under === "called"
      ? ["The owner only called your name, with no question: tell them briefly what you are on and what waits for them (read your state back first), and ask nothing back unless something needs their decision."]
      : ["The owner wrote:", said.trim()]),
  ].join("\n");
