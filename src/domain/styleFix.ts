/**
 * Mechanical voice rules, applied to outgoing text before it is posted.
 *
 * The persona may declare mechanical rules (no capital at a paragraph start,
 * no em dashes, no Unicode arrows). As prose in the prompt they slip over a
 * long turn, and the post-reply detector (`voiceDrift.ts`) only finds the slip
 * once it is on screen. This fixes, before posting, the part of those rules a
 * machine can fix without guessing, and leaves the rest to the detector.
 *
 * Which rules apply is instance configuration (`STYLE_FIX_RULES`): nothing is
 * fixed unless the instance names the rule, because a persona that never
 * declared it would get its replies rewritten for nothing.
 *
 * A breach is decided with the detector's own definitions (`startsWithCapital`,
 * `ARROW`, the prose spans), so the two never disagree on what a breach is.
 * Never touched: code blocks and inline code (Block Kit fences included), Slack
 * links, mentions and channel refs, markdown links, bare URLs, HTML entities,
 * `:emoji:` codes (no fix can reach inside one), an arrow drawn as an emoji (followed by U+FE0F), and a `>`
 * quoted line (someone else's words). Semicolons are not fixed: no replacement
 * is right in every sentence.
 *
 * Casing is the risky one: lowercasing a name is worse than a missed fix. A
 * paragraph start is lowercased only when its first word is a plain
 * capitalised word (one capital, then lowercase letters) that is on a closed
 * list of common words - the built-in English function words below plus the
 * words the instance adds (`STYLE_FIX_WORDS`). Anything else is left for the
 * detector to record. Pure.
 */
import { ARROW, ENTITY_SPAN, FENCE_SPAN, INLINE_CODE_SPAN, LEAD, MD_LINK_SPAN, SLACK_TOKEN_SPAN, URL_SPAN, startsWithCapital } from "./voiceDrift.ts";

/** The detector's rules that have a safe deterministic fix. */
export const FIXABLE_RULES = ["capital", "dash", "arrow"] as const;
export type FixableRule = (typeof FIXABLE_RULES)[number];

/**
 * English words that start a sentence and are never a name. Deliberately left
 * out: words that are also first names (may, will, mark, grant, bill, hope).
 */
export const COMMON_WORDS: readonly string[] = [
  "a", "about", "after", "again", "all", "also", "although", "an", "and", "any", "are", "as", "at",
  "be", "because", "been", "before", "both", "but", "by", "can", "can't", "could", "did", "didn't",
  "do", "does", "doesn't", "don't", "done", "each", "either", "even", "every", "everything", "for",
  "from", "good", "got", "great", "had", "has", "have", "he", "her", "here", "here's", "his", "how",
  "if", "in", "is", "isn't", "it", "it's", "its", "just", "let", "let's", "looks", "maybe", "my", "neither",
  "next", "no", "none", "nope", "not", "nothing", "now", "of", "ok", "okay", "on", "once", "one", "only",
  "or", "our", "please", "probably", "same", "she", "should", "since", "so", "some", "something",
  "still", "sure", "thanks", "that", "that's", "the", "their", "then", "there", "there's", "these", "they",
  "this", "those", "though", "three", "to", "two", "was", "wasn't", "we", "were", "what", "what's", "when",
  "where", "which", "while", "who", "why", "with", "would", "yep", "yes", "yet", "you", "your",
];

export type StyleFixConfig = {
  readonly rules: ReadonlySet<FixableRule>;
  /** Extra lowercase words a paragraph may start with (the instance's own language). */
  readonly words?: readonly string[];
};

export type StyleFixPart = {
  /** The text continues a line from a previous part (a stream rollover): its first line is no paragraph start. */
  readonly continues?: boolean;
  /** The text is continued by a next part: its last word may be cut, so it is never lowercased. */
  readonly continued?: boolean;
};

export type StyleFix = (text: string, part?: StyleFixPart) => string;

const HOLE = "\u0000";
/**
 * Held out in this order, each on what the earlier ones left. An `:emoji:` code needs no mask: it holds no dash
 * or arrow, and casing skips it as leading decoration (`LEAD`), the way the detector does.
 */
const SPANS: readonly RegExp[] = [FENCE_SPAN, INLINE_CODE_SPAN, SLACK_TOKEN_SPAN, MD_LINK_SPAN, URL_SPAN, ENTITY_SPAN];

/** The text with every protected character replaced by HOLE, same length. */
const maskOf = (text: string): string =>
  SPANS.reduce((acc, re) => acc.replace(new RegExp(re.source, re.flags), (m) => m.replace(/[^\n]/g, HOLE)), text);

const ARROWS: Readonly<Record<string, string>> = {
  "→": "->", "⟶": "->", "➔": "->", "➜": "->", "➝": "->", "➞": "->", "⇾": "->",
  "←": "<-", "⟵": "<-", "⇽": "<-",
  "↔": "<->", "⟷": "<->",
  "⇒": "=>", "⟹": "=>", "⇐": "<=", "⟸": "<=", "⇔": "<=>", "⟺": "<=>",
};

