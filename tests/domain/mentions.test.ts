import { describe, expect, test } from "bun:test";
import { annotateGroups, annotateMentions, extractGroupIds, extractMentionIds, hasContent, mentionedId } from "../../src/domain/mentions.ts";

const names: Record<string, string> = { U0USER00001: "Jarvis", U1: "Kai" };
const resolve = (id: string) => names[id];

describe("extractMentionIds", () => {
  test("collects unique ids", () => {
    expect(extractMentionIds("<@U1> and <@U0USER00001> and <@U1>")).toEqual(["U1", "U0USER00001"]);
  });
  test("handles piped mentions", () => {
    expect(extractMentionIds("<@U1|kai> hi")).toEqual(["U1"]);
  });
});

describe("annotateMentions", () => {
  test("annotates a mention with the resolved name", () => {
    expect(annotateMentions("<@U0USER00001> is doing something", resolve)).toBe(
      "<@U0USER00001:Jarvis> is doing something",
    );
  });

  test("falls back to the bare id when unknown", () => {
    expect(annotateMentions("<@UNKNOWN> hi", resolve)).toBe("<@UNKNOWN> hi");
  });

  test("annotates multiple and piped forms", () => {
    expect(annotateMentions("<@U1|old> tell <@U0USER00001>", resolve)).toBe("<@U1:Kai> tell <@U0USER00001:Jarvis>");
  });

  test("leaves an already-annotated mention untouched", () => {
    expect(annotateMentions("<@U1:Kai> hi", resolve)).toBe("<@U1:Kai> hi");
  });
});

describe("hasContent", () => {
  test("false for mention-only / blank", () => {
    expect(hasContent("<@U1>")).toBe(false);
    expect(hasContent("<@U1:Kai>   ")).toBe(false);
    expect(hasContent("   ")).toBe(false);
  });
  test("true when there is real text", () => {
    expect(hasContent("<@U1> hi")).toBe(true);
  });
});

describe("mentionedId", () => {
  test("reads every form a mention can arrive in", () => {
    expect(mentionedId("<@U123ABC>")).toBe("U123ABC");
    expect(mentionedId("<@U123ABC|casey>")).toBe("U123ABC");
    // the annotated form is what commands actually receive, because the
    // transport annotates before anything parses arguments
    expect(mentionedId("<@U123ABC:Casey>")).toBe("U123ABC");
    expect(mentionedId("<@U123ABC:Casey Lee>")).toBe("U123ABC");
    expect(mentionedId("U123ABC")).toBe("U123ABC");
    expect(mentionedId("W123ABC")).toBe("W123ABC");
  });

  test("what a mention annotates to still reads back", () => {
    const annotated = annotateMentions("<@U123ABC>", () => "Casey");
    expect(mentionedId(annotated)).toBe("U123ABC");
  });

  test("anything else is nobody", () => {
    for (const junk of [undefined, "", "casey", "@casey", "<#C123>", "<@u123abc>", "hello <@U1> there"]) {
      expect(mentionedId(junk)).toBeUndefined();
    }
  });
});


describe("user groups", () => {
  const handles: Record<string, string> = { S0FAKE1234: "fake-team" };
  const group = (id: string) => handles[id];

  test("extractGroupIds collects unique group ids, plain or piped", () => {
    expect(extractGroupIds("<!subteam^S0FAKE1234> <!subteam^S0FAKE5678|@oncall> <!subteam^S0FAKE1234>")).toEqual(["S0FAKE1234", "S0FAKE5678"]);
    expect(extractGroupIds("<@U1> <!here>")).toEqual([]);
  });

  test("annotateGroups names a group like a user: <!subteam^S…:handle>", () => {
    expect(annotateGroups("cc <!subteam^S0FAKE1234> now", group)).toBe("cc <!subteam^S0FAKE1234:fake-team> now");
  });

  test("a handle Slack sent is kept when the list has none, and an unknown group is left alone", () => {
    expect(annotateGroups("<!subteam^S0FAKE5678|@oncall>", group)).toBe("<!subteam^S0FAKE5678:oncall>");
    expect(annotateGroups("<!subteam^S0FAKE9999>", group)).toBe("<!subteam^S0FAKE9999>");
  });

  test("an already annotated group and a user mention are untouched", () => {
    const text = "<!subteam^S0FAKE1234:fake-team> <@U1>";
    expect(annotateGroups(text, group)).toBe(text);
  });
});
