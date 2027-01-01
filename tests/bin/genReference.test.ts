import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  GENERATED_HEADER,
  USAGE,
  buildReference,
  defaultOf,
  envRows,
  parseArgs,
  parseEnvComments,
  renderCommands,
  renderEnv,
  staleFiles,
} from "../../bin/gen-reference.ts";

const root = join(import.meta.dir, "..", "..");

describe("generated reference (docs/reference/)", () => {
  test("the checked-in pages equal what the code renders: a stale page fails here and in CI (`bun run check:docs`)", async () => {
    const files = await buildReference(root);
    expect(files.map((f) => f.path)).toEqual(["docs/reference/commands.md", "docs/reference/env.md", "docs/reference/schema.md"]);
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
