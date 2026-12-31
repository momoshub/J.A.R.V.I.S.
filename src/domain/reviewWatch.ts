/**
 * `watch review <pr-url>`: wait on a PR's review, not on a Slack reply.
 *
 * Waiting for an approval used to be a `watch reply` on the Slack thread where the reviewer was pinged. A review that GitHub
 * dismissed (a push onto an approved PR), a decision given on GitHub only, or a comment-only review makes no Slack reply, so
 * that watch waited until its deadline and the owner had to nudge (bug #103). This reads the PR itself.
 *
 * It fires when, after `since`, the PR got a review (a decision or comments), a comment, a dismissed review or a new head;
 * or when the PR is merged or closed; or when a reviewer's decision sits on an older commit than the head and they have not
 * been asked again since (a stale approval needs a re-review whatever the timing). Stateless: `since` is the arm time, or the
 * newest event the last fire acted on (`--since`, carried forward like a reply watch's `--after`), so nothing that landed
 * between a fire and the re-arm is lost. GitHub's own timeline is the record of who was re-requested, so "at most once per
 * head" survives a restart and counts a person's re-request too.
 *
 * Known gap: a commit made locally BEFORE the watch was armed and pushed after it keeps its older committedDate, so it is
 * seen as a new head only through a force-push event or the stale-decision rule.
 *
 * Pure: the snapshot is read by `bin/pr-review-wait.ts` (`gh pr view` + the paginated timeline) and handed in.
 */

/** `app/x` (how `gh pr view` names an App) and `x[bot]` (how the API does) are one login; same rule as `loginKey` in coordinator.ts, kept here so watch.ts does not import the coordinator. */
export const loginKey = (login: string): string => login.trim().toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");

export type ReviewRecord = { readonly login: string; readonly state: string; readonly submittedAt: number; readonly commit: string };

/** One timeline event, reduced to what is read here (the jq filter `bin/pr-review-wait.ts` applies). */
export type TimelineEvent = {
  readonly event: string;
  /** created_at, or submitted_at for a `reviewed` event, or the committer date for `committed`; 0 when absent. */
  readonly at: number;
  /** Who did it: the actor, or the user of a review or comment. */
  readonly who: string;
  /** `reviewed` only: approved, changes_requested, commented, dismissed. */
  readonly state?: string;
  /** `review_requested` only: who was asked. */
  readonly requested?: string;
};

export type ReviewSnapshot = {
  /** OPEN, MERGED or CLOSED. */
  readonly state: string;
  readonly author: string;
  readonly head: string;
  /** When the head commit was committed (0: unknown). */
  readonly headAt: number;
  readonly reviews: readonly ReviewRecord[];
  /** Logins asked for a review and not yet answered. */
  readonly requested: readonly string[];
  readonly timeline: readonly TimelineEvent[];
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const time = (v: unknown): number => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : 0;
};
const loginOf = (v: unknown): string => (isObj(v) ? str(v.login) : "");

/** A bot or an App never counts as a reviewer: it is not who the PR waits on, and the author's own App posts as one. */
export const isBotLogin = (login: string): boolean => /\[bot\]$/i.test(login) || /^app\//i.test(login);

/** The jq filter `bin/pr-review-wait.ts` runs on each timeline page, so one compact line per event comes back. */
export const TIMELINE_JQ =
  ".[] | {event, created_at, submitted_at, state, actor: .actor.login, user: .user.login, requested_reviewer: .requested_reviewer.login, committed_at: .committer.date}";

/**
 * Reads `gh pr view --json state,author,headRefOid,reviewRequests,reviews,commits` and the timeline lines (every page, one
 * JSON object per line, as {@link TIMELINE_JQ} prints them). Undefined when the PR answer is not one.
 */
export const parseReviewSnapshot = (prJson: string, timelineLines: string): ReviewSnapshot | undefined => {
  let pr: unknown;
  try {
    pr = JSON.parse(prJson);
  } catch {
    return undefined;
  }
  if (!isObj(pr) || !str(pr.state)) return undefined;
  const commits = Array.isArray(pr.commits) ? pr.commits.filter(isObj) : [];
  const head = str(pr.headRefOid);
  const headCommit = commits.find((c) => str(c.oid) === head) ?? commits.at(-1);
  const reviews = (Array.isArray(pr.reviews) ? pr.reviews.filter(isObj) : []).map((r) => ({
    login: loginOf(r.author),
    state: str(r.state).toUpperCase(),
    submittedAt: time(r.submittedAt),
    commit: isObj(r.commit) ? str(r.commit.oid) : "",
  }));
  const requested = (Array.isArray(pr.reviewRequests) ? pr.reviewRequests.filter(isObj) : []).map((r) => str(r.login)).filter(Boolean);
  const timeline: TimelineEvent[] = [];
  for (const line of timelineLines.split("\n")) {
    if (!line.trim()) continue;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(e) || !str(e.event)) continue;
    const event = str(e.event);
    timeline.push({
      event,
      at: event === "reviewed" ? time(e.submitted_at) : event === "committed" ? time(e.committed_at) : time(e.created_at),
      who: str(e.user) || str(e.actor),
      ...(str(e.state) ? { state: str(e.state).toLowerCase() } : {}),
      ...(str(e.requested_reviewer) ? { requested: str(e.requested_reviewer) } : {}),
    });
  }
  return {
    state: str(pr.state).toUpperCase(),
    author: loginOf(pr.author),
    head,
    headAt: headCommit ? time(headCommit.committedDate) : 0,
    reviews,
    requested,
    timeline,
  };
};

const DECISIONS = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

