// @feature review requests from GitHub | a review asked of the bot's GitHub account is posted in a channel and starts by itself | more: docs/agents/reviews.md | off: off until a channel is set (`review-inbox`); review_auto=off only announces | find: pr, pull request, code review, requested, auto review
/**
 * Review inbox - the pure half of "somebody asked the bot's GitHub account for
 * a review, so post it and review it" (the review itself is
 * application/autoReview.ts; this is what is left of the announcement when it
 * is switched off).
 *
 * Nothing here talks to GitHub or Slack. It decides which requests are new,
 * who on Slack asked, and what each line says. A review runs as the
 * requester, so the matching is deliberately strict: an
 * explicit link, or exactly one person whose name matches - never a guess
 * between two.
 */

/** One review request of the bot's account on an open PR. */
export type ReviewRequest = {
  readonly prUrl: string;
  /** `owner/repo`. */
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  /** GitHub login of whoever requested the review. */
  readonly requester: string;
  /** ISO time of the request event - the cursor moves on this. */
  readonly requestedAt: string;
};

/** Setting key prefix linking a GitHub login to a Slack id. */
export const GITHUB_LINK_PREFIX = "github_login:";
export const githubLinkKey = (login: string): string => `${GITHUB_LINK_PREFIX}${login.toLowerCase()}`;

/**
 * Requests made after the cursor, oldest first, one per PR + time. An
 * unparseable cursor counts as "nothing seen", which only happens if someone
 * hand-edits the setting.
 */
export const newRequests = (requests: readonly ReviewRequest[], cursor: string): ReviewRequest[] => {
  const after = Date.parse(cursor);
  const seen = new Set<string>();
  return requests
    .filter((r) => !Number.isFinite(after) || Date.parse(r.requestedAt) > after)
    .filter((r) => {
      const key = `${r.prUrl}@${r.requestedAt}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt));
};

/** The latest request time in a batch, or the cursor if none is later. */
export const advanceCursor = (cursor: string, handled: readonly ReviewRequest[]): string =>
  handled.reduce((at, r) => (Date.parse(r.requestedAt) > Date.parse(at) ? r.requestedAt : at), cursor);

/** Lowercase, no diacritics (Vietnamese đ included), single spaces. */
export const normaliseName = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

export type SlackCandidate = { readonly slackId: string; readonly displayName: string };

/**
 * The one Slack user a GitHub account belongs to, by name. Matches the GitHub
 * display name or the login against the Slack display name, normalised. Two
 * candidates is no answer: picking one would spend somebody's token on a guess.
 */
export const matchByName = (
  login: string,
  githubName: string | undefined,
  candidates: readonly SlackCandidate[],
): string | undefined => {
  const wanted = new Set([normaliseName(login), ...(githubName ? [normaliseName(githubName)] : [])].filter(Boolean));
  const hits = candidates.filter((c) => wanted.has(normaliseName(c.displayName)));
  return hits.length === 1 ? hits[0]?.slackId : undefined;
};

/**
 * The channel post for a review request when the auto review is off. It says
 * how to have it reviewed instead of doing it.
 */
export const announceRequest = (
  r: ReviewRequest,
  requesterSlackId: string | undefined,
  account: string,
  prefix: string,
): string =>
  `👀 ${requesterSlackId ? `<@${requesterSlackId}>` : `\`${r.requester}\``} requested a review from \`${account}\` on <${r.prUrl}|${r.repo}#${r.number}> - ${r.title}\n_automatic reviews are off, so nothing runs by itself - tag me with \`review ${r.prUrl}\` or type \`${prefix} quick-review ${r.prUrl}\` for a quick one_`;
