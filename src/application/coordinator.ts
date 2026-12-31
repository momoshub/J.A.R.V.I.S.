/**
 * The coordinator's tick (see domain/coordinator.ts for the why and the rules).
 *
 * Every `COORDINATOR_INTERVAL_MS`, outside any turn, it rebuilds its picture from the
 * bot's own records - journeys, worker tickets, watches, Orca tasks, open PRs,
 * the owner's unanswered threads - and never from a session. What code can
 * settle it settles itself (close a journey that sat at 100%, renew a worker
 * ticket that is about to lapse, re-arm a lapsed `watch worker`) and says so as
 * one line in the day's digest, a single DM message edited through the day.
 * What needs judgment goes to ONE turn in the owner's DM, a fresh session per
 * day, run as the owner with the owner's existing role and nothing more. A wall
 * the owner has to knock down is raised through `blocker` (Approve / Reject
 * buttons, decided in code): once for a non-prod one, again and again for a
 * prod one, with the one exception the rules in the domain spell out.
 *
 * Quiet hours hold every ping (the first digest post, a non-prod blocker, the
 * turn, which may message people); prod blockers and edits do not wait.
 */
import {
  EXTRA_GRANT_TTL_MS,
  MAX_TEXT_LINKS,
  describeExtraTarget,
  extraAskLive,
  extraBlockerKey,
  priorExtraAsk,
  linkedChannels,
  routeExtraTarget,
  type ChannelFacts,
  type ExtraTarget,
  type WriteTargetPurpose,
} from "../domain/extraWriteTarget.ts";
import { coveredBy, explicitTargets, type WatchGrant } from "../domain/writeTargets.ts";
import type { ExtraWriteGrants } from "./extraWriteGrants.ts";
import {
  DAY_MS,
  HOUR_MS,
  DEFAULT_PROD_REPING_MS,
  DEFAULT_STALE_JOURNEY_MS,
  NUDGE_REPEAT_MS,
  ageLine,
  untrackedThreads,
  blockerDue,
  blockerText,
  MAX_UNBLOCKS_PER_DAY,
  hasSubject,
  journeySubject,
  otherJourneyNote,
  type BlockerSubject,
  cleanKey,
  digestFooter,
  digestLine,
  dispatchIdsOf,
  emptyPicture,
  inQuietHours,
  journeyAction,
  coordinatorTurnText,
  coordinatorChatText,
  addressedTo,
  opensWithName,
  localDay,
  jobDone,
  lapsedWorkerDispatch,
  wordsOf,
  pictureSize,
  prFindings,
  rearmPlan,
  type JobFacts,
  renderDigest,
  routeBlocker,
  selfFixDmText,
  ticketAction,
  COORDINATOR_APPROVE_ACTION,
  COORDINATOR_REJECT_ACTION,
  type BlockerFacts,
  type BlockerKind,
  type BlockerRoute,
  type CoordinatorLang,
  type CoordinatorPostKind,
  type OwnPr,
  type Picture,
  type PictureItem,
  type TicketFacts,
} from "../domain/coordinator.ts";
import type { FooterUsage } from "../domain/usageFooter.ts";
import { watchesWorker, withAfterTs } from "../domain/watch.ts";
import { claimFindings, findingLine, holderLine, RELEASE_WHY, type ClaimFacts } from "../domain/writerClaim.ts";
import { WORKER_TTL_DEFAULT_MS } from "../domain/workerTicket.ts";
import type { StuckWork } from "../domain/stuckWork.ts";
import type { JourneyRepo } from "../infrastructure/db/journeyRepo.ts";
import type { CoordinatorBlocker, CoordinatorRepo, WriteTargetAsk } from "../infrastructure/db/coordinatorRepo.ts";
import { DAY_THREAD_SUFFIX, isDayThread } from "../domain/journey.ts";
import type { ActiveThread, EndedThread } from "../infrastructure/db/messageRepo.ts";
import type { Watch, WatchRepo } from "../infrastructure/db/watchRepo.ts";
import { logAndIgnore } from "./ignoredError.ts";
import type { Clock } from "./ports.ts";
import type { SlackAdminPort } from "./slackAdmin.ts";

/**
 * A lapsed `watch worker`, armed again (the wiring `watchWiring.ts` hands to the watcher). The new watch is the
 * same job on the same thread; its write grant, if the lapsed one held one, is carried over only inside
 * the limits a fired turn's re-arm has (`rearmPlan`: 30 days counted from the FIRST watch of the chain,
 * walked back through `parentWatchId`, and a bounded number of children), otherwise it is plain.
 */
export const rearmWatch = (
  watches: Pick<WatchRepo, "get" | "waiting" | "add">,
  w: Watch,
  now: number,
  /**
   * A critical watch armed again after its turn failed: how often it polls, that it stays critical and that its owner DM is already
   * accounted for. A `watch pr` follow-up (bug #109): its moved-on check, the deadline of the watch that fired, and for a critical
   * one the `--of` it stands as.
   */
  extra?: RearmExtra,
): number => {
  const made = armAgain(watches, w, now, extra);
  return made.id;
};

type RearmExtra = {
  readonly everyMs?: number;
  readonly critical?: boolean;
  readonly alerted?: boolean;
  readonly check?: string;
  readonly deadlineAt?: number;
  readonly successorOf?: number;
};

const armAgain = (
  watches: Pick<WatchRepo, "get" | "waiting" | "add">,
  w: Watch,
  now: number,
  extra?: RearmExtra,
): { readonly id: number } => {
  let root = w;
  for (let hops = 0; root.parentWatchId && hops < 100; hops++) root = watches.get(root.parentWatchId) ?? root;
  const children = watches.waiting(500).filter((x) => x.parentWatchId === w.id).length;
  const plan = rearmPlan(w, now, root.createdAt, children);
  return {
    id: watches.add(
      {
        channelId: w.channelId,
        threadTs: w.threadTs,
        slackUserId: w.slackUserId,
        note: w.note,
        // A reply watch armed again starts after the message that fired it, not at the moment it was first set.
        check: extra?.check ?? (w.replyAfter ? withAfterTs(w.check, w.replyAfter) : w.check),
        ...(w.replyChannel ? { replyChannel: w.replyChannel, replyRoot: w.replyRoot, replyFrom: w.replyFrom, replyAfter: w.replyAfter } : {}),
        everyMs: extra?.everyMs ?? w.everyMs,
        deadlineAt: extra?.deadlineAt ?? plan.deadlineAt,
        createdAt: now,
        ...(extra?.critical ? { critical: true } : {}),
        ...(extra?.successorOf ? { successorOf: extra.successorOf } : {}),
        ...(extra?.alerted ? { alerted: true } : {}),
        ...(plan.grant ? { createdBy: w.createdBy, writeTargets: w.writeTargets, parentWatchId: w.id } : {}),
      },
      now,
    ).id,
  };
};

/** The actor the coordinator's own journey and ticket changes are filed under. */
export const COORDINATOR_ACTOR = "coordinator";

