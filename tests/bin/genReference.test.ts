import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  FEATURE_LINE_MAX_CHARS,
  GENERATED_HEADER,
  USAGE,
  buildReference,
  defaultOf,
  envRows,
  featureLine,
  featureProblems,
  parseArgs,
  parseEnvComments,
  parseFeatureTags,
  readFeatures,
  renderCommands,
  renderEnv,
  staleFiles,
} from "../../bin/gen-reference.ts";

const root = join(import.meta.dir, "..", "..");

describe("generated reference (docs/reference/)", () => {
  test("the checked-in pages equal what the code renders: a stale page fails here and in CI (`bun run check:docs`)", async () => {
    const files = await buildReference(root);
    expect(files.map((f) => f.path)).toEqual(["docs/reference/commands.md", "docs/reference/env.md", "docs/reference/features.md", "docs/reference/schema.md"]);
    // on failure: run `bun run gen:reference` and commit the result
    expect(staleFiles(root, files)).toEqual([]);
  });

  test("every page opens with the generated header and names no home folder of the host that rendered it", async () => {
    for (const f of await buildReference(root)) {
      expect(f.text.startsWith(GENERATED_HEADER)).toBe(true);
      expect(f.text).not.toContain(homedir());
    }
  });

  test("a page that differs from the render, or is missing, is stale", () => {
    const real = readFileSync(join(root, "docs/reference/env.md"), "utf8");
    expect(staleFiles(root, [{ path: "docs/reference/env.md", text: real }])).toEqual([]);
    expect(staleFiles(root, [{ path: "docs/reference/env.md", text: `${real}x` }])).toEqual(["docs/reference/env.md"]);
    expect(staleFiles(root, [{ path: "docs/reference/nope.md", text: "" }])).toEqual(["docs/reference/nope.md"]);
  });

  test("every registered command and every env key is on its page", async () => {
    const { COMMANDS } = await import("../../src/application/commands.ts");
    const { envSchema } = await import("../../src/config/env.ts");
    const commands = readFileSync(join(root, "docs/reference/commands.md"), "utf8");
    for (const c of COMMANDS) expect([c.name, commands.includes(`| \`${c.name}\` |`)]).toEqual([c.name, true]);
    const env = readFileSync(join(root, "docs/reference/env.md"), "utf8");
    for (const k of Object.keys(envSchema.shape)) expect([k, env.includes(`| \`${k}\` |`)]).toEqual([k, true]);
  });
});

describe("renderers", () => {
  test("a command row escapes pipes, lists aliases and flags", () => {
    const text = renderCommands([{ name: "model", aliases: ["status"], minRole: "pal", usage: "[a|b]", summary: "x | y", quiet: () => true, destructive: true }]);
    expect(text).toContain("| `model` | `[a\\|b]` | pal | x \\| y | aliases: `status`; quiet for some args; destructive (the menu confirms) |");
  });

  test("the comment above a key is its meaning; a key without its own gets none, never a neighbour's", () => {
    const src = [
      "export const envSchema = z",
      "  .object({",
      "    // The first group. More words here.",
      "    A: z.string(),",
      "    B: z.string(),",
      "",
      "    C: z.string(),",
      "    // Own comment, e.g. this one",
      "    // goes on.",
      "    D: z",
      "      // inner comment is not D's",
      "      .string(),",
      "    E: z.string(),",
      "  })",
    ].join("\n");
    const m = parseEnvComments(src);
    expect(m.get("A")).toBe("The first group.");
    // B follows A's own comment: borrowing it gave real keys a false meaning (review of #263)
    expect(m.get("B")).toBe("");
    expect(m.get("C")).toBe("");
    expect(m.get("D")).toBe("Own comment, e.g. this one goes on.");
    expect(m.get("E")).toBe("");
  });

  test("every key of the real env.ts carries its own comment, so no row of env.md is empty", async () => {
    const source = await Bun.file(new URL("../../src/config/env.ts", import.meta.url)).text();
    const { envSchema } = await import("../../src/config/env.ts");
    const comments = parseEnvComments(source);
    const missing = Object.keys(envSchema.shape).filter((k) => !comments.get(k));
    expect(missing).toEqual([]);
  });

  test("defaults: required, unset, a value, and the home folder shown as ~", () => {
    expect(defaultOf(z.string().min(1), "/h")).toEqual({ required: true, text: "" });
    expect(defaultOf(z.string().optional(), "/h")).toEqual({ required: false, text: "" });
    expect(defaultOf(z.coerce.number().default(5), "/h")).toEqual({ required: false, text: "5" });
    expect(defaultOf(z.string().default("/h/.config/x"), "/h")).toEqual({ required: false, text: '"~/.config/x"' });
    const rows = envRows({ K: z.string().min(1), L: z.string().optional() }, new Map([["K", "the k"]]), "/h");
    const text = renderEnv(rows);
    expect(text).toContain("| `K` | **required** | the k |");
    expect(text).toContain("| `L` | unset |  |");
  });
});

