import { describe, expect, test } from "bun:test";
import { fixRichTextBlocks, fixRichTextParam, hasRawMrkdwn } from "../../src/domain/richTextFix.ts";
import { fixGroupMentionsInCall } from "../../src/domain/slackFormat.ts";
import { normalizeBlocks } from "../../src/domain/blockKit.ts";

const section = (...elements: object[]) => ({ type: "rich_text", elements: [{ type: "rich_text_section", elements }] });
const text = (t: string, style?: object) => ({ type: "text", text: t, ...(style ? { style } : {}) });
const sectionOf = (blocks: unknown[]): unknown[] => ((blocks[0] as { elements: { elements: unknown[] }[] }).elements[0]!).elements;

/** The guard: no `text` element of a rich_text block may still carry markup a reader would see raw. */
const rawTextElements = (v: unknown, inCode = false): string[] => {
  if (Array.isArray(v)) return v.flatMap((x) => rawTextElements(x, inCode));
  if (typeof v !== "object" || v === null) return [];
  const o = v as { type?: string; text?: unknown; style?: { code?: boolean }; elements?: unknown };
  if (o.type === "text" && typeof o.text === "string" && !o.style?.code && !inCode) return hasRawMrkdwn(o.text) ? [o.text] : [];
  return rawTextElements(o.elements, inCode || o.type === "rich_text_preformatted");
};

describe("raw mrkdwn in a rich_text text element is rewritten into elements", () => {
  test("*bold* becomes a bold text element", () => {
    expect(sectionOf(fixRichTextBlocks([section(text("Done: *3 PRs* merged"))]))).toEqual([text("Done: "), text("3 PRs", { bold: true }), text(" merged")]);
  });

  test("a text element that is only one token converts too", () => {
    expect(sectionOf(fixRichTextBlocks([section(text("*bold*"))]))).toEqual([text("bold", { bold: true })]);
    expect(sectionOf(fixRichTextBlocks([section(text("_it_"))]))).toEqual([text("it", { italic: true })]);
    expect(sectionOf(fixRichTextBlocks([section(text("`code`"))]))).toEqual([text("code", { code: true })]);
    expect(sectionOf(fixRichTextBlocks([section(text("*https://example.com/a?b=1*"))]))).toEqual([text("https://example.com/a?b=1", { bold: true })]);
    expect(rawTextElements(fixRichTextBlocks([section(text("*Shipped*"))]))).toEqual([]);
    expect(hasRawMrkdwn("*bold*")).toBe(true);
  });

  test("_italic_, ~strike~ and `code`", () => {
    expect(sectionOf(fixRichTextBlocks([section(text("_a_ ~b~ `c`"))]))).toEqual([
      text("a", { italic: true }),
      text(" "),
      text("b", { strike: true }),
      text(" "),
      text("c", { code: true }),
    ]);
  });

  test("<url|label> and <url> become link elements", () => {
    expect(sectionOf(fixRichTextBlocks([section(text("see <https://example.com/pr/1|PR 1> or <https://example.com/x>."))]))).toEqual([
      text("see "),
      { type: "link", url: "https://example.com/pr/1", text: "PR 1" },
      text(" or "),
      { type: "link", url: "https://example.com/x" },
      text("."),
    ]);
  });

  test("<@U…>, <#C…>, <!here> and a user group become mention elements", () => {
    expect(sectionOf(fixRichTextBlocks([section(text("<@U0TEST0001> <#C0TEST0001> <!here> <!subteam^S0FAKE0001> <@S0FAKE0002>"))]))).toEqual([
      { type: "user", user_id: "U0TEST0001" },
      text(" "),
      { type: "channel", channel_id: "C0TEST0001" },
      text(" "),
      { type: "broadcast", range: "here" },
      text(" "),
      { type: "usergroup", usergroup_id: "S0FAKE0001" },
      text(" "),
      { type: "usergroup", usergroup_id: "S0FAKE0002" },
    ]);
  });

  test(":emoji: becomes an emoji element", () => {
    expect(sectionOf(fixRichTextBlocks([section(text("shipped :tada: :+1:"))]))).toEqual([text("shipped "), { type: "emoji", name: "tada" }, text(" "), { type: "emoji", name: "+1" }]);
  });

  test("nested markup keeps both: a link inside bold, and an existing style is merged", () => {
    expect(sectionOf(fixRichTextBlocks([section(text("*<https://example.com|PR>*"))]))).toEqual([{ type: "link", url: "https://example.com", text: "PR", style: { bold: true } }]);
    expect(sectionOf(fixRichTextBlocks([section(text("a *b*", { italic: true }))]))).toEqual([text("a ", { italic: true }), text("b", { italic: true, bold: true })]);
  });

  test("bullets: every section of a rich_text_list is fixed", () => {
    const list = { type: "rich_text", elements: [{ type: "rich_text_list", style: "bullet", elements: [{ type: "rich_text_section", elements: [text(":white_check_mark: *Shipped*")] }] }] };
    const out = fixRichTextBlocks([list]);
    expect(rawTextElements(out)).toEqual([]);
    expect(JSON.stringify(out)).toContain('"name":"white_check_mark"');
    expect(JSON.stringify(out)).toContain('"bold":true');
  });
});

