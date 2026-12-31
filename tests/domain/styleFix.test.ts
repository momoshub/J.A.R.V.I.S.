import { describe, expect, test } from "bun:test";
import { COMMON_WORDS, FIXABLE_RULES, endsInFence, parseStyleFixRules, styleFixCall, styleFixer, type FixableRule } from "../../src/domain/styleFix.ts";
import { detectDrift } from "../../src/domain/voiceDrift.ts";

const all = styleFixer({ rules: new Set<FixableRule>(FIXABLE_RULES) });
const only = (...rules: FixableRule[]) => styleFixer({ rules: new Set(rules) });

describe("styleFixer: off", () => {
  test("no rule named leaves every text exactly as written", () => {
    const off = styleFixer({ rules: new Set() });
    const text = "The deploy is green — done → next";
    expect(off(text)).toBe(text);
  });

  test("each rule alone touches only its own breach", () => {
    const text = "The deploy — then → next";
    expect(only("capital")(text)).toBe("the deploy — then → next");
    expect(only("dash")(text)).toBe("The deploy - then → next");
    expect(only("arrow")(text)).toBe("The deploy — then -> next");
  });
});

describe("styleFixer: capital", () => {
  test("a paragraph starting with a common word is lowercased, on every paragraph", () => {
    expect(all("The deploy is green\n\nThat was the last one")).toBe("the deploy is green\n\nthat was the last one");
  });

  test("bullets, emphasis and emoji before the first word are skipped over, like the detector does", () => {
    expect(all("- The first point")).toBe("- the first point");
    expect(all("*The* summary")).toBe("*the* summary");
    expect(all(":white_check_mark: The tests pass")).toBe(":white_check_mark: the tests pass");
    expect(all("1. The step")).toBe("1. the step");
  });

  test("a contraction on the list is lowercased", () => {
    expect(all("What's next is the review")).toBe("what's next is the review");
  });

  test("a word that may be a name is never lowercased", () => {
    for (const text of ["Felix merged it", "Mark merged it, mark the ticket", "Will said so", "Grant access is ready", "May is busy"]) {
      expect(all(text)).toBe(text);
    }
  });

  test("I, an acronym, inner caps, digits and identifiers stay as written", () => {
    for (const text of ["I think so", "I'm on it", "PR is up", "PRs are up", "GitHub is down", "iOS build", "V2 is out", "The_thing is set", "The.ts file", "The/path", "The(x) call", "This@host"]) {
      expect(all(text)).toBe(text);
    }
  });

  test("a word outside the list is left for the detector to record", () => {
    expect(all("Deploy is green")).toBe("Deploy is green");
    expect(detectDrift(all("Deploy is green")).map((h) => h.rule)).toEqual(["capital"]);
  });

  test("the instance's own words extend the list", () => {
    const fix = styleFixer({ rules: new Set<FixableRule>(["capital"]), words: [" Deploy ", ""] });
    expect(fix("Deploy is green")).toBe("deploy is green");
    expect(fix("Felix is here")).toBe("Felix is here");
  });

  test("a line that starts with code, a link, a mention or a url is not touched", () => {
    for (const text of ["`The` value", "<https://example.com|The docs> are here", "<@U123> The bot", "https://example.com The page", "[The docs](https://example.com) here"]) {
      expect(all(text)).toBe(text);
    }
  });

  test("a quoted line is someone else's words and is never changed", () => {
    expect(all("> The quote — as written → here")).toBe("> The quote — as written → here");
  });

  test("a stream part that continues a line has no paragraph start on its first line", () => {
    expect(all("The rest of it", { continues: true })).toBe("The rest of it");
    expect(all("The rest of it\nThe next line", { continues: true })).toBe("The rest of it\nthe next line");
  });

  test("a stream part cut right after a listed word leaves it: it may be the start of a longer word", () => {
    expect(all("ok\nThe", { continued: true })).toBe("ok\nThe");
    expect(all("ok\nThe end", { continued: true })).toBe("ok\nthe end");
    expect(all("The")).toBe("the");
  });
});

describe("styleFixer: dash", () => {
  test("an em or en dash between words becomes a spaced hyphen, a range a plain one", () => {
    expect(all("green — nothing else")).toBe("green - nothing else");
    expect(all("green—nothing")).toBe("green - nothing");
    expect(all("green – nothing")).toBe("green - nothing");
    expect(all("10–20 items")).toBe("10-20 items");
  });

  test("a dash at the start of a line becomes a bullet, at the end a bare hyphen", () => {
    expect(all("— leading")).toBe("- leading");
    expect(all("  — indented")).toBe("  - indented");
    expect(all("trailing —")).toBe("trailing -");
  });
});

