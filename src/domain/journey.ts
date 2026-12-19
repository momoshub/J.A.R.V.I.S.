/**
 * Journeys: the bot's own record of work it did, is doing, or will do.
 *
 * Slack was the only memory of "what happened with that PR last week", and
 * digging through threads is the slow way to answer it. A journey is one row
 * per piece of real work (a PR, an investigation, a worker) with a status, a
 * progress number, what is happening now and what comes next, plus an
 * append-only event trail so "what did you do last week" is a query.
 *
 * Nothing here is clever: this file parses the typed line and words the
 * answer; the repo keeps the rows.
 */
import { SLACK_LINK_RE, linkThread } from "./bugReport.ts";
import { plainSlack } from "./loop.ts";
import { parseSpan } from "./reminder.ts";
import { humanDuration } from "./watch.ts";

export const JOURNEY_STATUSES = ["planned", "doing", "blocked", "done", "dropped"] as const;
export type JourneyStatus = (typeof JOURNEY_STATUSES)[number];

/** Still to do or under way: what `list` shows when no status is named. */
export const OPEN_STATUSES: readonly JourneyStatus[] = ["planned", "doing", "blocked"];

export const EVENT_KINDS = ["created", "status", "progress", "note", "pr"] as const;
export type JourneyEventKind = (typeof EVENT_KINDS)[number];

export const MAX_TITLE = 120;
export const MAX_AREA = 40;
export const MAX_LINE = 300;
export const MAX_NOTE = 500;
export const MAX_PRS = 10;

const STATUS_EMOJI: Record<JourneyStatus, string> = {
  planned: "🗓️",
  doing: "🔧",
  blocked: "⛔",
  done: "✅",
  dropped: "🗑️",
};

export const isStatus = (v: string): v is JourneyStatus => (JOURNEY_STATUSES as readonly string[]).includes(v);

/**
 * One line of plain text. The text is typed by a person or written by a turn
 * that may have read something hostile, and `list` / `show` post it back, so
 * it must never become a mention, a link or a broadcast: `<!channel>`,
 * `<@U1>` and `<url|label>` are read first (what is left is the words), then
 * the markers that make bold, strike, code and links are dropped, like a
 * loop's name. Underscores stay, for `snake_case` names.
 */
export const cleanLine = (text: string, max: number): string =>
  plainSlack(text)
    .replace(/[<>&*~`|\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();

/** A GitHub pull request url, the only link a journey keeps as a PR. */
export const PR_URL_RE = /^https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

/** `<url|label>` and `<url>` are how Slack hands a link over. */
export const unwrapLink = (token: string): string => token.replace(/^<|>$/g, "").split("|")[0] ?? "";

/**
 * Split a line into words, keeping "quoted phrases" together. Smart quotes
 * count, because Slack's client turns straight ones into them.
 */
export const tokenize = (line: string): string[] => {
  const out: string[] = [];
  // A quote closes only at the end of a word, so `'it's broken'` is one value.
  const re = /(--[\w-]+=)?(?:["“”](.*?)["“”](?=\s|$)|['‘’](.*?)['‘’](?=\s|$)|(\S+))/g;
  for (const m of line.matchAll(re)) out.push((m[1] ?? "") + (m[2] ?? m[3] ?? m[4] ?? ""));
  return out;
};

/** What a `journey add|update` line carries: every flag, and the words left over. */
export type JourneyFlags = {
  readonly words: readonly string[];
  readonly status?: string;
  readonly progress?: string;
  readonly now?: string;
  readonly next?: string;
  readonly area?: string;
  readonly note?: string;
  readonly title?: string;
  readonly since?: string;
  readonly thread?: string;
  readonly prs: readonly string[];
  /** A flag that needs a value and has none, or one that is not a flag of ours. */
  readonly error?: string;
};

const VALUE_FLAGS = ["status", "progress", "now", "next", "area", "note", "title", "since", "pr", "thread"] as const;
/** Free text a person may blank out (`--now ""`); the rest need a value. */
const CLEARABLE = ["now", "next", "area", "note"];

export const parseFlags = (tokens: readonly string[]): JourneyFlags => {
  const words: string[] = [];
  const found: Record<string, string> = {};
  const prs: string[] = [];
  let error: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (!t.startsWith("--") || t === "--") {
      words.push(t);
      continue;
    }
    const eq = t.indexOf("=");
    const name = (eq === -1 ? t.slice(2) : t.slice(2, eq)).toLowerCase();
    if (!(VALUE_FLAGS as readonly string[]).includes(name)) {
      error ??= `I do not know \`--${name}\``;
      continue;
    }
    const value = eq === -1 ? tokens[++i] : t.slice(eq + 1);
    if (value === undefined || (value === "" && !CLEARABLE.includes(name))) {
      error ??= `\`--${name}\` needs a value`;
      continue;
    }
    if (name === "pr") prs.push(unwrapLink(value));
    else found[name] = value;
  }
  return { words, ...found, prs, ...(error ? { error } : {}) };
};

/** `40`, `40%`: a whole number 0-100. */
export const parseProgress = (v: string): number | undefined => {
  const m = v.trim().match(/^(\d{1,3})%?$/);
  const n = m ? Number(m[1]) : NaN;
  return n >= 0 && n <= 100 ? n : undefined;
};