describe("what stays text", () => {
  test("plain prose, arithmetic, snake_case, times, bullets and a lone asterisk", () => {
    for (const t of ["plain text", "2*3*4", "a * b", "snake_case_name", "at 10:30:45 sharp", "not closed *bold", "ratio 3:4:5", "https://example.com/a_b_c", "https://example.com/_next_/x", "see https://host/a/*b*/c", "http://h/:id:/x", "mailto:a_b_@example.com"]) {
      const block = section(text(t));
      expect(fixRichTextBlocks([block])[0]).toEqual(block);
      expect(hasRawMrkdwn(t)).toBe(false);
    }
  });

  test("a bare url is kept whole while the markup around it still converts", () => {
    expect(sectionOf(fixRichTextBlocks([section(text("*see* https://example.com/_next_/x"))]))).toEqual([text("see", { bold: true }), text(" https://example.com/_next_/x")]);
  });

  test("a code-styled text element and a rich_text_preformatted block are literal", () => {
    const code = section(text("*not bold* <@U0TEST0001>", { code: true }));
    expect(fixRichTextBlocks([code])).toEqual([code]);
    const pre = { type: "rich_text", elements: [{ type: "rich_text_preformatted", elements: [text("*x* <@U0TEST0001> :tada:")] }] };
    expect(fixRichTextBlocks([pre])).toEqual([pre]);
  });

  test("other blocks are untouched, even with markup in them", () => {
    const sec = { type: "section", text: { type: "mrkdwn", text: "*bold* <@U0TEST0001>" } };
    expect(fixRichTextBlocks([sec])[0]).toEqual(sec);
  });
});

describe("the guard sits on the posting paths", () => {
  const raw = [section(text("*Standup* :tada: <@U0TEST0001> <https://example.com|notes>"))];

  test("no text element is left holding markup after the fix", () => {
    expect(rawTextElements(raw)).not.toEqual([]);
    expect(rawTextElements(fixRichTextBlocks(raw))).toEqual([]);
  });

  test("the proxy rewrites the blocks of chat.postMessage and chat.update, and leaves other methods", () => {
    for (const method of ["chat.postMessage", "chat.update"]) {
      const out = fixGroupMentionsInCall(method, { channel: "C0TEST0001", blocks: JSON.stringify(raw) });
      expect(rawTextElements(JSON.parse(out.blocks!))).toEqual([]);
      expect(out.blocks).toContain('"type":"user"');
    }
    const other = { blocks: JSON.stringify(raw) };
    expect(fixGroupMentionsInCall("views.open", other)).toEqual(other);
  });

  test("a blocks param that is not JSON, or has no rich_text, goes out as it is", () => {
    expect(fixRichTextParam("not json rich_text")).toBe("not json rich_text");
    expect(fixRichTextParam('[{"type":"divider"}]')).toBe('[{"type":"divider"}]');
  });

  test("a blockkit fence is normalised the same way", () => {
    expect(rawTextElements(normalizeBlocks(raw as never))).toEqual([]);
  });
});
