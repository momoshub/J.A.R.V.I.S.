/**
 * Does `later` say the same thing as `earlier` in other words?
 *
 * A turn that writes its answer, reacts with `slack-react.sh` and then restates
 * the answer in its closing message used to end up with both in one reply: the
 * streamed text carried the first copy and the CLI's result event only the
 * second, so an exact-substring check never matched them (the wording differs a
 * little) and the finished text joined the two. The check is on words, not
 * characters: the share of the shorter text's distinct words that the other
 * one also uses.
 */

/** Below this many distinct words a text is a one-line note ("reacted."), never a restated answer. */
const MIN_WORDS = 8;
const SAME_WORDS = 0.6;

const wordsOf = (text: string): Set<string> =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

export const restates = (earlier: string, later: string): boolean => {
  const a = wordsOf(earlier);
  const b = wordsOf(later);
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < MIN_WORDS) return false;
  let shared = 0;
  for (const w of small) if (large.has(w)) shared++;
  return shared / small.size >= SAME_WORDS;
};