/** An owner thread nobody answered for this long counts. */
export const UNANSWERED_AFTER_MS = 2 * HOUR_MS;
/** Only the last days are looked at. */
export const UNANSWERED_WINDOW_MS = 3 * DAY_MS;
/** A thread the owner wrote in this recently, with no journey or watch, is looked at. */
export const UNTRACKED_WINDOW_MS = 12 * HOUR_MS;
/** Turns a thread needs to count as work and not a one-line question. */
export const UNTRACKED_MIN_TURNS = 4;
/** A dead worker is put to the turn again after this long. */
export const WORKER_REPEAT_MS = 6 * HOUR_MS;
/** A `coordinator fixed` is accepted this long after the `blocker` that answered `self-fix`. */
export const SELF_FIX_GRANT_MS = 6 * HOUR_MS;
/** Threads and PRs handed to one turn, so a backlog is worked down, not dumped. */
const PICTURE_CAP = 6;

export type CoordinatorTurnRequest = {
  channelId: string;
  threadTs: string;
  slackUserId: string;
  text: string;
  unprompted: boolean;
  loop: boolean;
  hold: boolean;
  /** Answer whether the turn really ran: an ignored or restart-cut turn is not one that handled its picture. */
  reportRan: true;
  trigger?: "loop";
  /** The inbox row of the owner's message this turn answers, so a restart cuts it and the next process answers again. */
  inboxRowId?: number;
};

/** A message the owner typed in their DM, as the Slack intake saw it. */
export type OwnerMessage = {
  readonly channelId: string;
  readonly userId: string;
  /** The thread it was written in; its own ts for a top-level message. */
  readonly threadTs: string;
  readonly messageTs: string;
  readonly text: string;
  /** The gateway inbox row it came in on; set, a restart cuts the turn and the next process answers the message again. */
  readonly inboxRowId?: number;
};

export type CoordinatorDeps = {
  readonly clock: Clock;
  readonly ownerSlackId: string;
  /** The display name every message is signed with and the turn answers to (`COORDINATOR_NAME`). */
  readonly name: string;
  /** The bot's own Slack user id, so its tag in front of the name ("<@BOT> Name ...") still counts as addressing. */
  readonly botUserId?: () => Promise<string | undefined>;
  readonly repo: CoordinatorRepo;
  readonly journeys: JourneyRepo;
  readonly slack: Pick<SlackAdminPort, "postDm" | "update" | "postDmInteractive" | "settleInteractive" | "post"> & {
    openDm?: SlackAdminPort["openDm"];
  };
  /** Bound worker tickets never revoked, live or lapsed, and the renewal that revives them (inside the owner's role: it is the minter's own ticket). */
  readonly tickets: {
    bound: () => readonly TicketFacts[];
    renew: (id: string, ttlMs: number) => { ok: true; expiresAt: number } | { ok: false; error: string };
  };
  readonly watches: {
    waiting: () => readonly Watch[];
    lapsedSince: (since: number) => readonly Watch[];
  };
  /** The live writer claims (one writer per job, domain/writerClaim.ts) and the release of one. Absent: no claims are watched. */
  readonly claims?: {
    live: () => readonly ClaimFacts[];
    release: (id: number, why: string) => boolean;
    /** Which of these dispatch ids Orca says ended (completed, failed, stopped, exited, unknown to it). Absent, or a throw: only the scan's dead ones count. */
    ended?: (dispatchIds: readonly string[]) => Promise<ReadonlySet<string>>;
  };
  /** What a dispatch's claim and PR say about its job (merged/closed PR, released claim); undefined when unreadable, which refuses nothing. */
  readonly jobFacts?: (dispatchId: string) => Promise<JobFacts | undefined>;
  /** `orca orchestration worker-stop` of an idle dispatch whose work is done, so it settles; true when Orca closed it. */
  readonly stopWorker?: (dispatchId: string) => Promise<boolean>;
  /** Dispatched Orca tasks whose worker is gone, and quiet PRs (the stuck-work probe). */
  readonly scan: () => Promise<StuckWork>;
  /** Open PRs of the bot's own repo with CI and reviewer state. */
  readonly ownPrs: () => Promise<{ readonly prs: readonly OwnPr[]; readonly problem?: string }>;
  readonly unanswered: (slackUserId: string, since: number, before: number) => readonly EndedThread[];
  /** Threads the owner wrote in since `since` with at least `minTurns` turns, newest first. Absent: untracked threads are not looked for. */
  readonly activeThreads?: (slackUserId: string, since: number, minTurns: number) => readonly ActiveThread[];
  /** `usage` is what the turn cost, when the model reported it: it goes into the digest's footer, and only for a turn that `ran`. */
  readonly runTurn: (req: CoordinatorTurnRequest) => Promise<{ text: string; ran?: boolean; cut?: boolean; usage?: FooterUsage } | undefined | void>;
  /** The language of the digest, of blockers and of what the turn writes. Vietnamese when left out. */
  readonly lang?: CoordinatorLang;
  /** Minutes east of UTC the owner's day is read in. */
  readonly offsetMinutes: () => number;
  readonly quiet: { readonly startHour: number; readonly endHour: number };
  /** False while a restart drains: the tick holds. */
  readonly enabled?: () => boolean;
  readonly staleJourneyMs?: number;
  readonly repingMs?: number;
  readonly prefix: string;
  /** False when no tick is scheduled (`COORDINATOR_INTERVAL_MS=0`): nothing would raise a held blocker later, so an unblock is put at once. */
  readonly scheduled?: boolean;
  /** False (`SELF_FIX=off`): the prod `self-fix` route is closed, so an urgent low-risk prod blocker is put to the owner like any other. */
  readonly selfFix?: boolean;
  /** What Slack shows about a channel (kind, name, shared, archived, member), for `writeTarget`. Absent or undefined: unreadable, never public. */
  readonly channelFacts?: (channel: string) => Promise<ChannelFacts | undefined>;
  /** Where an approved extra post of a watch-fired turn is held for the Slack proxy. Absent: nothing is approved in code, all go to the owner. */
  readonly extraGrants?: ExtraWriteGrants;
  readonly log?: (msg: string) => void;
};

export type BlockerInput = {
  readonly key: string;
  readonly kind: BlockerKind;
  readonly text: string;
  readonly facts: BlockerFacts;
  /** Who is stuck, when it is a person other than the owner (the kind is then `unblock`). */
  readonly subject?: BlockerSubject;
  /** Kind `write-target`: the watch, the place and the exact text an owner's Approve posts. */
  readonly writeTarget?: WriteTargetAsk;
};

/** A watch-fired turn asks to post once somewhere its watch was not set to write (`write-target`, bug #100). */
export type WriteTargetInput = {
  /** The turn's run ticket: the grant reaches that turn's Slack calls only. */
  readonly turnKey: string;
  readonly grant: WatchGrant;
  readonly target: ExtraTarget;
  readonly purpose: WriteTargetPurpose;
  readonly text: string;
  /** The watch's own thread, where the turn runs. */
  readonly channelId: string;
  readonly threadTs: string;
};

/** Owner asks about extra posts within a day, so a looping watch cannot flood the DM. */
export const MAX_WRITE_TARGET_ASKS_PER_DAY = 10;

/**
 * The marks (`coordinator_actions`, kept for good) of an extra post approved in code: one per watch ever, and one per watch THREAD
 * per day, because a watch that keeps following re-arms as a new watch (a new id) in the same thread.
 */
