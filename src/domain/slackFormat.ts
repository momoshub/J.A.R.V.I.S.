/**
 * How to write a message that Slack will actually render.
 *
 * Slack does not use Markdown. It uses mrkdwn, which overlaps just enough to be
 * a trap: `**bold**` renders as literal asterisks, `[label](url)` renders as
 * literal brackets, and `#` headings render as a hash. A model reaching for
 * Markdown by default produces a message that reads like source code, which is
 * exactly what it looks like in a channel.
 *
 * Shared by every prompt that produces Slack text, so there is one definition
 * of the format rather than a slightly different one in each.
 */
import { normalizeFences } from "./fences.ts";
import { fixRichTextParam } from "./richTextFix.ts";

export const SLACK_FORMAT = `Writing for Slack (it is mrkdwn, NOT Markdown - these are different):
- bold is *one asterisk*, never **two**. Italic is _underscores_. Strikethrough is ~tildes~
- a link is <https://example.com|the label>, never [the label](https://example.com)
- there are no headings. A line starting with # renders as a literal #. If you need a heading, make it a short bold line
- there are no tables. Use short lines, or a bulleted list
- \`inline code\` and \`\`\`code blocks\`\`\` work, and are the right way to show an id, a path, a query or an error
- bullets are "- " at the start of a line; > quotes a line
- mention people as <@U123>, channels as <#C123>. A bare @name notifies nobody
- a user group is tagged <!subteam^ID>, or <!subteam^ID|@handle> to show its handle, never <@S...>
- no em dashes or en dashes; a plain hyphen, a comma or a new sentence reads better anyway`;

/**
 * Length discipline. Separate from the syntax rules because it is the other
 * half of the same problem: a correctly formatted wall of text is still a wall
 * of text, and most of these messages are read on a phone.
 */
export const SLACK_BREVITY = `Length:
- most replies are one to three short lines. If you are writing a fourth, ask what the reader actually needs
- lead with the answer or the outcome. Context, caveats and reasoning come after it, if at all
- never restate what the person just said back to them, and never narrate what you are about to do
- a link plus one line beats a paragraph describing what is behind the link
- when there is genuinely a lot to say, say the short version and offer the rest: people can ask`;

/**
 * Rewrite Markdown that slipped through into the mrkdwn Slack actually renders.
 *
 * `SLACK_FORMAT` tells every prompt the rules, and models still reach for
 * Markdown - a long relayed answer is where the habit resurfaces. The result is
 * a message full of literal `**` and `[label](url)`, which is the one thing the
 * reader sees. A rule the model may ignore is not a guarantee; a conversion at
 * the boundary is.
 *
 * Conservative on purpose. It only touches constructs that cannot render in
 * Slack at all, and never looks inside code: a fenced block or an inline span
 * is held out and put back untouched, because `**ptr` in a C snippet is code,
 * not emphasis.
 */
export const toMrkdwn = (text: string): string => {
  if (!text) return text;

  // Hold out code first, so nothing below can reach inside it.
  const held: string[] = [];
  const stash = (s: string): string => {
    held.push(s);
    return `\u0000${held.length - 1}\u0000`;
  };
  let out = text
    .replace(/```[\s\S]*?```/g, stash)
    .replace(/`[^`\n]*`/g, stash);

  out = fixGroupMentions(out)
    // **bold** / __bold__ -> *bold*. Non-greedy, and never across a blank line,
    // so an unpaired marker cannot swallow the rest of the message.
    .replace(/\*\*(?!\s)([^\n]*?[^\s*])\*\*/g, "*$1*")
    .replace(/__(?!\s)([^\n]*?[^\s_])__/g, "*$1*")
    // [label](url) -> <url|label>
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "<$2|$1>")
    // headings -> a short bold line, which is what Slack leaves you
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, "*$1*")
    // * bullet and + bullet -> "- ", the one Slack renders. Only at line start,
    // and only with a space after, so it cannot catch *bold* at the margin.
    .replace(/^([ \t]*)[*+][ \t]+/gm, "$1- ");

  return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)] ?? "");
};

/**
 * A user group (id starts with S) written as a user mention, `<@S123>` or
 * `<@S123|label>`: Slack renders a broken tag and pings nobody. The group form
 * is `<!subteam^S123>` / `<!subteam^S123|label>`. User (`U`, `W`) and bot (`B`)
 * ids and an already correct `<!subteam^...>` never match. The inbound side
 * names a group `<!subteam^S123:handle>` (as it names a user `<@U1:Name>`); that
 * `:handle` is for the model's eyes only, so it is stripped here before posting.
 * Callers hold code out first, so this never reaches inside it.
 */
const GROUP_AS_USER = /<@(S[A-Z0-9]+)(?::[^<>|\n]*)?(\|[^<>\n]*)?>/g;
const GROUP_NAMED = /<!subteam\^(S[A-Z0-9]+):[^<>|\n]*(\|[^<>\n]*)?>/g;
/**
 * A user tag the model copied from its context with the inbound name still in it, `<@U1:Kai>`: Slack
 * shows that as plain text and pings nobody, so it goes back to `<@U1>`. A real `|label` is kept.
 */
const USER_NAMED = /<@([UW][A-Z0-9]+):[^<>|\n]*(\|[^<>\n]*)?>/g;
const fixGroupMentions = (text: string): string =>
  text.replace(GROUP_AS_USER, "<!subteam^$1$2>").replace(GROUP_NAMED, "<!subteam^$1$2>").replace(USER_NAMED, "<@$1$2>");

/**
 * The group fix on text that nothing else has converted (a post a turn makes
 * itself through the Slack proxy): code, fenced or inline, is held out first.
 */
export const fixGroupMentionsInText = (text: string): string => {
  if (!text.includes("<@") && !text.includes("<!subteam^")) return text;
  const held: string[] = [];
  const stash = (s: string): string => {
    held.push(s);
    return `\u0000${held.length - 1}\u0000`;
  };
  const out = fixGroupMentions(text.replace(/```[\s\S]*?```/g, stash).replace(/`[^`\n]*`/g, stash));
  return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)] ?? "");
};