/** `7d`, `12h`, `2w` back from now, as the epoch ms a `--since` filter starts at. */
export const sinceCutoff = (v: string, now: number): number | undefined => {
  const span = parseSpan(v);
  return span === undefined ? undefined : now - span;
};

/** `#12` or `12`. */
export const parseId = (v: string | undefined): number | undefined => {
  const n = Number((v ?? "").replace(/^#/, ""));
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

export const statusEmoji = (s: JourneyStatus): string => STATUS_EMOJI[s];

export const ago = (at: number, now: number): string => (now - at < 60_000 ? "just now" : `${humanDuration(now - at)} ago`);

/** The one-line form `list` uses. */
export const journeyLine = (
  j: { id: number; title: string; status: JourneyStatus; area: string; progress: number; now: string; updatedAt: number },
  now: number,
): string => {
  const bits = [
    `- #${j.id} ${STATUS_EMOJI[j.status]} *${j.title}*`,
    j.area ? `[${j.area}]` : "",
    j.status === "doing" || j.status === "blocked" ? `${j.progress}%` : "",
    j.now && (j.status === "doing" || j.status === "blocked") ? `- ${j.now}` : "",
    `_${ago(j.updatedAt, now)}_`,
  ];
  return bits.filter(Boolean).join(" ");
};

/** The coordinator's made-up daily thread (`dayThreadTs`): nobody writes there, so no journey may live in it. */
export const DAY_THREAD_SUFFIX = ".000043";
export const isDayThread = (threadTs: string): boolean => threadTs.endsWith(DAY_THREAD_SUFFIX);

/** The channel, thread and link a `--thread <slack link>` names, or undefined when it is not a message link. */
export const threadOfLink = (raw: string): { channelId: string; threadTs: string; permalink: string } | undefined => {
  const link = unwrapLink(raw.trim());
  const where = SLACK_LINK_RE.test(link) ? linkThread(link) : undefined;
  return where ? { ...where, permalink: link } : undefined;
};

export const helpText = (prefix: string): string =>
  [
    "*journey* - my own record of work I did, am doing, or will do (in my DB, so it outlives any thread)",
    `- \`${prefix} journey add <title> [--area X] [--status planned|doing|blocked] [--now "..."] [--next "..."] [--pr <url>]\``,
    `- \`${prefix} journey update <id> [--status S] [--progress 0-100] [--now "..."] [--next "..."] [--pr <url>] [--note "..."] [--area X] [--title "..."]\``,
    `- \`${prefix} journey move <id> [--thread <slack link>]\` - the work moved to another thread: run it in the new one, or name it by its link, and the journey follows`,
    `- \`${prefix} journey done <id> [note]\` / \`${prefix} journey drop <id> [reason]\``,
    `- \`${prefix} journey list [planned|doing|blocked|done|dropped|open|all] [--since 7d] [--area X]\` (open ones by default)`,
    `- \`${prefix} journey show <id>\` - the fields and the event trail`,
    '_`--now ""` (also `--next`, `--area`) clears a field._',
    "_Mine alone: only I run this, in my own turn; a typed line is refused. Run in a thread, `add` links that thread._",
  ].join("\n");

/** Every GitHub pull request url in some text, trailing punctuation and Slack link wrapping dropped. */
const prUrlsIn = (text: string): string[] =>
  [...text.matchAll(/https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g)].map((m) => m[0]);

/** The slice of a journey that decides where its watches post. */
export type JourneyHomeRow = {
  readonly id: number;
  readonly status: JourneyStatus;
  readonly channelId: string;
  readonly threadTs: string;
  readonly prs: readonly string[];
};

/**
 * Where a watch that belongs to a journey carries on: the journey's linked thread.
 *
 * A button on a top-level message (a DM digest, a channel post) has no thread, so the turn it
 * starts is rooted at the clicked message and a watch set there would post top-level. A watch
 * belongs to a journey when `--journey <id>` names it, or else when a PR url in `texts` (its
 * target and its note) is one of an open journey's PRs. Undefined when there is no such journey,
 * it has no linked thread, or the current thread already is the journey's own - the caller then
 * keeps the thread it was run in. Explicit `--journey` wins over a PR match.
 */
export const journeyHome = (
  journeys: readonly JourneyHomeRow[],
  opts: { readonly journeyId?: number; readonly texts: readonly string[]; readonly channelId: string; readonly threadTs?: string },
): { readonly channelId: string; readonly threadTs: string } | undefined => {
  const linked = (j: JourneyHomeRow | undefined) => (j && j.channelId && j.threadTs ? j : undefined);
  let j: JourneyHomeRow | undefined;
  if (opts.journeyId !== undefined) j = journeys.find((x) => x.id === opts.journeyId);
  else {
    const urls = new Set(opts.texts.flatMap(prUrlsIn));
    if (urls.size === 0) return undefined;
    j = journeys.find((x) => (x.status === "planned" || x.status === "doing" || x.status === "blocked") && x.prs.some((p) => urls.has(p)));
  }
  const home = linked(j);
  if (!home) return undefined;
  if (home.channelId === opts.channelId && home.threadTs === opts.threadTs) return undefined;
  return { channelId: home.channelId, threadTs: home.threadTs };
};
