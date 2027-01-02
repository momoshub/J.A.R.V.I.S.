import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENTS_MD_MAX_BYTES,
  AGENTS_MD_MAX_LINE_CHARS,
  FEATURES_MD_MAX_BYTES,
  GUIDE_MAX_BYTES,
  TOP_DOC_MAX_BYTES,
  checkDocsSize,
  readDocsSizeInput,
} from "../../bin/check-docs-size.ts";

const ok = { agentsMd: "# AGENTS.md\n\nshort\n", guides: [{ name: "mcp.md", bytes: 1000 }], claudeMdLinkTarget: "AGENTS.md" } as const;

describe("checkDocsSize", () => {
  test("a small index, small guides and a CLAUDE.md link pass", () => {
    expect(checkDocsSize(ok)).toEqual([]);
  });

  test("AGENTS.md over the byte cap fails, naming the file, its size and the cap, and says to move text into a guide", () => {
    const text = `${"x".repeat(100)}\n`.repeat(Math.ceil(AGENTS_MD_MAX_BYTES / 101) + 1);
    const [msg, ...rest] = checkDocsSize({ ...ok, agentsMd: text });
    expect(rest).toEqual([]);
    expect(msg).toContain("AGENTS.md");
    expect(msg).toContain(`${Buffer.byteLength(text)} bytes`);
    expect(msg).toContain(`cap of ${AGENTS_MD_MAX_BYTES} bytes`);
    expect(msg).toContain("move the text into a guide");
  });

  test("exactly the cap passes, one byte over fails", () => {
    const at = `${"a".repeat(1000)}\n`.repeat(AGENTS_MD_MAX_BYTES / 1001 | 0);
    const pad = "b".repeat(AGENTS_MD_MAX_BYTES - Buffer.byteLength(at));
    expect(checkDocsSize({ ...ok, agentsMd: at + pad })).toEqual([]);
    expect(checkDocsSize({ ...ok, agentsMd: `${at}${pad}c` })).toHaveLength(1);
  });

  test("a guide over its cap fails and names the guide; the byte count is measured in bytes, not characters", () => {
    const msgs = checkDocsSize({ ...ok, guides: [{ name: "mcp.md", bytes: GUIDE_MAX_BYTES }, { name: "big.md", bytes: GUIDE_MAX_BYTES + 1 }] });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain("docs/agents/big.md");
    expect(msgs[0]).toContain(`${GUIDE_MAX_BYTES + 1} bytes`);
    expect(msgs[0]).toContain(`cap of ${GUIDE_MAX_BYTES} bytes`);
    // multi-byte text: 3 bytes per character
    const wide = "€".repeat(Math.ceil(AGENTS_MD_MAX_BYTES / 3) + 1);
    expect(wide.length).toBeLessThan(AGENTS_MD_MAX_BYTES);
    expect(checkDocsSize({ ...ok, agentsMd: wide }).some((m) => m.includes("over the cap of") && m.startsWith("AGENTS.md is"))).toBe(true);
  });

  test("one AGENTS.md line over the line cap fails with its line number, even when the file is small", () => {
    const msgs = checkDocsSize({ ...ok, agentsMd: `fine\n${"y".repeat(AGENTS_MD_MAX_LINE_CHARS + 1)}\nfine\n` });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain("line 2");
    expect(msgs[0]).toContain(`${AGENTS_MD_MAX_LINE_CHARS + 1} characters`);
    expect(checkDocsSize({ ...ok, agentsMd: `${"y".repeat(AGENTS_MD_MAX_LINE_CHARS)}\n` })).toEqual([]);
  });

  test("CLAUDE.md that is not a link to AGENTS.md fails: a regular file, a missing file and a link elsewhere", () => {
    expect(checkDocsSize({ ...ok, claudeMdLinkTarget: undefined })[0]).toContain("not a symlink to AGENTS.md");
    expect(checkDocsSize({ ...ok, claudeMdLinkTarget: "OTHER.md" })[0]).toContain("points to OTHER.md");
  });

  test("README.md, ARCHITECTURE.md and INVARIANTS.md over their caps fail and point at the generated reference; at the cap passes", () => {
    const cap = TOP_DOC_MAX_BYTES["README.md"] ?? 0;
    expect(cap).toBeGreaterThan(0);
    expect(checkDocsSize({ ...ok, topDocs: [{ name: "README.md", bytes: cap }] })).toEqual([]);
    const [msg, ...rest] = checkDocsSize({ ...ok, topDocs: [{ name: "README.md", bytes: cap + 1 }] });
    expect(rest).toEqual([]);
    expect(msg).toContain("README.md is");
    expect(msg).toContain("docs/reference/");
    for (const name of ["ARCHITECTURE.md", "INVARIANTS.md"]) {
      const c = TOP_DOC_MAX_BYTES[name] ?? 0;
      expect(checkDocsSize({ ...ok, topDocs: [{ name, bytes: c + 1 }] })[0]).toContain(`${name} is`);
    }
  });

  test("the feature list over its cap fails and says to split it by area, not to raise the cap; at the cap passes", () => {
    expect(checkDocsSize({ ...ok, featuresBytes: FEATURES_MD_MAX_BYTES })).toEqual([]);
    const [msg, ...rest] = checkDocsSize({ ...ok, featuresBytes: FEATURES_MD_MAX_BYTES + 1 });
    expect(rest).toEqual([]);
    expect(msg).toContain("docs/reference/features.md is");
    expect(msg).toContain("split the page by area");
    expect(msg).toContain("do not raise the cap");
  });

  test("every broken cap is reported, not only the first", () => {
    expect(checkDocsSize({ agentsMd: "z".repeat(AGENTS_MD_MAX_BYTES + 1), guides: [{ name: "g.md", bytes: GUIDE_MAX_BYTES + 1 }], claudeMdLinkTarget: undefined }).length).toBe(4);
  });
});