describe("gen-reference command line", () => {
  test("no argument writes, --check checks, anything else is an error", () => {
    expect(parseArgs([])).toEqual({ mode: "write" });
    expect(parseArgs(["--check"])).toEqual({ mode: "check" });
    expect(parseArgs(["--chek"])).toEqual({ error: 'gen-reference: unknown argument "--chek"' });
    expect(parseArgs(["--check", "extra"])).toEqual({ error: 'gen-reference: unknown argument "extra"' });
    expect(parseArgs(["--check", "--check"])).toEqual({ error: 'gen-reference: unknown argument "--check"' });
  });

  test("an unknown argument prints the usage and exits non-zero before writing anything", () => {
    const run = Bun.spawnSync(["bun", join(root, "bin/gen-reference.ts"), "--chek"], { cwd: root });
    expect(run.exitCode).toBe(2);
    const err = run.stderr.toString();
    expect(err).toContain('unknown argument "--chek"');
    expect(err).toContain(USAGE);
    expect(run.stdout.toString()).not.toContain("wrote");
  });
});

describe("the feature list", () => {
  const tag = "@feature a thing | does it | more: bin/a.sh | off: off by default | find: x, y";
  const thing = { name: "a thing", what: "does it", more: "bin/a.sh", off: "off by default", find: "x, y", source: "bin/a.sh" };
  const problems = (over: Partial<Parameters<typeof featureProblems>[0]>) =>
    featureProblems({ features: [thing], binFiles: ["a.sh"], internal: {}, exists: () => true, commands: new Set(["watch"]), ...over });

  test("a tag is a comment line of its own, in a script or a module; the same words elsewhere are not one", () => {
    expect(parseFeatureTags("bin/a.sh", `#!/bin/sh\n# ${tag}\n`)).toEqual([thing]);
    expect(parseFeatureTags("bin/a.sh", `  // ${tag}`)).toEqual([thing]);
    expect(parseFeatureTags("bin/a.sh", `#!/bin/sh\r\n# ${tag}\r\n`)).toEqual([thing]);
    expect(parseFeatureTags("x.ts", "// @feature n | w | more: m | find: f")).toEqual([{ name: "n", what: "w", more: "m", find: "f", source: "x.ts" }]);
    expect(parseFeatureTags("x.ts", `const a = "${tag}";\ncall(); // ${tag}\n * ${tag}\n// @features are fine`)).toEqual([]);
  });

  test("a tag with a missing, unknown, empty or repeated part fails, naming the file and the line", () => {
    for (const [line, why] of [
      ["@feature", "has no name"],
      ["@feature n", "does not say what it does"],
      ["@feature n | w | find: f", 'has no "more:"'],
      ["@feature n | w | more: m", 'has no "find:"'],
      ["@feature n | w | more: m | find: f | find: g", "twice"],
      ["@feature n | w | more: m | find:", "has a part that is not"],
      ["@feature n | w | see: m | find: f", "has a part that is not"],
    ] as const) {
      expect(() => parseFeatureTags("src/x.ts", `\n// ${line}`)).toThrow("src/x.ts:2");
      expect(() => parseFeatureTags("src/x.ts", `\n// ${line}`)).toThrow(why);
    }
  });

  test("a script in bin/ with no tag and no reason fails, and so do a stale or double entry", () => {
    expect(problems({})).toEqual([]);
    expect(problems({ binFiles: ["a.sh", "new-helper.sh"] })[0]).toContain("bin/new-helper.sh has no feature tag");
    expect(problems({ binFiles: ["a.sh", "new-helper.sh"], internal: { "new-helper.sh": "why" } })).toEqual([]);
    expect(problems({ internal: { "a.sh": "why" } })[0]).toContain("keep one");
    expect(problems({ internal: { "gone.sh": "why" } })[0]).toContain("bin/gone.sh, which does not exist");
    // a tag in src/ that points to the script covers it
    expect(problems({ features: [{ ...thing, source: "src/index.ts" }] })).toEqual([]);
  });

  test("a name used twice, a pointer to nothing and a line over the cap fail", () => {
    expect(problems({ features: [thing, { ...thing, name: "A Thing", source: "src/b.ts" }] })[0]).toContain("tagged twice");
    for (const more of ["docs/nope.md", "command nope", "/etc/passwd", "../x"]) expect(problems({ features: [{ ...thing, more }], exists: (p) => p !== "docs/nope.md" })[0]).toContain("points to");
    expect(problems({ features: [{ ...thing, more: "command watch" }] })).toEqual([]);
    const fits = { ...thing, what: "" };
    const pad = FEATURE_LINE_MAX_CHARS - featureLine(fits).length;
    expect(problems({ features: [{ ...thing, what: "w".repeat(pad) }] })).toEqual([]);
    expect(problems({ features: [{ ...thing, what: "w".repeat(pad + 1) }] })[0]).toContain("over the cap");
  });

  test("the generator itself refuses a checkout with an untagged script", () => {
    const d = mkdtempSync(join(tmpdir(), "features-"));
    mkdirSync(join(d, "bin"));
    mkdirSync(join(d, "src"));
    writeFileSync(join(d, "bin/a.sh"), `# ${tag}\n`);
    writeFileSync(join(d, "src/b.test.ts"), "// @feature broken\n"); // a test file is not read
    expect(readFeatures(d, new Set(), {})).toEqual([thing]);
    writeFileSync(join(d, "bin/new.sh"), "echo hi\n");
    expect(() => readFeatures(d, new Set(), {})).toThrow("bin/new.sh has no feature tag");
    rmSync(d, { recursive: true, force: true });
  });

  test("the Slack reader line does not deny a public channel the bot is not in: slack-read.sh joins it", () => {
    const line = readFileSync(new URL("../../docs/reference/features.md", import.meta.url), "utf8").split("\n").find((l) => l.startsWith("- **Slack reader**"));
    expect(line).toContain("joins a public channel it is not in");
    expect(line).toContain("a private channel needs an invite");
  });

  test("the words people use find the line: the cost under a message is the message footer", () => {
    const lines = readFileSync(join(root, "docs/reference/features.md"), "utf8").split("\n");
    const found = (re: RegExp) => lines.filter((l) => l.startsWith("- ") && re.test(l));
    expect(found(/cost|price/i).some((l) => l.startsWith("- **message footer**"))).toBe(true);
    expect(found(/screenshot|upload/i).some((l) => l.includes("bin/slack-upload.sh"))).toBe(true);
    for (const l of lines.filter((x) => x.startsWith("- "))) expect(l.length).toBeLessThanOrEqual(FEATURE_LINE_MAX_CHARS);
  });
});
