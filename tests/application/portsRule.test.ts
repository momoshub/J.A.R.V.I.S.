/**
 * The ports rule: `src/application` depends on ports, never on a concrete adapter in `src/infrastructure`.
 *
 * Every import of an infrastructure module from application code is listed as one line per imported name,
 * `<application file> -> <infrastructure module>: <name>` (`*` for a namespace, side-effect, dynamic or `require`
 * import), type-only imports included: a type from an adapter is still a dependency on it. The imports that existed
 * when the rule was added are the baseline (`portsBaseline.json`), and the baseline may only shrink:
 * - a line that is not in the baseline fails (a new dependency, or a new name from an already listed module);
 * - a baseline line that no longer exists fails too, so whoever removed the import also trims the list.
 * The test compares the source with the checked-in file, so it cannot see a line ADDED to the baseline: that is caught
 * by review (a diff that grows portsBaseline.json is rejected), not here.
 * An `import()` or `require()` whose argument is not a plain string literal fails, since it cannot be checked.
 * No lint dependency: the scan reads the source with comments blanked out, over the whole text (multi-line imports).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { importsOf } from "../support/importScan.ts";

const ROOT = join(import.meta.dir, "..", "..");
const APPLICATION = join(ROOT, "src", "application");
const INFRASTRUCTURE = join(ROOT, "src", "infrastructure");
const BASELINE_PATH = join(import.meta.dir, "portsBaseline.json");

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(name) ? [p] : [];
  });

/** The application -> infrastructure import lines of the current source, sorted. */
const currentLines = (): { lines: string[]; unchecked: string[] } => {
  const lines = new Set<string>();
  const unchecked: string[] = [];
  for (const file of walk(APPLICATION)) {
    const rel = relative(ROOT, file);
    for (const imp of importsOf(readFileSync(file, "utf8"))) {
      if ("dynamic" in imp) {
        unchecked.push(`${rel}: ${imp.dynamic}`);
        continue;
      }
      if (!imp.specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), imp.specifier);
      if (!target.startsWith(INFRASTRUCTURE + "/")) continue;
      for (const name of imp.names) lines.add(`${rel} -> ${relative(ROOT, target)}: ${name}`);
    }
  }
  return { lines: [...lines].sort(), unchecked };
};

describe("ports rule: src/application never imports src/infrastructure", () => {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as string[];
  const { lines, unchecked } = currentLines();

  test("no new application -> infrastructure import (depend on a port instead)", () => {
    expect(lines.filter((l) => !baseline.includes(l))).toEqual([]);
  });

  test("the baseline only shrinks: an import that is gone is removed from portsBaseline.json", () => {
    expect(baseline.filter((l) => !lines.includes(l))).toEqual([]);
  });

  test("the baseline is sorted and has no duplicates", () => {
    expect(baseline).toEqual([...new Set(baseline)].sort());
  });

  test("every import() and require() in application code names a plain string literal", () => {
    expect(unchecked).toEqual([]);
  });
});

describe("the import scan", () => {
  test("finds multi-line, type-only, default, namespace, re-export, side-effect, dynamic and require imports", () => {
    const src = [
      `import {`,
      `  a,`,
      `  type B,`,
      `  c as d,`,
      `} from "../infrastructure/x.ts";`,
      `import type { E } from "../infrastructure/y.ts";`,
      `import F, { g } from "../infrastructure/z.ts";`,
      `import * as H from "../infrastructure/w.ts";`,
      `export { i } from "../infrastructure/v.ts";`,
      `import "../infrastructure/side.ts";`,
      `const j = await import("../infrastructure/lazy.ts");`,
      `const k = require("../infrastructure/req.ts");`,
      `type L = typeof import("../infrastructure/t.ts");`,
      `const n = import.meta.require("../infrastructure/meta.ts");`,
      `const o = module.require("../infrastructure/mod.ts");`,
      `const p = other.require("../infrastructure/not-a-load.ts");`,
    ].join("\n");
    expect(importsOf(src)).toEqual([
      { specifier: "../infrastructure/x.ts", names: ["a", "B", "c"] },
      { specifier: "../infrastructure/y.ts", names: ["E"] },
      { specifier: "../infrastructure/z.ts", names: ["g", "default"] },
      { specifier: "../infrastructure/w.ts", names: ["*"] },
      { specifier: "../infrastructure/v.ts", names: ["i"] },
      { specifier: "../infrastructure/side.ts", names: ["*"] },
      { specifier: "../infrastructure/lazy.ts", names: ["*"] },
      { specifier: "../infrastructure/req.ts", names: ["*"] },
      { specifier: "../infrastructure/t.ts", names: ["*"] },
      { specifier: "../infrastructure/meta.ts", names: ["*"] },
      { specifier: "../infrastructure/mod.ts", names: ["*"] },
    ]);
  });

  test("ignores imports in comments, flags a computed import()", () => {
    const src = [
      `// import { a } from "../infrastructure/x.ts";`,
      `/* import { b } from "../infrastructure/y.ts"; */`,
      `const url = "https://example.com/path"; // a string with // in it`,
      `const m = await import(modulePath);`,
    ].join("\n");
    expect(importsOf(src)).toEqual([{ dynamic: "import(modulePath)" }]);
  });
});