const WRITE_TARGET_MARK = "write-target";
const WRITE_TARGET_THREAD_MARK = "write-target-thread";

export type Coordinator = {
  /** One tick. Never throws, never overlaps itself. */
  tick: () => Promise<void>;
  /** A turn reports a wall; code routes it. The string is what the turn is told. */
  blocker: (input: BlockerInput) => Promise<string>;
  /** A watch-fired turn's one extra post: approved in code (a one-use grant for that turn) or put to the owner. The string is what the turn is told. */
  writeTarget: (input: WriteTargetInput) => Promise<string>;
  /** A line in today's digest. */
  act: (line: string) => Promise<void>;
  /** A prod item fixed under the self-fix rule: the digest line and one direct DM line. False (nothing posted) when no self-fix was granted for that key. */
  fixed: (key: string, line: string) => Promise<boolean>;
  /** The owner says to leave this dispatch's worker alone: recorded, read when its watch lapses (the idle worker of a finished job is then not stopped). */
  stopRearm: (dispatchId: string) => void;
  /** What the coordinator holds right now, for `coordinator status`. */
  status: () => string;
  /**
   * The owner wrote to it: a reply under one of its messages, or a top-level message that opens with its name, in the owner's
   * DM. True when it took the message (a turn ran, or failed and said so); false when the message is for the normal bot.
   */
  chat: (m: OwnerMessage) => Promise<boolean>;
  /**
   * The real Slack thread for something set in the coordinator's made-up day thread (`dayThreadTs`), which is a session key and
   * no message (bug #105): a watch homed there posted top-level in the owner's DM when it fired. The answer is today's digest
   * message; when there is none yet (the first digest post waits out quiet hours) it is posted now, empty, and becomes the
   * digest. Undefined for any other thread or channel, or when Slack refused the post.
   */
  dayHome: (channelId: string, threadTs: string) => Promise<string | undefined>;
};

const ref = (kind: string, id: string | number): string => `${kind}:${id}`;

/** The mark (`coordinator_actions`, kept for good) of a dispatch whose worker is left alone when its watch lapses. */
const STOP_REARM_MARK = "rearm-stop";