describe("styleFixer: arrow", () => {
  test("the common arrows become their ASCII form", () => {
    expect(all("a → b ← c ↔ d ⇒ e ⇐ f ⇔ g ⟶ h")).toBe("a -> b <- c <-> d => e <= f <=> g -> h");
  });

  test("an arrow drawn as an emoji, and an arrow with no ASCII form, are left", () => {
    expect(all("see ➡️ there")).toBe("see ➡️ there");
    expect(all("up ↑ down ↓")).toBe("up ↑ down ↓");
  });
});

describe("styleFixer: protected spans", () => {
  test("code blocks, Block Kit fences and inline code keep every character", () => {
    const text = "ok\n```\nThe code — a → b\n```\n```blockkit\n{\"text\":\"The — →\"}\n```\nuse `a → b` — then";
    expect(all(text)).toBe("ok\n```\nThe code — a → b\n```\n```blockkit\n{\"text\":\"The — →\"}\n```\nuse `a → b` - then");
  });

  test("links, mentions, channel refs, urls, entities and emoji codes are untouched", () => {
    const text = "see <https://x.example/a—b|a — b> and <@U1> <#C1> https://x.example/c→d &rarr; :arrow_right: — ok";
    expect(all(text)).toBe("see <https://x.example/a—b|a — b> and <@U1> <#C1> https://x.example/c→d &rarr; :arrow_right: - ok");
  });

  test("an unclosed fence protects the rest of the text", () => {
    expect(all("ok\n```\nThe — →")).toBe("ok\n```\nThe — →");
  });

  test("a part that starts inside a fence (a stream rollover) keeps its code up to the closing fence", () => {
    const part = "If x → y:\n    return a — b\n```\nThe end — ok";
    expect(all(part, { inFence: true })).toBe("If x → y:\n    return a — b\n```\nthe end - ok");
    expect(all(part, { inFence: true, continues: true })).toBe("If x → y:\n    return a — b\n```\nthe end - ok");
    expect(all("still code → here", { inFence: true })).toBe("still code → here");
  });

  test("endsInFence counts the fence markers", () => {
    expect(endsInFence("ok\n```\ncode")).toBe(true);
    expect(endsInFence("ok\n```\ncode\n```\n")).toBe(false);
    expect(endsInFence("no code")).toBe(false);
  });
});

describe("styleFixer: properties", () => {
  test("it is idempotent", () => {
    const text = "The deploy — green → next\n- That one ⇒ done\n> The quote\n`The` code\n— The thing is done\n– So it goes";
    const once = all(text);
    expect(all(once)).toBe(once);
  });

  test("a fixed reply leaves the detector nothing on the fixed rules", () => {
    const fixed = all("The deploy is green — next → review");
    expect(detectDrift(fixed)).toEqual([]);
  });

  test("a line starting with a dash is fixed in one pass: the stored reply is the posted one", () => {
    const once = all("— The thing is done");
    expect(once).toBe("- the thing is done");
    expect(detectDrift(once)).toEqual([]);
  });

  test("a capital whose lowercase is longer is left for the detector, so nothing shifts", () => {
    const fix = styleFixer({ rules: new Set<FixableRule>(FIXABLE_RULES), words: ["İşte"] });
    expect(fix("İşte bu — tamam")).toBe("İşte bu - tamam");
  });

  test("the built-in list holds no word that is commonly a first name", () => {
    for (const name of ["may", "will", "mark", "grant", "bill", "hope", "rose", "sue"]) expect(COMMON_WORDS).not.toContain(name);
  });
});

describe("parseStyleFixRules", () => {
  test("a comma list of known rules, any case and spacing; empty is none", () => {
    const parsed = parseStyleFixRules(" Capital, dash ,,arrow ");
    expect(parsed.ok && [...parsed.rules]).toEqual(["capital", "dash", "arrow"]);
    const none = parseStyleFixRules(undefined);
    expect(none.ok && none.rules.size).toBe(0);
  });

  test("an unknown rule is refused, by name", () => {
    expect(parseStyleFixRules("capital,semicolon")).toEqual({ ok: false, unknown: ["semicolon"] });
  });
});

describe("styleFixCall", () => {
  test("fixes the words of a post or an update, never blocks and never another method", () => {
    const params = { channel: "C1", text: "The end → now", markdown_text: "The end — now", blocks: "[{\"type\":\"section\",\"text\":{\"type\":\"mrkdwn\",\"text\":\"The — →\"}}]" };
    expect(styleFixCall(all, "chat.postMessage", params)).toEqual({ ...params, text: "the end -> now", markdown_text: "the end - now" });
    expect(styleFixCall(all, "chat.update", params).text).toBe("the end -> now");
    expect(styleFixCall(all, "reactions.add", params)).toEqual(params);
  });
});
