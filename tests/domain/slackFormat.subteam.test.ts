import { describe, expect, test } from "bun:test";
import { toMrkdwn, toSlackMarkdown } from "../../src/domain/slackFormat.ts";

const both = [
  ["toMrkdwn", toMrkdwn],
  ["toSlackMarkdown", toSlackMarkdown],
] as const;

for (const [name, fn] of both) {
  describe(`${name}: user-group mentions`, () => {
    test("<@S...> becomes <!subteam^S...>", () => {
      expect(fn("ping <@S0FAKE1234> please")).toBe("ping <!subteam^S0FAKE1234> please");
      expect(fn("<@S0FAKE1234> and <@S0FAKE5678>")).toBe("<!subteam^S0FAKE1234> and <!subteam^S0FAKE5678>");
    });

    test("a label is kept", () => {
      expect(fn("ping <@S0FAKE1234|team-fake>")).toBe("ping <!subteam^S0FAKE1234|team-fake>");
    });

    test("user, workspace and bot ids are untouched", () => {
      const text = "<@U0FAKE1234> <@W0FAKE1234> <@B0FAKE1234> <@U0FAKE1234|name>";
      expect(fn(text)).toBe(text);
    });

    test("the correct form is untouched", () => {
      const text = "<!subteam^S0FAKE1234> <!subteam^S0FAKE1234|@team-fake>";
      expect(fn(text)).toBe(text);
    });

    test("the :handle the inbound side adds is stripped, the label kept", () => {
      expect(fn("<!subteam^S0FAKE1234:fake-team>")).toBe("<!subteam^S0FAKE1234>");
      expect(fn("<!subteam^S0FAKE1234:fake-team|@fake-team>")).toBe("<!subteam^S0FAKE1234|@fake-team>");
      expect(fn("<@S0FAKE1234:fake-team>")).toBe("<!subteam^S0FAKE1234>");
    });

    test("code spans and blocks are untouched", () => {
      expect(fn("write `<@S0FAKE1234>` like so")).toBe("write `<@S0FAKE1234>` like so");
      expect(fn("write `<!subteam^S0FAKE1234:fake-team>` like so")).toBe("write `<!subteam^S0FAKE1234:fake-team>` like so");
      expect(fn("```\n<@S0FAKE1234>\n```\nthen <@S0FAKE1234>")).toBe("```\n<@S0FAKE1234>\n```\nthen <!subteam^S0FAKE1234>");
    });
  });
}