describe("readDocsSizeInput on a checkout", () => {
  const dirs: string[] = [];
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), "docs-size-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("reads the index, the guides (only .md) and the CLAUDE.md link", () => {
    const d = tmp();
    mkdirSync(join(d, "docs", "agents"), { recursive: true });
    writeFileSync(join(d, "AGENTS.md"), "index\n");
    writeFileSync(join(d, "docs", "agents", "a.md"), "12345");
    writeFileSync(join(d, "docs", "agents", "notes.txt"), "ignored");
    symlinkSync("AGENTS.md", join(d, "CLAUDE.md"));
    writeFileSync(join(d, "README.md"), "1234567");
    expect(readDocsSizeInput(d)).toEqual({ agentsMd: "index\n", guides: [{ name: "a.md", bytes: 5 }], claudeMdLinkTarget: "AGENTS.md", topDocs: [{ name: "README.md", bytes: 7 }] });
  });

  test("the feature list is measured when it is there", () => {
    const d = tmp();
    mkdirSync(join(d, "docs", "reference"), { recursive: true });
    writeFileSync(join(d, "AGENTS.md"), "index\n");
    writeFileSync(join(d, "docs", "reference", "features.md"), "123456");
    expect(readDocsSizeInput(d).featuresBytes).toBe(6);
  });

  test("a copied CLAUDE.md reads as not a link and a missing guides folder reads as none", () => {
    const d = tmp();
    writeFileSync(join(d, "AGENTS.md"), "index\n");
    writeFileSync(join(d, "CLAUDE.md"), "index\n");
    const input = readDocsSizeInput(d);
    expect(input.claudeMdLinkTarget).toBeUndefined();
    expect(input.guides).toEqual([]);
    expect(checkDocsSize(input)[0]).toContain("not a symlink");
  });

  test("this repository passes its own gate", () => {
    expect(checkDocsSize(readDocsSizeInput(join(import.meta.dir, "..", "..")))).toEqual([]);
  });
});
