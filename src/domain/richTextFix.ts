/**
 * Raw mrkdwn inside a `rich_text` block.
 *
 * A `rich_text` block is not mrkdwn: its `text` elements are plain, and bold,
 * links, emoji and mentions are elements of their own (`style`, `link`,
 * `emoji`, `user`, ...). A model that writes `*bold*`, `<url|label>`, `:tada:`
 * or `<@U...>` inside a `text` element gets those characters on screen,
 * verbatim. This module rewrites such a `text` element into the proper
 * elements, at the posting boundary (the Slack proxy and `normalizeBlocks`),
 * because the prompt rule alone does not hold.
 *
 * Only unambiguous markup is converted; anything that does not close or does
 * not look like a token stays text. A `text` element styled `code`, and the
 * whole of a `rich_text_preformatted`, are literal and never touched.
 */

type Style = { bold?: true; italic?: true; strike?: true; code?: true };
type El = { type: string } & Record<string, unknown>;

/**
 * One markup token. Groups: 1 user, 2 channel, 3 broadcast, 4 user group, 5 url,
 * 6 link label, 7 emoji, 8 code, 9 bold, 10 italic, 11 strike, 12 a bare url (held
 * out whole, so `https://h/_x_/y` is never read as emphasis inside the address). The emphasis
 * rules are the ones of `slackFormat.ts` (an opener never touches a word
 * character, a closer never follows a space), so `2*3*4`, `snake_case_name` and
 * `a * b` stay text.
 */
const TOKEN = new RegExp(
  [
    String.raw`<@([UW][A-Z0-9]+)(?:\|[^>]*)?>`,
    String.raw`<#([CG][A-Z0-9]+)(?:\|[^>]*)?>`,
    String.raw`<!(channel|here|everyone)(?:\|[^>]*)?>`,
    String.raw`<(?:!subteam\^|@)(S[A-Z0-9]+)(?:\|[^>]*)?>`,
    String.raw`<((?:https?:\/\/|mailto:)[^|>\s]+)(?:\|([^>]*))?>`,
    String.raw`(?<![\w:]):(\+1|-1|[a-z0-9][a-z0-9_+-]*):(?![\w:])`,
    String.raw`\x60([^\x60\n]+)\x60`,
    String.raw`(?<![*\\\p{L}\p{N}])\*(?![\s*])([^*\n]*?[^\s*])\*(?![*\p{L}\p{N}])`,
    String.raw`(?<![_\\\p{L}\p{N}])_(?![\s_])([^_\n]*?[^\s_])_(?![_\p{L}\p{N}])`,
    String.raw`(?<![~\\\p{L}\p{N}])~(?![\s~])([^~\n]*?[^\s~])~(?![~\p{L}\p{N}])`,
    String.raw`((?:https?:\/\/|mailto:)[^\s<>]+)`,
  ].join("|"),
  "gu",
);

const withStyle = (el: El, style: Style): El => (Object.keys(style).length ? { ...el, style: { ...(el.style as Style | undefined), ...style } } : el);

const parse = (text: string, style: Style): El[] => {
  const out: El[] = [];
  let at = 0;
  const plain = (s: string): void => {
    if (s) out.push(withStyle({ type: "text", text: s }, style));
  };
  for (const m of text.matchAll(TOKEN)) {
    const [whole, user, channel, broadcast, group, url, label, emoji, code, bold, italic, strike, bare] = m;
    if (bare !== undefined) continue; // stays text, untouched
    // :10:30: reads as an emoji named "10" - a bare number is a time, not an emoji
    if (emoji !== undefined && /^\d+$/.test(emoji)) continue;
    plain(text.slice(at, m.index));
    at = m.index + whole.length;
    if (user) out.push(withStyle({ type: "user", user_id: user }, style));
    else if (channel) out.push(withStyle({ type: "channel", channel_id: channel }, style));
    else if (broadcast) out.push(withStyle({ type: "broadcast", range: broadcast }, style));
    else if (group) out.push(withStyle({ type: "usergroup", usergroup_id: group }, style));
    else if (url) out.push(withStyle({ type: "link", url, ...(label ? { text: label } : {}) }, style));
    else if (emoji) out.push(withStyle({ type: "emoji", name: emoji }, style));
    else if (code) out.push({ type: "text", text: code, style: { ...style, code: true } });
    else if (bold) out.push(...parse(bold, { ...style, bold: true }));
    else if (italic) out.push(...parse(italic, { ...style, italic: true }));
    else if (strike) out.push(...parse(strike, { ...style, strike: true }));
  }
  plain(text.slice(at));
  return out;
};

const isEl = (v: unknown): v is El => typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { type?: unknown }).type === "string";

/** Did the parse find no markup? A lone text element with the very same text: a lone `*bold*` is one element too, but its text is `bold`. */
const isUnchanged = (parsed: readonly El[], text: string): boolean => parsed.length === 1 && parsed[0]!.type === "text" && parsed[0]!.text === text;

/** The elements of a rich_text container, a `text` element holding markup replaced by the elements it spells. */
const fixElements = (elements: readonly unknown[]): unknown[] =>
  elements.flatMap((e): unknown[] => {
    if (!isEl(e)) return [e];
    if (e.type === "text" && typeof e.text === "string" && !(e.style as Style | undefined)?.code) {
      const parsed = parse(e.text, { ...(e.style as Style | undefined) });
      return isUnchanged(parsed, e.text) ? [e] : parsed;
    }
    return [fixContainer(e)];
  });

const fixContainer = (e: El): El => {
  // code is literal: a `<@U...>` in a preformatted block is shown as typed
  if (e.type === "rich_text_preformatted" || !Array.isArray(e.elements)) return e;
  return { ...e, elements: fixElements(e.elements) };
};

/** Does this text hold markup a `rich_text` text element would show raw? */
export const hasRawMrkdwn = (text: string): boolean => {
  return !isUnchanged(parse(text, {}), text);
};

/** Rewrite the raw mrkdwn inside the `rich_text` blocks of a block list; other blocks pass through untouched. */
export const fixRichTextBlocks = <T extends { type: string }>(blocks: readonly T[]): T[] =>
  blocks.map((b) => (b.type === "rich_text" ? (fixContainer(b as unknown as El) as unknown as T) : b));

/** The `blocks` param of a chat.postMessage / chat.update (a JSON string): unchanged when it has no `rich_text` or does not parse. */
export const fixRichTextParam = (blocks: string): string => {
  if (!blocks.includes("rich_text")) return blocks;
  try {
    const v: unknown = JSON.parse(blocks);
    return Array.isArray(v) ? JSON.stringify(v.map((b) => (isEl(b) && b.type === "rich_text" ? fixContainer(b) : b))) : blocks;
  } catch {
    return blocks; // not JSON: Slack refuses it anyway
  }
};
