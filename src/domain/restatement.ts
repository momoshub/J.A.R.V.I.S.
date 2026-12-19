/**
 * Does `later` say the same thing as `earlier` in other words, so that `earlier` can be dropped?
 *
 * A turn that writes its answer, reacts with `slack-react.sh` and then restates
 * the answer in its closing message used to end up with both in one reply: the
 * streamed text carried the first copy and the CLI's result event only the
 * second, so an exact-substring check never matched them (the wording differs a
 * little) and the finished text joined the two. The check is on words, not
 * characters, and it is directional: the share of `earlier`'s distinct words
 * that `later` also uses. A short closing line ("In short: ...") that reuses
 * the vocabulary of a long answer covers only a small part of it, so it never
 * swallows the answer. A negation on one side only is no restatement either.
 * When unsure the answer is no: keeping both copies is better than losing content.
 */

/** Below this many distinct words (in either text) a text is a one-line note ("reacted."), never a restated answer. */
const MIN_WORDS = 8;
const SAME_WORDS = 0.6;

const wordsOf = (text: string): Set<string> =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** `later` must be at least this long (in distinct words) relative to `earlier`: a summary is not a copy. */
const MIN_LENGTH_RATIO = 0.7;

const NEGATIONS = new Set(["not", "no", "never", "cannot", "none", "without", "không", "chưa", "chẳng"]);

const negates = (text: string, words: Set<string>): boolean =>
  /n['’]t\b/i.test(text) || [...words].some((w) => NEGATIONS.has(w));

export const restates = (earlier: string, later: string): boolean => {
  const a = wordsOf(earlier);
  const b = wordsOf(later);
  if (a.size < MIN_WORDS || b.size < Math.max(MIN_WORDS, a.size * MIN_LENGTH_RATIO)) return false;
  if (negates(earlier, a) !== negates(later, b)) return false;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / a.size >= SAME_WORDS;
};
