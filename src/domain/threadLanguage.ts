// @feature thread language | a turn the bot starts itself answers in the language the thread is written in | more: docs/agents/watches-loops-reminders.md | find: vietnamese, english, translate, locale, wrong language
/**
 * The language a thread is written in, read from its recent messages in code.
 *
 * A watch hand-back is written by the bot itself in English ("The thing you
 * were waiting for is ready ..."), so a turn started from it answered a
 * Vietnamese thread in English. The thread's language is a fact the bot can
 * read, so it is told to the turn rather than left for the model to guess.
 * Only languages that can be told apart cheaply are named (Vietnamese: its
 * tone and vowel marks are all but absent from other Latin-script text);
 * anything else gets the generic "same language as the thread" rule.
 */

/** Letters that only Vietnamese uses (đ, ơ, ư and the stacked-mark vowels), not plain accented Latin. */
const VIETNAMESE_ONLY = /[đĐơƠưƯăĂạẠảẢấẤầẦẩẨẫẪậẬắẮằẰẳẲẵẴặẶẹẸẻẺẽẼếẾềỀểỂễỄệỆỉỈịỊọỌỏỎốỐồỒổỔỗỖộỘớỚờỜởỞỡỠợỢụỤủỦứỨừỪửỬữỮựỰỳỲỷỶỹỸỵỴ]/g;

const LETTER = /\p{L}/gu;

/** How many of the most recent messages are read. */
export const LANGUAGE_WINDOW = 6;

/** Share of letters that must be Vietnamese-only for a message to count as Vietnamese. */
const VIETNAMESE_SHARE = 0.04;

/** The language of one message, when it is one we can name. */
const messageLanguage = (text: string): "vi" | undefined => {
  const letters = text.match(LETTER)?.length ?? 0;
  if (letters < 8) return undefined;
  const marked = text.normalize("NFC").match(VIETNAMESE_ONLY)?.length ?? 0;
  return marked / letters >= VIETNAMESE_SHARE ? "vi" : undefined;
};

/**
 * "vi" when the thread's recent human messages are mostly Vietnamese, else
 * undefined (English, another language, or too little text to say). Newest
 * messages first in effect: only the last {@link LANGUAGE_WINDOW} are read.
 */
export const threadLanguage = (texts: readonly string[]): "vi" | undefined => {
  const recent = texts.filter((t) => t.trim()).slice(-LANGUAGE_WINDOW);
  const named = recent.filter((t) => messageLanguage(t) === "vi").length;
  return recent.length > 0 && named * 2 >= recent.length ? "vi" : undefined;
};

/** The sentence a hand-back turn gets about the thread's language. */
export const languageNote = (lang: "vi" | undefined): string =>
  lang === "vi"
    ? "This thread is written in Vietnamese: reply in Vietnamese, however English this note is."
    : "Reply in the language of the thread's recent messages, never English by default just because this note is.";
