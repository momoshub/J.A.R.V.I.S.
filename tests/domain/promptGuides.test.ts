import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemPrompt, buildSystemPromptParts } from "../../src/domain/personality.ts";
import { AGENT_GUIDE_SUMMARIES, GUIDE_SUMMARIES, guideFile } from "../../src/domain/promptGuides.ts";
import { promptFingerprint } from "../../src/domain/promptFingerprint.ts";
import { writeGuides } from "../../src/infrastructure/system/guideWriter.ts";

const full = {
  botName: "Jarvis",
  base: "persona",
  learnings: [],
  logSources: ["grafana"],
  grafanaGetScript: "/g.sh",
  canRaiseTickets: true,
  commandPrefix: "X/jv",
  macUiScript: "/m.js",
  desktopScript: "/d.ts",
  kitUrl: "http://kit",
  runScript: "/r.sh",
  runUrl: "http://run",
  runTicket: "t",
  canWatch: true,
};

describe("how-to guides", () => {
  test("without a guide dir every block stays inline, as before", () => {
    const { prompt, guides } = buildSystemPromptParts(full);
    expect(guides).toEqual([]);
    expect(prompt).toContain("Driving a desktop app");
    expect(prompt).toContain("Waiting for something to finish:");
    expect(prompt).toBe(buildSystemPrompt(full));
  });

  test("with one, the procedures leave the prompt for a one-line index", () => {
    const inline = buildSystemPrompt(full);
    const { prompt, guides } = buildSystemPromptParts({ ...full, guideDir: "/gd" });
    expect(guides.map((g): string => g.slug).sort()).toEqual(
      ["block-kit", "credential-gap", "desktop", "investigate", "parallel", "tickets", "waiting"].sort(),
    );
    for (const heading of [
      "Looking things up when something is wrong",
      "Driving a desktop app",
      "Interactive Block Kit",
      "A message with several questions in it:",
      "When you cannot see something:",
      "Waiting for something to finish:",
    ]) {
      expect(prompt).not.toContain(heading);
      expect(guides.some((g) => g.body.includes(heading))).toBe(true);
    }
    for (const g of guides) {
      expect(prompt).toContain(`read: /gd/${guideFile(g)}`);
      expect(prompt).toContain(g.summary);
    }
    // the guards that must hold unread stay always on
    expect(prompt).toContain("no cloudwatch by hand");
    expect(prompt).toContain("`cloudwatch` command is the only allowed path");
    expect(prompt).toContain("set a `watch` instead");
    // the commands themselves and the closing rules are still there
    expect(prompt).toContain("Running my own commands");
    expect(prompt.trimEnd().endsWith(inline.slice(inline.indexOf("Identity lock")).trimEnd())).toBe(true);
    expect(prompt.length).toBeLessThan(inline.length / 2);
  });

  test("a guided prompt still tells the model about unblock, in the credential-gap index line", () => {
    const { prompt, guides } = buildSystemPromptParts({ ...full, guideDir: "/gd" });
    expect(guides.some((g) => g.slug === "credential-gap")).toBe(true);
    expect(prompt).toContain("run `unblock`, never tell them to ask the owner");
  });

  test("the investigate line follows the configured source order", () => {
    const grafana = buildSystemPromptParts({ ...full, guideDir: "/gd" }).guides.find((g) => g.slug === "investigate");
    expect(grafana?.summary).toContain("grafana");
    const datadog = buildSystemPromptParts({ ...full, logSources: ["datadog"], guideDir: "/gd" }).guides.find(
      (g) => g.slug === "investigate",
    );
    expect(datadog?.summary).toContain("datadog");
    expect(datadog?.summary).not.toContain("grafana");
    expect(datadog?.summary).toContain("no cloudwatch by hand");
    expect(datadog?.summary).toContain("`cloudwatch` command is the only allowed path");
  });

  test("both self-fix index lines route by the risk classifier: docs get no reviewer, a prompt guide or adapter skill also the advisory probe report (a behaviour change adds one probe case, a loss never blocks)", () => {
    for (const line of [GUIDE_SUMMARIES["self-fix"], AGENT_GUIDE_SUMMARIES["self-fix"]]) {
      expect(line).toContain("`bun bin/risk-class.ts` routes it: plain docs get no reviewer, anything else a");
      expect(line).toContain("a prompt guide or adapter skill also the advisory probe report (a behaviour change adds one probe case, a loss never blocks)");
      expect(line).not.toContain("runtime code a standalone reviewer");
    }
  });

  test("the block-kit line also points an incoming event at the guide", () => {
    expect(GUIDE_SUMMARIES["block-kit"]).toContain("[block kit event]");
  });

  test("a turn that cannot read files keeps everything inline", () => {
    const { prompt, guides } = buildSystemPromptParts({ ...full, guideDir: "/gd", adapterScope: { canReadFiles: false } });
    expect(guides).toEqual([]);
    expect(prompt).toContain("Driving a desktop app");
  });

  test("a block this turn would not get is not a guide either", () => {
    const { guides } = buildSystemPromptParts({ ...full, guideDir: "/gd", macUiScript: undefined, desktopScript: undefined, canWatch: false });
    expect(guides.some((g) => g.slug === "desktop" || g.slug === "waiting")).toBe(false);
  });

  test("the writer puts each guide at the path the prompt names, once", () => {
    const dir = mkdtempSync(join(tmpdir(), "guides-"));
    const { guides } = buildSystemPromptParts({ ...full, guideDir: dir });
    writeGuides(dir, guides);
    writeGuides(dir, guides);
    expect(readdirSync(dir).sort()).toEqual(guides.map(guideFile).sort());
    for (const g of guides) expect(readFileSync(join(dir, guideFile(g)), "utf8")).toBe(`${g.body}\n`);
  });

  test("a changed guard line changes the fingerprint", () => {
    const before = promptFingerprint(buildSystemPrompt as never, "persona");
    const saved = GUIDE_SUMMARIES.desktop;
    (GUIDE_SUMMARIES as Record<string, string>).desktop = `${saved} changed`;
    try {
      expect(promptFingerprint(buildSystemPrompt as never, "persona")).not.toBe(before);
    } finally {
      (GUIDE_SUMMARIES as Record<string, string>).desktop = saved;
    }
  });
});