/** One capital then lowercase letters, an apostrophe contraction allowed (That's). */
const PLAIN_CAPITALISED = /^\p{Lu}\p{Ll}*(?:['’]\p{Ll}+)?$/u;
/** Right after the word, these make it part of an identifier, a path or a call. */
const IDENTIFIER_NEXT = /^(?:[_/\\(@#$%=+\p{L}\p{N}]|\.[^\s])/u;

/** Lowercase a paragraph start when it is safe: see the module comment. */
const lowerStart = (line: string, masked: string, words: ReadonlySet<string>, atEnd: boolean): string => {
  if (!startsWithCapital(masked)) return line;
  const lead = masked.match(LEAD)?.[0].length ?? 0;
  const word = masked.slice(lead).match(/^[\p{L}\p{N}'’]+/u)?.[0] ?? "";
  if (!PLAIN_CAPITALISED.test(word)) return line;
  if (!words.has(word.toLowerCase().replace("’", "'"))) return line;
  const after = masked.slice(lead + word.length);
  if (IDENTIFIER_NEXT.test(after)) return line;
  // Cut by a stream rollover: "The" may be the start of "Theodore".
  if (atEnd && after === "") return line;
  return line.slice(0, lead) + line.charAt(lead).toLowerCase() + line.slice(lead + 1);
};

/** Dashes and arrows in one run of unprotected text. */
const fixRun = (run: string, rules: ReadonlySet<FixableRule>, lineStart: boolean, lineEnd: boolean): string => {
  let out = run;
  if (rules.has("dash")) {
    // A range or a joined pair (10–20): a plain hyphen.
    out = out.replace(/(?<=[\p{L}\p{N}])–(?=[\p{L}\p{N}])/gu, "-");
    out = out.replace(/[ \t]*[–—][ \t]*/g, (m, offset: number, all: string) => {
      const start = lineStart && all.slice(0, offset).trim() === "";
      const end = lineEnd && all.slice(offset + m.length).trim() === "";
      const lead = start ? (m.match(/^[ \t]*/)?.[0] ?? "") : " ";
      return `${lead}-${end ? "" : " "}`;
    });
  }
  if (rules.has("arrow")) {
    out = out.replace(new RegExp(ARROW.source, "gu"), (ch, offset: number, all: string) =>
      all.charAt(offset + ch.length) === "\uFE0F" ? ch : (ARROWS[ch] ?? ch),
    );
  }
  return out;
};

/** Every unprotected run of a line fixed, the protected characters kept as they were. */
const fixRuns = (line: string, masked: string, rules: ReadonlySet<FixableRule>, paragraphStart: boolean): string => {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const hole = masked[i] === HOLE;
    let j = i;
    while (j < line.length && (masked[j] === HOLE) === hole) j++;
    const piece = line.slice(i, j);
    if (hole) out += piece;
    else {
      // A piece is at the line start when only whitespace is before it (an emoji-coded bullet is not).
      const start = paragraphStart && masked.slice(0, i).trim() === "";
      const end = masked.slice(j).trim() === "";
      out += fixRun(piece, rules, start, end);
    }
    i = j;
  }
  return out;
};

/** Build the fixer for one instance's configuration. With no rule named it returns the text unchanged. */
export const styleFixer = (config: StyleFixConfig): StyleFix => {
  const rules = config.rules;
  if (rules.size === 0) return (text) => text;
  const words = new Set([...COMMON_WORDS, ...(config.words ?? []).map((w) => w.trim().toLowerCase()).filter(Boolean)]);
  return (text, part = {}) => {
    if (!text) return text;
    const masked = maskOf(text);
    const lines = text.split("\n");
    const maskedLines = masked.split("\n");
    return lines
      .map((line, n) => {
        const m = maskedLines[n] ?? "";
        // A quote is someone else's words: left exactly as written.
        if (/^\s*>/.test(m)) return line;
        const paragraphStart = !(n === 0 && part.continues);
        const atEnd = n === lines.length - 1 && !!part.continued;
        // Casing first: it changes one letter, never the length, so the mask still lines up for the rest.
        const cased = rules.has("capital") && paragraphStart ? lowerStart(line, m, words, atEnd) : line;
        return rules.has("dash") || rules.has("arrow") ? fixRuns(cased, m, rules, paragraphStart) : cased;
      })
      .join("\n");
  };
};

/** `capital, dash` -> the set; names outside `FIXABLE_RULES` are refused. */
export const parseStyleFixRules = (raw: string | undefined): { ok: true; rules: Set<FixableRule> } | { ok: false; unknown: string[] } => {
  const names = (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unknown = names.filter((n) => !(FIXABLE_RULES as readonly string[]).includes(n));
  if (unknown.length) return { ok: false, unknown };
  return { ok: true, rules: new Set(names as FixableRule[]) };
};

/**
 * The fixer over the words of a message a turn posts itself (`chat.postMessage` / `chat.update`): `text` and
 * `markdown_text`. Never `blocks` (Block Kit JSON) and never any other method.
 */
export const styleFixCall = (fix: StyleFix, method: string, params: Readonly<Record<string, string>>): Readonly<Record<string, string>> => {
  if (method !== "chat.postMessage" && method !== "chat.update") return params;
  const out: Record<string, string> = { ...params };
  for (const k of ["text", "markdown_text"]) if (typeof out[k] === "string") out[k] = fix(out[k]!);
  return out;
};
