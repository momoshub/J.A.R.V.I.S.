import { describe, expect, test } from "bun:test";
import { fixGroupMentionsInCall, toMrkdwn, toSlackMarkdown } from "../../src/domain/slackFormat.ts";
import { toBlockMessage } from "../../src/domain/blockKit.ts";

const both = [
  ["toMrkdwn", toMrkdwn],
  ["toSlackMarkdown", toSlackMarkdown],
] as const;

for (const [name, fn] of both) {
  describe(`${name}: a user tag copied with its name`, () => {
    test("<@U…:Name> goes back to <@U…>", () => {
      expect(fn("hi <@U0FAKE1234:Sam Sample>, thanks")).toBe("hi <@U0FAKE1234>, thanks");
      expect(fn("<@W0FAKE1234:Sam>")).toBe("<@W0FAKE1234>");
    });

    test("several in one message", () => {
      expect(fn("<@U0FAKE1234:Sam Sample> and <@U0FAKE5678:Robin R.> and <@U0FAKE1234>")).toBe(
        "<@U0FAKE1234> and <@U0FAKE5678> and <@U0FAKE1234>",
      );
    });

    test("a real |label is kept, bare tags are untouched", () => {
      expect(fn("<@U0FAKE1234:Sam|sam>")).toBe("<@U0FAKE1234|sam>");
      expect(fn("<@U0FAKE1234> <@U0FAKE1234|sam>")).toBe("<@U0FAKE1234> <@U0FAKE1234|sam>");
    });

    test("code, fenced or inline, is left alone", () => {
      expect(fn("`<@U0FAKE1234:Sam>`")).toBe("`<@U0FAKE1234:Sam>`");
      expect(fn("```\n<@U0FAKE1234:Sam>\n```")).toContain("\n<@U0FAKE1234:Sam>\n");
    });
  });
}

describe("outbound blocks and proxy calls", () => {
  test("a Block Kit reply's blocks are untagged, prose and section text alike", () => {
    const reply = [
      "ping <@U0FAKE1234:Sam Sample>",
      "```blockkit",
      JSON.stringify([{ type: "section", text: { type: "mrkdwn", text: "owner <@U0FAKE5678:Robin R.>" } }]),
      "```",
    ].join("\n");
    const rich = toBlockMessage(reply, toMrkdwn)!;
    const json = JSON.stringify(rich.blocks) + rich.text + rich.plain;
    expect(json).toContain("<@U0FAKE1234>");
    expect(json).toContain("<@U0FAKE5678>");
    expect(json).not.toContain(":Sam");
    expect(json).not.toContain(":Robin");
  });

  test("a chat.postMessage through the proxy: text, markdown_text and nested block text", () => {
    const blocks = JSON.stringify([
      { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "cc <@U0FAKE1234:Sam Sample>" }] }] },
      { type: "section", text: { type: "mrkdwn", text: "<@U0FAKE1234:Sam> <@U0FAKE5678:Robin>" } },
    ]);
    const out = fixGroupMentionsInCall("chat.postMessage", { channel: "C1", text: "hi <@U0FAKE1234:Sam>", markdown_text: "<@U0FAKE5678:Robin>", blocks });
    expect(out.text).toBe("hi <@U0FAKE1234>");
    expect(out.markdown_text).toBe("<@U0FAKE5678>");
    expect(out.blocks).not.toMatch(/:Sam|:Robin/);
    expect(out.blocks).toContain("cc <@U0FAKE1234>");
    expect(fixGroupMentionsInCall("chat.update", { text: "<@U0FAKE1234:Sam>" }).text).toBe("<@U0FAKE1234>");
  });

  test("an upload's initial_comment is untagged too, code held out", () => {
    const out = fixGroupMentionsInCall("files.completeUploadExternal", {
      channel_id: "C1",
      files: '[{"id":"F1","title":"<@U0FAKE1234:Sam>"}]',
      initial_comment: "here you go <@U0FAKE1234:Sam Sample> and `<@U0FAKE5678:Robin>`",
    });
    expect(out.initial_comment).toBe("here you go <@U0FAKE1234> and `<@U0FAKE5678:Robin>`");
    expect(out.files).toBe('[{"id":"F1","title":"<@U0FAKE1234:Sam>"}]');
    const none = { channel_id: "C1" };
    expect(fixGroupMentionsInCall("files.completeUploadExternal", none)).toBe(none);
  });

  test("other methods are not rewritten", () => {
    const params = { text: "<@U0FAKE1234:Sam>" };
    expect(fixGroupMentionsInCall("conversations.replies", params)).toBe(params);
  });
});