/**
 * Reviewers to ask again: their latest decision (approved, changes requested, or one GitHub dismissed) is on an older commit
 * than the head; they are not the author or a bot; they are not already asked; and nobody asked them again after that
 * review (a `review_requested` event for them later than it). That last test is the once-per-head guard, read from GitHub.
 */
export const reRequestTargets = (snap: ReviewSnapshot): string[] => {
  const author = loginKey(snap.author);
  const latest = new Map<string, ReviewRecord>();
  for (const r of snap.reviews) {
    if (!r.login || !DECISIONS.has(r.state)) continue;
    const prev = latest.get(r.login);
    if (!prev || r.submittedAt >= prev.submittedAt) latest.set(r.login, r);
  }
  const asked = new Set(snap.requested.map(loginKey));
  return [...latest.values()]
    .filter((r) => r.commit !== "" && snap.head !== "" && r.commit !== snap.head)
    .filter((r) => !isBotLogin(r.login) && loginKey(r.login) !== author && !asked.has(loginKey(r.login)))
    .filter((r) => !snap.timeline.some((e) => e.event === "review_requested" && e.requested && loginKey(e.requested) === loginKey(r.login) && e.at > r.submittedAt))
    .map((r) => r.login);
};

export type ReviewChange = {
  /** What happened, one short phrase each, oldest first; empty means nothing to fire on. */
  readonly changes: readonly string[];
  /** Reviewers to ask again (see {@link reRequestTargets}); only when the PR is still open. */
  readonly reRequest: readonly string[];
  /** The newest event time the changes were read up to: the next watch's `--since`. */
  readonly newest: number;
  /** The head this fire handled: the next watch's `--seen`. */
  readonly head: string;
};

/**
 * What changed on the PR after `since` (epoch ms), as a fired `watch review` reports it. `seenHead` is the head the last
 * fire already handled (`--seen`): a stale decision on that same head neither fires again nor is re-requested again, so a
 * re-request GitHub refused cannot turn into a fire on every re-arm.
 */
export const reviewChange = (snap: ReviewSnapshot, since: number, seenHead = ""): ReviewChange => {
  const author = loginKey(snap.author);
  const counts = (who: string): boolean => !!who && !isBotLogin(who) && loginKey(who) !== author;
  const found: { at: number; what: string }[] = [];
  for (const e of snap.timeline) {
    if (e.at <= since) continue;
    if (e.event === "reviewed" && counts(e.who)) {
      const what =
        e.state === "approved"
          ? `approved by @${e.who}`
          : e.state === "changes_requested"
            ? `changes requested by @${e.who}`
            : e.state === "dismissed"
              ? `a review by @${e.who} was dismissed`
              : `review comments by @${e.who}`;
      found.push({ at: e.at, what });
    } else if (e.event === "commented" && counts(e.who)) found.push({ at: e.at, what: `a comment by @${e.who}` });
    else if (e.event === "review_dismissed") found.push({ at: e.at, what: `a review was dismissed${e.who ? ` by @${e.who}` : ""}` });
    else if (e.event === "head_ref_force_pushed") found.push({ at: e.at, what: "the head was force-pushed" });
  }
  if (snap.headAt > since && !found.some((f) => f.what === "the head was force-pushed")) found.push({ at: snap.headAt, what: `a new head ${snap.head.slice(0, 9)}` });
  const open = snap.state === "OPEN";
  if (!open) found.push({ at: Math.max(since, ...snap.timeline.filter((e) => e.event === "merged" || e.event === "closed").map((e) => e.at)), what: snap.state === "MERGED" ? "the PR was merged" : "the PR was closed" });
  const reRequest = open && (seenHead === "" || seenHead !== snap.head) ? reRequestTargets(snap) : [];
  // A decision on an older commit, with nobody asked again, needs a re-review whenever it happened: it fires on its own.
  if (open && reRequest.length > 0 && found.length === 0) found.push({ at: since, what: `a decision by ${reRequest.map((l) => `@${l}`).join(", ")} is on an older commit than the head` });
  found.sort((a, b) => a.at - b.at);
  return { changes: found.map((f) => f.what), reRequest, newest: Math.max(since, ...found.map((f) => f.at)), head: snap.head };
};

/** The lines a fired `watch review` prints: what changed, the re-requests and how they went, and the next `--since`. */
export const reviewFiredOutput = (url: string, change: ReviewChange, asked: readonly { readonly login: string; readonly error?: string }[]): string =>
  [
    `pr review ${url} changed: ${change.changes.join("; ")}`,
    ...asked.map((a) => (a.error ? `re-request @${a.login} failed: ${a.error.slice(0, 160)}` : `re-requested a review from @${a.login}`)),
    `${REVIEW_SINCE_PREFIX}${change.newest}${change.head ? ` seen=${change.head}` : ""}`,
  ].join("\n");

export const REVIEW_SINCE_PREFIX = "pr review since=";

/** The `--since` (and `--seen` head) a fired review watch printed, or undefined for any other output. */
export const firedReviewSince = (output: string): { readonly since: number; readonly seen?: string } | undefined => {
  const m = /^pr review since=(\d{10,16})(?: seen=([0-9a-f]{7,40}))?$/m.exec(output);
  return m?.[1] ? { since: Number(m[1]), ...(m[2] ? { seen: m[2] } : {}) } : undefined;
};

/** `https://github.com/<owner>/<repo>/pull/<n>` read apart, or undefined. */
export const parsePrUrl = (url: string): { readonly repo: string; readonly number: number } | undefined => {
  const m = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(url.trim());
  return m?.[1] && m[2] ? { repo: m[1], number: Number(m[2]) } : undefined;
};