/**
 * `fixGroupMentionsInText` over the text a `chat.postMessage` / `chat.update`
 * carries (and the `initial_comment` of a `files.completeUploadExternal`): `text`, `markdown_text`, and every `text` string inside `blocks`
 * (a JSON string; one that does not parse is sent as it is).
 */
export const fixGroupMentionsInCall = (method: string, params: Readonly<Record<string, string>>): Readonly<Record<string, string>> => {
  if (method === "files.completeUploadExternal") {
    // The comment that rides with an upload (`bin/slack-upload.sh`) is posted as a message.
    const comment = params.initial_comment;
    return typeof comment === "string" ? { ...params, initial_comment: fixGroupMentionsInText(comment) } : params;
  }
  if (method !== "chat.postMessage" && method !== "chat.update") return params;
  const walk = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(walk)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "text" && typeof x === "string" ? fixGroupMentionsInText(x) : walk(x)]))
        : v;
  const out: Record<string, string> = { ...params };
  for (const k of ["text", "markdown_text"]) if (typeof out[k] === "string") out[k] = fixGroupMentionsInText(out[k]!);
  if (typeof out.blocks === "string") out.blocks = fixRichTextParam(out.blocks);
  if (typeof out.blocks === "string" && (out.blocks.includes("<@") || out.blocks.includes("<!subteam^"))) {
    try {
      out.blocks = JSON.stringify(walk(JSON.parse(out.blocks)));
    } catch {
      // not JSON: Slack refuses it anyway
    }
  }
  return out;
};

/**
 * An emphasis run in mrkdwn: `*bold*` or `~strike~`. The opener must not sit
 * against a word character (`2*3*4` is arithmetic), a marker or a backslash,
 * and must not be followed by a space (`a * b`, a `* ` bullet); the closer must
 * follow a non-space and not touch a word character or another marker. A
 * `**x**` pair never matches (each `*` touches another), so it is idempotent.
 */
const BOLD = /(?<![*\\\p{L}\p{N}])\*(?![\s*])([^*\n]*?[^\s*])\*(?![*\p{L}\p{N}])/gu;
const STRIKE = /(?<![~\\\p{L}\p{N}])~(?![\s~])([^~\n]*?[^\s~])~(?![~\p{L}\p{N}])/gu;

/**
 * Write mrkdwn emphasis the way Slack's Markdown parser reads it.
 *
 * The model writes mrkdwn (`SLACK_FORMAT`), but a `markdown` block and the
 * streaming `markdown_text` are standard Markdown, where `*x*` is ITALIC (a
 * streamed `*nhip:*` came back from conversations.replies as italic, not bold).
 * So on those paths only, `*x*` becomes `**x**` and `~x~` becomes `~~x~~`;
 * `_x_` already means italic in both. Code (fenced or inline), Slack
 * `<links|mentions>` and Markdown link targets are held out first, and a
 * `* ` bullet, `a * b` and an unpaired marker are left alone. Never use this
 * for `mrkdwn`-typed fields or the plain `text` fallback: there `**x**` is
 * literal asterisks. Code fences are put on their own lines first
 * (`normalizeFences`), the same rewrite the stream makes.
 */
export const toSlackMarkdown = (raw: string): string => {
  // Every ``` on its own line first, as the stream does: in Markdown a fence
  // written the mrkdwn way (content on the opening line, "...```" closing a
  // line) swallows that first line as its language and never closes.
  const text = normalizeFences(raw);
  if (!text || (!text.includes("*") && !text.includes("~") && !text.includes("<@") && !text.includes("<!subteam^"))) return text;
  const held: string[] = [];
  const stash = (s: string): string => {
    held.push(s);
    return `\u0000${held.length - 1}\u0000`;
  };
  const out = fixGroupMentions(
    text
      .replace(/```[\s\S]*?```/g, stash)
      .replace(/`[^`\n]*`/g, stash),
  )
    .replace(/<[^<>\s][^<>\n]*>/g, stash)
    .replace(/\]\([^)\s]*\)/g, stash)
    .replace(BOLD, "**$1**")
    .replace(STRIKE, "~~$1~~");
  // A held entry can hold an earlier one (`<url|`code`>`), so restore nested
  // placeholders too. An entry only ever holds lower indexes, so this ends.
  const restore = (s: string): string => s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => restore(held[Number(i)] ?? ""));
  return restore(out);
};

/**
 * Slack refuses a section block whose text is over 3000 characters, and refuses
 * the whole message with it. A command list grows a line at a time and would
 * cross that quietly, so long text is split across several sections instead.
 *
 * Splits on line boundaries, because the text is a list and a section that ends
 * mid-entry reads like a bug. A single line longer than the limit is passed
 * through whole rather than cut - Slack's own truncation is better than silently
 * losing half of something.
 */
export const SECTION_LIMIT = 2900;

export const splitForBlocks = (text: string, limit = SECTION_LIMIT): string[] => {
  if (text.length <= limit) return text.trim() ? [text] : [];
  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > limit && current) {
      chunks.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks;
};