export const createCoordinator = (deps: CoordinatorDeps): Coordinator => {
  const log = deps.log ?? (() => {});
  const words = wordsOf(deps.name, deps.lang);
  /** Why a write-target ask that waited past the day its Approve could post is closed as the same thread asks again (bug #114). */
  const staleAskClosed =
    deps.lang === "en"
      ? "closed: it waited more than a day, and the same thread asked again in a newer message"
      : "đã đóng: việc này chờ quá một ngày, và cùng thread đó đã hỏi lại ở một tin mới hơn";
  const staleMs = deps.staleJourneyMs ?? DEFAULT_STALE_JOURNEY_MS;
  const repingMs = deps.repingMs ?? DEFAULT_PROD_REPING_MS;
  let running = false;
  let turnRunning = false;

  const quietNow = (): boolean => inQuietHours(deps.clock(), deps.offsetMinutes(), deps.quiet.startHour, deps.quiet.endHour);
  /**
   * The coordinator's day starts when quiet hours end (05:00), not at midnight: what happens at 23:00 belongs to
   * the day that began that morning, so a line held for quiet hours is posted with that day's digest
   * instead of being stranded by the calendar rolling over. Without quiet hours it is the calendar day.
   */
  const dayAt = (at: number): string =>
    localDay(deps.quiet.startHour === deps.quiet.endHour ? at : at - deps.quiet.endHour * HOUR_MS, deps.offsetMinutes());
  const today = (): string => dayAt(deps.clock());

  /** The digest text last written per day, so an unchanged digest is not edited again. */
  const rendered = new Map<string, string>();

  /** One digest message per day, edited in place; the first post waits out quiet hours. */
  // The day's digest posted early as the home of a day-thread watch (`dayHome`); a refresh waits for it so the day gets one message.
  let anchoring: Promise<string | undefined> | undefined;
  const refreshDigest = async (): Promise<void> => {
    if (anchoring) await anchoring.catch(() => undefined);
    // Yesterday's too: a line held through the night is posted with its own day, not lost to the rollover.
    for (const day of [dayAt(deps.clock() - DAY_MS), today()]) {
      const lines = deps.repo.lines(day);
      if (lines.length === 0) continue;
      const text = renderDigest(deps.name, day, lines, deps.offsetMinutes(), deps.repo.pending().length, deps.lang);
      // The usage footer is part of what is written: a tick that only cost something still edits the message.
      const footer = digestFooter(deps.name, deps.repo.usage(day), deps.lang);
      const written = `${text}\n${footer ?? ""}`;
      if (written === rendered.get(day)) continue;
      const where = deps.repo.digest(day);
      if (where) {
        await deps.slack.update(where.channel, where.ts, text, deps.name, footer);
        rendered.set(day, written);
        continue;
      }
      if (quietNow()) continue;
      const posted = await deps.slack.postDm(deps.ownerSlackId, text, deps.name, undefined, footer);
      if (posted) {
        deps.repo.setDigest(day, posted.channel, posted.ts);
        deps.repo.addPost(posted.channel, posted.ts, "digest", deps.clock());
        rendered.set(day, written);
      }
    }
  };

  const act = async (line: string): Promise<void> => {
    const text = digestLine(line);
    if (!text) return;
    deps.repo.addLine(today(), deps.clock(), text);
    await refreshDigest().catch(logAndIgnore("coordinator digest"));
  };

  /** Put a blocker to the owner now: a new message, and the previous one (a prod re-ask) is settled. */
  const raise = async (b: CoordinatorBlocker): Promise<boolean> => {
    const posted = await deps.slack.postDmInteractive(
      deps.ownerSlackId,
      blockerText(deps.name, b, b.raisedCount, deps.lang),
      [
        { actionId: COORDINATOR_APPROVE_ACTION, label: words.approve, value: String(b.id), style: "primary" },
        { actionId: COORDINATOR_REJECT_ACTION, label: words.reject, value: String(b.id), style: "danger" },
      ],
      deps.name,
    );
    if (!posted) {
      log(`could not raise blocker ${b.id}; trying again next tick`);
      return false;
    }
    const before = { channel: b.noticeChannel, ts: b.noticeTs };
    deps.repo.setNotice(b.id, posted.channel, posted.ts);
    deps.repo.addPost(posted.channel, posted.ts, "blocker", deps.clock());
    deps.repo.raised(b.id, deps.clock());
    if (before.channel && before.ts) {
      await deps.slack
        .settleInteractive(before.channel, before.ts, words.askedAgain(b.id), deps.name)
        .catch(logAndIgnore("coordinator superseded blocker"));
    }
    await act(words.blockerPut(b.prod, b.id, b.kind, `${b.forUser ? `<@${b.forUser}>: ` : ""}${b.text}`));
    return true;
  };

  /** A pending blocker the coordinator fixed itself: closed, and the message that asked is settled so nobody presses it. */
  const closeAsked = async (b: CoordinatorBlocker, why: string): Promise<void> => {
    if (!deps.repo.close(b.id, deps.clock())) return;
    await settleClosed(b, why);
  };

  /** The owner's DM of a row just closed loses its buttons and says why; one digest line. */
  const settleClosed = async (b: CoordinatorBlocker, why: string): Promise<void> => {
    if (b.noticeChannel && b.noticeTs) {
      await deps.slack
        .settleInteractive(b.noticeChannel, b.noticeTs, words.closedAsked(b.id, b.kind, b.text, why), deps.name)
        .catch(logAndIgnore("coordinator closed blocker"));
    }
    await act(words.blockerClosed(b.id, why));
  };

  /** What a turn that asked the owner to unblock a person is told (it then tells that person in one line). */
  const unblockReply = async (b: CoordinatorBlocker, route: BlockerRoute): Promise<string> => {
    // The coordinator never approves an unblock itself (that would be acting as the owner with nobody pressing): an `approve` route, which cannot arise for kind `unblock`, is put to the owner like a raise.
    if (route.route === "raise" || route.route === "approve") {
      if (await raise(b)) return "raised to the owner. Do not ask again. Tell the person in one line that the owner was asked.";
      return deps.scheduled === false
        ? "the owner could not be reached just now and nothing retries it. Tell the person to ask the owner directly."
        : "the owner could not be reached just now; it is tried again soon. Tell the person in one line that the owner will be asked.";
    }
    if (route.route === "self-fix") return "held: nothing to do here.";
    const why: Record<typeof route.why, string> = {
      "already-raised": "the owner was already asked about this and is not asked twice. Tell the person in one line that the owner was asked.",
      decided: `the owner already decided it (${b.state}). ${b.state === "rejected" ? "Tell the person the owner said no." : "Carry on in their thread; do not ask again."}`,
      "not-due": "the owner was just asked. Tell the person in one line that the owner was asked.",
      "quiet-hours": "the owner is asked when quiet hours end. Tell the person in one line that the owner will be asked in the morning.",
    };
    return `held: ${why[route.why]}`;
  };

  /** What a watch-fired turn whose extra post was put to the owner is told. It never posts it itself. */
  const writeTargetReply = async (b: CoordinatorBlocker, route: BlockerRoute): Promise<string> => {
    const tail = "Do not post it yourself and do not ask the owner in the thread: their Approve posts exactly that text there, their Reject is told in this thread.";
    if (route.route === "raise" || route.route === "approve" || route.route === "self-fix") {
      if (await raise(b)) return `put to the owner (blocker #${b.id}). ${tail}`;
      return `the owner could not be reached just now; it is tried again soon (blocker #${b.id}). ${tail}`;
    }
    const why: Record<typeof route.why, string> = {
      "already-raised": `the owner was already asked about exactly this (blocker #${b.id}).`,
      decided: `the owner already decided it (${b.state}).`,
      "not-due": `the owner was just asked (blocker #${b.id}).`,
      "quiet-hours": `held for quiet hours; the owner is asked when they end (blocker #${b.id}).`,
    };
    return `held: ${why[route.why]} ${tail}`;
  };

  const blockerOnce = async (input: BlockerInput): Promise<string> => {
    const key = cleanKey(input.key);
    const text = digestLine(input.text);
    if (!key || !text) return "A blocker needs a key and a sentence of what is in the way. Nothing was raised.";
    const now = deps.clock();
    const prior = deps.repo.blockerByKey(key);
    // With no tick scheduled nothing would raise a held unblock later, so quiet hours do not hold it.
    const quiet = quietNow() && !(input.subject && deps.scheduled === false);
    // A person's unblock is always kind `unblock` for the rules (never an `other` wall the coordinator may approve itself).
    // SELF_FIX=off: a prod item is never reported reversible here, which is what keeps it out of the `self-fix` route (a fact not stated is false).
    const facts = deps.selfFix === false && input.facts.prod ? { ...input.facts, reversible: false } : input.facts;
    const route: BlockerRoute = routeBlocker(facts, prior, now, { quiet, repingMs, kind: input.subject ? "unblock" : input.kind, text });
    if (route.route === "self-fix") {
      // The grant `fixed` checks, and the end of any earlier ask: an owner asked about something the coordinator is now fixing would be asked all night.
      deps.repo.mark("selffix", key, now);
      if (prior?.state === "pending") await closeAsked(prior, words.nowFixed);
      return `self-fix: prod, urgent and low-risk (reversible, no data write, no schema change, no secret or IAM change), inside the owner's role. Do it, then run \`${deps.prefix} coordinator fixed ${key} "<what you did>"\`.`;
    }
    if (input.subject && !prior && deps.repo.unblocksSince(now - DAY_MS) >= MAX_UNBLOCKS_PER_DAY) {
      return "The owner has been asked to unblock people the most times in a day, so this one was not sent. Tell the person to ask the owner directly.";
    }
    if (input.writeTarget && !prior && deps.repo.openedSince("write-target", now - DAY_MS) >= MAX_WRITE_TARGET_ASKS_PER_DAY) {
      return "refused: the owner has been asked about extra posts the most times in a day, so this one was not sent. Do not post it; say in this thread in one line that it waits for the owner.";
    }
    const b = deps.repo.openBlocker(
      { key, kind: input.subject ? "unblock" : input.kind, prod: input.facts.prod, text, ...(input.subject ? { subject: input.subject } : {}), ...(input.writeTarget ? { writeTarget: input.writeTarget } : {}) },
      now,
    );
    if (input.subject) return unblockReply(b, route);
    if (input.writeTarget) return writeTargetReply(b, route);
    if (route.route === "approve") {
      // Decided here, in code, from the facts and the sentence: never from anything a person wrote. It is handled on the spot
      // (the turn that asked is told below), so the next tick does not hand it over as one the owner approved.
      if (deps.repo.decide(b.id, "approved", now)) {
        deps.repo.markHandled(b.id, now);
        await act(`blocker #${b.id} (${b.kind}) approved by me (non-prod, low-risk, inside your role): ${b.text}`);
      }
      return `approved by me: non-prod, low-risk (reversible, no data write, no schema change, no secret or IAM change), inside the owner's role, no owner decision. Go ahead and do it; the owner was not asked.`;
    }
    if (route.route === "raise") {
      await raise(b);
      return input.facts.prod
        ? `raised to the owner (prod: they are asked again until they act). Do not repeat it. Leave it and move on.`
        : `raised to the owner once. Do not repeat it. Leave it and move on.`;
    }
    const why: Record<typeof route.why, string> = {
      "already-raised": "already put to the owner; they are not asked twice. Leave it.",
      decided: "the owner already decided it (see the digest). Act on that decision, do not raise it again.",
      "not-due": "already put to the owner a moment ago; it is asked again on its own. Leave it.",
      "quiet-hours": "held for quiet hours; it is put to the owner when they end. Leave it.",
    };
    return `held: ${why[route.why]}`;
  };

  const writeTarget = async (input: WriteTargetInput): Promise<string> => {
    const grants = deps.extraGrants;
    const { turnKey, grant, target, purpose } = input;
    const text = input.text.trim();
    // One ask per turn, taken in one synchronous step before any await: a parallel second ask loses here.
    if (grants && !grants.reserve(turnKey)) return "refused: this turn already asked for its one extra place. Nothing changed.";
    let settled = false;
    try {
      if (target.channel === input.channelId && (!target.threadTs || target.threadTs === input.threadTs)) {
        return "that is where this turn already writes: post there as usual. Nothing was asked.";
      }
      if (!target.threadTs ? explicitTargets(grant.targets).some((t) => t.channel === target.channel && !t.threadTs) : coveredBy(grant.targets, { channel: target.channel, threadTs: target.threadTs })) {
        return `watch #${grant.watchId} was already set to write there: post as usual. Nothing was asked.`;
      }
      const facts = deps.channelFacts ?? (async () => undefined);
      const linked = linkedChannels(text);
      const [targetInfo, source, linkedInfo] = await Promise.all([
        facts(target.channel).catch(() => undefined),
        facts(input.channelId).catch(() => undefined),
        Promise.all(linked.slice(0, MAX_TEXT_LINKS).map(async (channel) => ({ channel, info: await facts(channel).catch(() => undefined) }))),
      ]);
      const where = describeExtraTarget(target);
      // What the owner already said about this thread posting there (bug #114), read after the awaits and acted on in the same
      // synchronous run, before anything is approved in code or asked: a Reject binds the code's own approval too.
      const now = deps.clock();
      const cols = [input.channelId, input.threadTs, target.channel, target.threadTs ?? ""] as const;
      const latest = deps.repo.lastWriteTargetAsk(...cols);
      const refusal = deps.repo.lastWriteTargetAsk(...cols, "rejected");
      const earlier = priorExtraAsk(refusal, latest, now);
      const leave = "Do not post it yourself and do not ask the owner in the thread.";
      if (earlier !== "ask") settled = true;
      if (earlier === "refused") {
        return `refused: the owner already said no to posting into ${where} from this thread (blocker #${refusal?.id}). Do not post it, do not ask again and do not ask the owner in the thread; say in this thread in one line that the owner declined it.`;
      }
      if (earlier === "pending") {
        return latest?.lastRaisedAt
          ? `held: the owner was already asked about posting into ${where} from this thread (blocker #${latest.id}); they are not asked twice. ${leave}`
          : `held: an ask about posting into ${where} from this thread already waits to be put to the owner (blocker #${latest?.id}); it is not asked twice. ${leave}`;
      }
      if (earlier === "approved") return `held: the owner approved a post into ${where} from this thread less than a day ago (blocker #${latest?.id}) and it was posted. Do not post again. ${leave}`;
      // Asks from this thread into this place that waited past the point their Approve could post are closed (the DM loses its
      // buttons): only the new one stays open to the owner.
      const stale: CoordinatorBlocker[] = [];
      for (let p = deps.repo.lastWriteTargetAsk(...cols, "pending"); p && !extraAskLive(p.createdAt, now) && deps.repo.close(p.id, now); p = deps.repo.lastWriteTargetAsk(...cols, "pending")) {
        stale.push(p);
      }
      const closing = Promise.all(stale.map((p) => settleClosed(p, staleAskClosed)));
      // Read after the awaits and marked in the same synchronous run below: one approval per watch ever, and per watch thread a day.
      const threadRef = `${input.channelId}:${input.threadTs}`;
      const threadAt = deps.repo.lastMark(WRITE_TARGET_THREAD_MARK, threadRef);
      const watchUsed = deps.repo.lastMark(WRITE_TARGET_MARK, String(grant.watchId)) !== undefined || (threadAt !== undefined && deps.clock() - threadAt < DAY_MS);
      const route = grants
        ? routeExtraTarget({
            purpose,
            text,
            target,
            source,
            targetInfo,
            linked: linked.length > MAX_TEXT_LINKS ? [...linkedInfo, ...linked.slice(MAX_TEXT_LINKS).map((channel) => ({ channel, info: undefined }))] : linkedInfo,
            watchUsed,
          })
        : ({ route: "owner", why: "I cannot hold an approval for this turn" } as const);
      const what = purpose === "review" ? "a review request" : "a progress update";
      if (route.route === "approve" && grants) {
        deps.repo.mark(WRITE_TARGET_MARK, String(grant.watchId), deps.clock());
        deps.repo.mark(WRITE_TARGET_THREAD_MARK, threadRef, deps.clock());
        grants.grant(turnKey, { watchId: grant.watchId, target, text });
        settled = true;
        await closing;
        await act(`watch #${grant.watchId}'s turn may post once into ${where}: ${what}, approved by me (public channel, not prod, ordinary post)`);
        return `approved by me: post EXACTLY the text you gave, once, with \`chat.postMessage\` into ${where} (${target.threadTs ? `\`thread_ts\` ${target.threadTs}` : "top level, no \`thread_ts\`"}; \`channel\`, \`text\`${target.threadTs ? " and \`thread_ts\`" : ""} only, no blocks), within ${Math.round(EXTRA_GRANT_TTL_MS / 60_000)} minutes. Any other text, place, method or a second post is refused. The owner sees it in the digest.`;
      }
      const why = route.route === "owner" ? route.why : "";
      settled = true;
      // One row per watch thread and place: an older row under the key (a stale Reject, an Approve, a closed ask) is moved aside
      // so this ask is a new row with a new id, since the owner's old DM buttons carry the old id and must never post this text.
      const key = cleanKey(extraBlockerKey({ channelId: input.channelId, threadTs: input.threadTs }, target));
      const holder = deps.repo.blockerByKey(key);
      if (holder) deps.repo.retireBlockerKey(holder.id, key);
      const asked = blocker({
        key,
        kind: "write-target",
        text: `watch #${grant.watchId}'s turn asks to post ${what} once into ${where}. Not approved by me: ${why}.`,
        // Never prod (that would re-ask forever) and never low-risk: the owner decides, once, and quiet hours hold it.
        facts: { prod: false, incident: false, customerImpact: false, reversible: false, dataWrite: false, schemaChange: false, secretOrIam: false, beyondRole: false, ownerDecision: true },
        writeTarget: { watchId: grant.watchId, targetChannel: target.channel, targetThread: target.threadTs ?? "", postText: text, channelId: input.channelId, threadTs: input.threadTs },
      });
      await closing;
      return await asked;
    } finally {
      // Refused before anything was granted or asked: the turn may ask again (a typo in the place, say).
      if (!settled) grants?.cancel(turnKey);
    }
  };

  /**
   * One `blocker` at a time per key: the row read, the route and the DM post are separated by awaits, so concurrent calls
   * with the same key (two turns, or one turn run twice) would each see "never raised" and each post the owner a DM.
   * A call waits for the earlier one with its key, and then reads the row it left (already raised).
   */
  const blockerChains = new Map<string, Promise<unknown>>();
  const blocker = (input: BlockerInput): Promise<string> => {
    const key = cleanKey(input.key);
    const prev = blockerChains.get(key) ?? Promise.resolve();
    const run = prev.then(() => blockerOnce(input));
    const tail = run.catch(() => undefined);
    blockerChains.set(key, tail);
    void tail.then(() => {
      if (blockerChains.get(key) === tail) blockerChains.delete(key);
    });
    return run;
  };

  const fixed = async (key: string, line: string): Promise<boolean> => {
    const k = cleanKey(key);
    // Only a self-fix `blocker` granted (in the last hours) can be reported: this line is not a way to post as the coordinator about anything.
    const granted = deps.repo.lastMark("selffix", k);
    if (granted === undefined || deps.clock() - granted > SELF_FIX_GRANT_MS) return false;
    const stored = deps.repo.blockerByKey(k);
    if (stored?.state === "pending") await closeAsked(stored, words.fixedByMe);
    await act(words.prodFix(line));
    // A direct line, quiet hours or not: a prod item was touched and the owner hears it.
    const sent = await deps.slack
      .postDm(deps.ownerSlackId, selfFixDmText(deps.name, k, line, deps.lang), deps.name)
      .catch(logAndIgnore("coordinator self-fix DM"));
    if (sent) deps.repo.addPost(sent.channel, sent.ts, "fixed", deps.clock());
    return true;
  };

  // ------------------------------------------------------------ the tick

  /** Items handed to the turn this tick; marked only once a turn really starts, so a held tick loses nothing. */
  let toMark: { kind: string; id: string }[] = [];

  /** True when `id` was not fed to a turn within `repeatMs`; queues the mark that records it. */
  const fresh = (kind: string, id: string, now: number, repeatMs: number): boolean => {
    const last = deps.repo.lastMark(kind, id);
    if (last !== undefined && now - last < repeatMs) return false;
    toMark.push({ kind, id });
    return true;
  };

  /** An action code took itself: marked at once so it is not taken twice. */
  const doneOnce = (kind: string, id: string, now: number, repeatMs: number): boolean => {
    const last = deps.repo.lastMark(kind, id);
    if (last !== undefined && now - last < repeatMs) return false;
    deps.repo.mark(kind, id, now);
    return true;
  };

  const journeysStep = async (now: number, picture: { staleJourneys: PictureItem[] }): Promise<void> => {
    for (const j of deps.journeys.list({ statuses: ["planned", "doing", "blocked"], limit: 100 })) {
      const action = journeyAction(j, now, staleMs);
      if (!action) continue;
      if (action.kind === "close") {
        deps.journeys.update(j.id, { status: "done", note: `closed by ${deps.name}: it sat at 100% and was never closed` }, now, COORDINATOR_ACTOR);
        await act(words.closedJourney(j.id, j.title));
      } else if (picture.staleJourneys.length < PICTURE_CAP && fresh("nudge", ref("journey", j.id), now, NUDGE_REPEAT_MS)) {
        const other = journeySubject(j, deps.ownerSlackId);
        picture.staleJourneys.push({
          ref: `journey #${j.id}`,
          line: `${j.status} ${j.progress}%, quiet for ${ageLine(action.idleMs)} - "${j.title}"${j.now ? ` (now: ${j.now})` : ""}${j.prs.length > 0 ? ` ${j.prs.join(" ")}` : ""}${other ? otherJourneyNote(other, deps.prefix) : ""}`,
        });
      }
    }
  };

  const ticketsStep = async (now: number, picture: { replaceTickets: PictureItem[] }): Promise<void> => {
    const waiting = deps.watches.waiting();
    for (const t of deps.tickets.bound()) {
      const live = waiting.some((w) => watchesWorker(w.check, t.dispatchId));
      const action = ticketAction(t, now, live);
      if (!action) continue;
      if (action.kind === "renew") {
        const r = deps.tickets.renew(t.id, WORKER_TTL_DEFAULT_MS);
        if (r.ok) await act(words.renewedTicket(t.id, t.dispatchId, action.lapsed, ageLine(r.expiresAt - now)));
        else if (picture.replaceTickets.length < PICTURE_CAP && fresh("nudge", ref("ticket", t.id), now, NUDGE_REPEAT_MS)) {
          picture.replaceTickets.push({ ref: `ticket ${t.id}`, line: `${t.dispatchId}: renewal refused (${r.error})` });
        }
      } else if (picture.replaceTickets.length < PICTURE_CAP && fresh("nudge", ref("ticket", t.id), now, NUDGE_REPEAT_MS)) {
        picture.replaceTickets.push({ ref: `ticket ${t.id}`, line: `${t.dispatchId}: at the end of its 24h life, the worker needs a new ticket` });
      }
    }
  };

  /**
   * A `watch worker` that ran out is closed for good, never armed again: its hand-back already told the thread once, and a new
   * watch would hand the same lapse back every 12 hours (bug #72). All that is done here is the idle worker of a finished job
   * (PR merged or closed, journey done or dropped, claim released): it never reports again, so it is stopped, or nothing will settle its dispatch.
   */
  const watchesStep = async (now: number, deadDispatches: ReadonlySet<string>): Promise<void> => {
    if (!deps.stopWorker) return;
    for (const w of deps.watches.lapsedSince(now - DAY_MS)) {
      const d = lapsedWorkerDispatch(w, dispatchIdsOf(w.check));
      if (!d || deadDispatches.has(d) || deps.watches.waiting().some((x) => watchesWorker(x.check, d))) continue;
      if (!doneOnce("rewatch", d, now, DAY_MS)) continue;
      // The owner said `coordinator stop-rearm`: this worker is left alone, whatever its job looks like.
      if (deps.repo.lastMark(STOP_REARM_MARK, d) !== undefined) continue;
      const job = await deps.jobFacts?.(d).catch(() => undefined);
      const done = jobDone(job);
      if (!done) continue;
      // The facts took an await: a turn may have set a new watch on this worker meanwhile (the live one), or the owner may have said `stop-rearm`.
      if (deps.watches.waiting().some((x) => watchesWorker(x.check, d))) continue;
      if (deps.repo.lastMark(STOP_REARM_MARK, d) !== undefined) continue;
      const stopped = await deps.stopWorker(d).catch(() => false);
      await act(words.finishedWorker(d, w.id, done, stopped));
    }
  };

  /**
   * The writer claims (returns the dispatches found gone): a claim whose worker is gone or finished, or that never got one, is released here (the `watch worker`
   * hook normally does it at the worker's end, but a watch that fired early on an idle worker is swapped for another and
   * nothing then ends the claim), and two writers on one job are reported. The scan only sees dispatches still marked
   * `dispatched`, so the bound dispatch of each live claim is asked of Orca once per tick; Orca unreachable changes nothing.
   * Each finding is a digest line, once a day per key and kind; nothing else is said, no turn is needed.
   */
  const claimsStep = async (now: number, dead: ReadonlySet<string>): Promise<ReadonlySet<string>> => {
    if (!deps.claims) return dead;
    const live = deps.claims.live();
    if (live.length > 0) log(`live claims: ${live.map((c) => `${c.key} (${holderLine(c, now)})`).join("; ")}`);
    const ids = [...new Set(live.map((c) => c.dispatchId).filter((d) => d !== "" && !dead.has(d)))];
    const ended = ids.length > 0 && deps.claims.ended ? await deps.claims.ended(ids).catch(() => undefined) : undefined;
    const gone = ended && ended.size > 0 ? new Set([...dead, ...ended]) : dead;
    for (const f of claimFindings(live, gone, now)) {
      const key = f.kind === "duplicate" ? f.key : f.claim.key;
      if (!doneOnce(`claim-${f.kind}`, key, now, f.kind === "duplicate" ? NUDGE_REPEAT_MS : 0)) continue;
      if (f.kind !== "duplicate") {
        // `dead` also covers a claim past its 24h bound whose worker is alive: that one is not a finished job.
        const why = f.kind === "dead" ? (gone.has(f.claim.dispatchId) ? RELEASE_WHY.workerGone : RELEASE_WHY.boundRanOut) : f.kind === "pr-expired" ? RELEASE_WHY.prGuardRanOut : RELEASE_WHY.neverBound;
        deps.claims.release(f.claim.id, why);
      }
      await act(findingLine(f, now));
    }
    return gone;
  };

  const picturePrs = async (now: number, picture: { redPrs: PictureItem[]; chasePrs: PictureItem[] }): Promise<string | undefined> => {
    const { prs, problem } = await deps.ownPrs();
    const { red, chase } = prFindings(prs, now);
    for (const p of red) {
      if (picture.redPrs.length < PICTURE_CAP && fresh("nudge", ref("pr-red", p.number), now, NUDGE_REPEAT_MS)) picture.redPrs.push({ ref: `PR #${p.number}`, line: `${p.title} ${p.url}` });
    }
    for (const p of chase) {
      if (picture.chasePrs.length < PICTURE_CAP && fresh("nudge", ref("pr-chase", p.number), now, NUDGE_REPEAT_MS)) {
        picture.chasePrs.push({ ref: `PR #${p.number}`, line: `${p.title} ${p.url} - waiting on ${p.waitingOn.join(", ")} for ${ageLine(now - p.updatedAt)}` });
      }
    }
    return problem;
  };

  const raiseDue = async (now: number): Promise<void> => {
    const quiet = quietNow();
    for (const b of deps.repo.pending()) {
      if (blockerDue(b, now, quiet, repingMs)) await raise(b);
    }
  };

  const once = async (): Promise<void> => {
    if (deps.enabled && !deps.enabled()) return;
    const now = deps.clock();
    toMark = [];
    const picture = {
      staleJourneys: [] as PictureItem[],
      deadWorkers: [] as PictureItem[],
      replaceTickets: [] as PictureItem[],
      redPrs: [] as PictureItem[],
      chasePrs: [] as PictureItem[],
      unansweredThreads: [] as PictureItem[],
      untrackedThreads: [] as PictureItem[],
      approvedBlockers: [] as PictureItem[],
    };

    const scan = await deps.scan().catch((e: unknown) => {
      log(`scan failed: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    const dead = new Set<string>();
    for (const t of scan?.tasks ?? []) {
      if (t.dispatchId) dead.add(t.dispatchId);
      if (picture.deadWorkers.length < PICTURE_CAP && fresh("nudge", ref("task", t.taskId), now, WORKER_REPEAT_MS)) {
        picture.deadWorkers.push({ ref: `task ${t.taskId}${t.dispatchId ? ` (${t.dispatchId})` : ""}`, line: `${t.title}: ${t.why}` });
      }
    }

    await journeysStep(now, picture);
    await ticketsStep(now, picture);
    // Claims first: a worker Orca says has exited loses its claims (and its lapsed watch is left to the other steps) in this same tick.
    const gone = await claimsStep(now, dead);
    await watchesStep(now, gone);
    const prProblem = await picturePrs(now, picture).catch((e: unknown) => `open PRs not read: ${e instanceof Error ? e.message : String(e)}`);
    if (prProblem) log(prProblem);

    const unansweredAll = deps.unanswered(deps.ownerSlackId, now - UNANSWERED_WINDOW_MS, now - UNANSWERED_AFTER_MS);
    for (const t of unansweredAll.slice(0, PICTURE_CAP)) {
      if (fresh("nudge", ref("thread", `${t.channelId}/${t.threadTs}`), now, NUDGE_REPEAT_MS)) {
        picture.unansweredThreads.push({ ref: `thread ${t.channelId} ${t.threadTs}`, line: `the owner's last message there is ${ageLine(now - t.lastAt)} old, nothing answered it` });
      }
    }

    if (deps.activeThreads) {
      const open = deps.journeys.list({ statuses: ["planned", "doing", "blocked"], limit: 200 });
      const ownPosts = (t: ActiveThread): boolean => isDayThread(t.threadTs) || deps.repo.postKind(t.channelId, t.threadTs) !== undefined;
      const untracked = untrackedThreads(
        deps.activeThreads(deps.ownerSlackId, now - UNTRACKED_WINDOW_MS, UNTRACKED_MIN_TURNS).filter((t) => !ownPosts(t)),
        [...open, ...deps.watches.waiting()],
        unansweredAll,
      );
      for (const t of untracked) {
        if (picture.untrackedThreads.length >= PICTURE_CAP) break;
        if (fresh("nudge", ref("thread-untracked", `${t.channelId}/${t.threadTs}`), now, NUDGE_REPEAT_MS)) {
          picture.untrackedThreads.push({ ref: `thread ${t.channelId} ${t.threadTs}`, line: `${t.turns} turns, the last ${ageLine(now - t.lastAt)} ago, no open journey and no watch on it` });
        }
      }
    }

    await raiseDue(now);
    const approved = deps.repo.approvedUnhandled();
    for (const b of approved) {
      // An approved unblock was acted on at the press, in the stuck person's thread (and marked handled): never go ahead "as the owner" on it here.
      // Nor a watch's extra post: the press posts exactly the stored text; a turn told to "go ahead as them" would post it again, with the owner's reach.
      if (hasSubject(b) || b.kind === "write-target") continue;
      picture.approvedBlockers.push({ ref: `blocker #${b.id} (${b.kind})`, line: `${b.text} - the owner approved: go ahead as them` });
    }

    const handed: Picture = {
      ...emptyPicture,
      staleJourneys: picture.staleJourneys.slice(0, PICTURE_CAP),
      deadWorkers: picture.deadWorkers.slice(0, PICTURE_CAP),
      replaceTickets: picture.replaceTickets.slice(0, PICTURE_CAP),
      redPrs: picture.redPrs.slice(0, PICTURE_CAP),
      chasePrs: picture.chasePrs.slice(0, PICTURE_CAP),
      unansweredThreads: picture.unansweredThreads,
      untrackedThreads: picture.untrackedThreads,
      approvedBlockers: picture.approvedBlockers,
    };
    // Judgment waits for morning when it may message people. Nothing is marked while it waits, so the same items are in the next tick's picture.
    if (pictureSize(handed) > 0 && !quietNow() && !turnRunning) startTurn(now, handed, approved, toMark);
    await refreshDigest().catch(logAndIgnore("coordinator digest"));
  };

  /** Not awaited: a turn can run half an hour and the tick must not hold the next one. */
  const startTurn = (now: number, picture: Picture, approved: readonly CoordinatorBlocker[], marks: readonly { kind: string; id: string }[]): void => {
    turnRunning = true;
    void (async () => {
      try {
        const channel = await deps.slack.openDm?.(deps.ownerSlackId);
        if (!channel) {
          log("no DM with the owner; the turn is not started");
          return;
        }
        const day = today();
        const reply = await deps.runTurn({
          channelId: channel,
          // One made-up thread per local day: a fresh session each morning that reads its state back, the same one through the day.
          threadTs: dayThreadTs(day),
          slackUserId: deps.ownerSlackId,
          text: coordinatorTurnText(deps.name, day, quietNow(), picture, deps.prefix, deps.lang),
          unprompted: true,
          loop: true,
          hold: true,
          reportRan: true,
          trigger: "loop",
        });
        // Marks and approvals are written only once the turn REALLY ran (a reply or NO_REPLY): one that threw, was
        // ignored, was busy or was cut for a restart (all of which resolve as nothing) leaves its picture to the next tick.
        if (reply?.ran) {
          for (const m of marks) deps.repo.mark(m.kind, m.id, now);
          for (const b of approved) deps.repo.markHandled(b.id, deps.clock());
          // What the tick cost, for the digest's footer: only a turn that really ran adds anything.
          if (reply.usage) {
            deps.repo.addUsage(day, reply.usage);
            await refreshDigest().catch(logAndIgnore("coordinator digest"));
          }
        }
        const note = reply?.text.trim();
        if (note && !/no[_ ]reply/i.test(note)) await act(words.note(note));
      } catch (e) {
        log(`turn failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        turnRunning = false;
      }
    })();
  };

  // ------------------------------------------------------------ the owner talks to it

  let dmChannel: string | undefined;
  const ownerDm = async (): Promise<string | undefined> => (dmChannel ??= await deps.slack.openDm?.(deps.ownerSlackId).catch(logAndIgnore("coordinator DM lookup")));

  /**
   * A message the owner typed in their DM. It is for the coordinator when it sits in the thread of a message the coordinator
   * posted (a lookup in `coordinator_posts`, never the text), or when it is top-level and opens with the coordinator's name.
   * Anyone else, any other thread and any other channel is the normal bot's. The turn is the tick's own session (`dayThreadTs`,
   * queued behind a running tick turn like any held turn), as the owner's role with no owner bit (`unprompted`), and quiet hours
   * do not hold it: the owner is awake if they are writing. Its closing reply is posted here, in the thread the owner wrote in,
   * signed with the name; the turn itself posts nothing.
   */
  const dayHome = async (channelId: string, threadTs: string): Promise<string | undefined> => {
    if (!isDayThread(threadTs) || channelId !== (await ownerDm())) return undefined;
    const day = today();
    const where = deps.repo.digest(day);
    if (where?.channel === channelId) return where.ts;
    // One post however many watches ask at once: they all wait on the same one. Cleared once settled, and only if it is still
    // this one, so a throw before its first await cannot leave a rejected promise behind for every later ask.
    if (!anchoring) {
      const run = (async () => {
        const text = renderDigest(deps.name, day, [], deps.offsetMinutes(), deps.repo.pending().length, deps.lang);
        const posted = await deps.slack.postDm(deps.ownerSlackId, text, deps.name);
        if (!posted) return undefined;
        deps.repo.setDigest(day, posted.channel, posted.ts);
        deps.repo.addPost(posted.channel, posted.ts, "digest", deps.clock());
        return posted.ts;
      })();
      anchoring = run;
      void run.catch(() => undefined).finally(() => {
        if (anchoring === run) anchoring = undefined;
      });
    }
    return anchoring.catch((e: unknown) => {
      log(`no home for a day-thread watch: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
  };

  const chat = async (m: OwnerMessage): Promise<boolean> => {
    if (m.userId !== deps.ownerSlackId || !m.text.trim()) return false;
    let under: CoordinatorPostKind | "name" | "called" | undefined = deps.repo.postKind(m.channelId, m.threadTs);
    let opened = false;
    if (!under && m.threadTs === m.messageTs) {
      const me = await deps.botUserId?.().catch(logAndIgnore("coordinator bot user id lookup"));
      if (opensWithName(deps.name, m.text, me) && m.channelId === (await ownerDm())) {
        // The bare name has nothing after it to answer: the turn is told the owner called it.
        under = addressedTo(deps.name, m.text, me) === undefined ? "called" : "name";
        opened = true;
      }
    }
    if (!under) return false;
    // The thread the owner opened is the coordinator's from now on: replies in it route here too.
    if (opened) deps.repo.addPost(m.channelId, m.threadTs, "chat", deps.clock());
    const day = today();
    const answerIn = (text: string, usage?: FooterUsage): Promise<unknown> =>
      deps.slack.post(m.channelId, text, m.threadTs, deps.name, usage).catch(logAndIgnore("coordinator chat reply"));
    try {
      const reply = await deps.runTurn({
        channelId: m.channelId,
        // The tick's own session: the coordinator's day, its state read back, whoever starts the turn.
        threadTs: dayThreadTs(day),
        slackUserId: deps.ownerSlackId,
        text: coordinatorChatText(deps.name, day, under, m.text, deps.prefix, deps.lang),
        unprompted: true,
        loop: false,
        hold: true,
        reportRan: true,
        ...(m.inboxRowId !== undefined ? { inboxRowId: m.inboxRowId } : {}),
      });
      const text = reply?.text.trim();
      if (reply?.cut) {
        // Cut at a restart's budget: the inbox row stays open and the next process runs this message again from the top.
        log("a message to me was cut for a restart, it is answered again after it");
      } else if (!reply?.ran) {
        // Ignored (not a restart cut, which is answered again): say so rather than drop it silently.
        log("a message to me was not answered (the turn was ignored or cut for a restart)");
        await answerIn(words.chatFailed);
      } else if (text) await answerIn(text, reply.usage);
    } catch (e) {
      log(`chat turn failed: ${e instanceof Error ? e.message : String(e)}`);
      await answerIn(words.chatFailed);
    }
    return true;
  };

  const claimLines = (): string => {
    const live = deps.claims?.live() ?? [];
    const now = deps.clock();
    return live.length === 0 ? "none" : live.map((c) => `${c.key} (${holderLine(c, now)})`).join("; ");
  };

  const status = (): string => {
    const day = today();
    const pending = deps.repo.pending();
    return [
      `*${deps.name}* - ${day}${quietNow() ? ", quiet hours" : ""}`,
      `- digest lines today: ${deps.repo.lines(day).length}`,
      `- blockers waiting on the owner: ${pending.length}${pending.length > 0 ? ` (${pending.map((b) => `#${b.id}${b.prod ? " prod" : ""}`).join(", ")})` : ""}`,
      ...(deps.claims ? [`- writer claims held: ${claimLines()}`] : []),
      `- a turn is ${turnRunning ? "running" : "not running"}`,
    ].join("\n");
  };

  return {
    tick: async () => {
      if (running) return;
      running = true;
      try {
        await once();
      } catch (e) {
        log(`tick failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        running = false;
      }
    },
    blocker,
    writeTarget,
    act,
    fixed,
    stopRearm: (dispatchId) => deps.repo.mark(STOP_REARM_MARK, dispatchId, deps.clock()),
    status,
    chat,
    dayHome,
  };
};

/** `1795000000.000042`: Slack-shaped, unique per local day, never shown (the made-up thread of the daily session; the suffix changed when the feature was renamed, so the first day after the upgrade starts a session that knows the new command). */
export const dayThreadTs = (day: string): string => {
  const [y, m, d] = day.split("-").map(Number);
  const secs = Math.floor(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 1000);
  return `${secs}${DAY_THREAD_SUFFIX}`;
};
