import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createAdapterStore } from "../../src/infrastructure/adapter/adapterStore.ts";
import { createAdapterRevisionRepo } from "../../src/infrastructure/db/adapterRevisionRepo.ts";
import { migrate } from "../../src/infrastructure/db/schema.ts";
import {
  type AdapterDeps,
  adapterStatus,
  commitAdapter,
  createAdapterReader,
  editAdapterFile,
  forgetFact,
  hasFact,
  INBOX_HEADING,
  listedFacts,
  migrateLearnings,
  rememberFact,
  resolveFact,
  revertAdapter,
} from "../../src/application/adapterMemory.ts";

const MANIFEST = `
template:
  id: mem
  version: "1.0"
  name: Memory
exports:
  context: ADAPTER.md
  skills: skills
structure:
  learnable:
    - path: ADAPTER.md
      format: {max_bytes: 8000}
    - path: memory/NOTES.md
      format: {max_bytes: 8000}
    - path: memory/people/*.md
      format: {max_bytes: 8000}
    - path: memory/channels/*.md
      format: {max_bytes: 8000}
    - path: skills/*/SKILL.md
      format: {frontmatter: [description]}
  fixed:
    - README.md
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const mirrorDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "adapter-mirror-"));
  dirs.push(dir);
  return dir;
};

const setup = (files: Record<string, string> = {}, budget?: number): AdapterDeps => {
  const root = mkdtempSync(join(tmpdir(), "adapter-test-"));
  dirs.push(root);
  const all = { "adapter.yaml": MANIFEST, "ADAPTER.md": "# Policy\n", "README.md": "docs", ...files };
  for (const [rel, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  const db = new Database(":memory:");
  migrate(db);
  return {
    store: createAdapterStore(db, mirrorDir(), root),
    revisions: createAdapterRevisionRepo(db),
    clock: () => 1_700_000_000_000,
    budget,
  };
};

describe("listedFacts and resolveFact", () => {
  const notes = "# Notes\nsome prose, not a fact\n- the team ships on Fridays\r\n## Recently taught\n- lunch is at noon\n- lunch on Fridays is pizza\n";
  const channel = "# Channel\n- billing deploys go through the pod\n";

  test("numbers the bullet lines of the notes, in file order, from 1", () => {
    const deps = setup({ "memory/NOTES.md": notes });
    expect(listedFacts(deps)).toEqual(["the team ships on Fridays", "lunch is at noon", "lunch on Fridays is pizza"]);
  });

  test("nN is the Nth line of the list this person was shown", () => {
    const deps = setup({ "memory/NOTES.md": notes });
    const shown = listedFacts(deps);
    expect(resolveFact(deps, "n2", shown)).toEqual({ kind: "one", fact: "lunch is at noon" });
    expect(resolveFact(deps, "[3]", shown)).toEqual({ kind: "one", fact: "lunch on Fridays is pizza" });
    expect(resolveFact(deps, "n4", shown)).toEqual({ kind: "out-of-range", count: 3 });
    expect(resolveFact(deps, "n0", shown)).toEqual({ kind: "out-of-range", count: 3 });
  });

  test("a number is refused when no list was shown, or the notes changed since", () => {
    const deps = setup({ "memory/NOTES.md": notes });
    const shown = listedFacts(deps);
    expect(resolveFact(deps, "n1")).toEqual({ kind: "unlisted" });
    rememberFact(deps, "a newer fact", { kind: "global" }, "U1");
    // the newest fact went in first, so n2 would now be a different line
    expect(listedFacts(deps)[1]).not.toBe(shown[1]);
    expect(resolveFact(deps, "n2", shown)).toEqual({ kind: "stale" });
  });

  test("a bare N or #N reads as a learning id, never a note number; quoted it is text", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n- the budget for 2024 is set\n- lunch is at noon\n" });
    const shown = listedFacts(deps);
    expect(resolveFact(deps, "2", shown)).toEqual({ kind: "id", id: 2 });
    expect(resolveFact(deps, "#2", shown)).toEqual({ kind: "id", id: 2 });
    expect(resolveFact(deps, '"2024"', shown)).toEqual({ kind: "one", fact: "the budget for 2024 is set" });
  });

  test("a fragment under three characters never resolves to one fact", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n- lunch is at noon\n" });
    expect(resolveFact(deps, "lu")).toEqual({ kind: "many", facts: ["lunch is at noon"], short: true });
  });

  test("a fragment that matches one line, in any case, is that line, channel notes included", () => {
    const deps = setup({ "memory/NOTES.md": notes, "memory/channels/C0TEAM00001.md": channel });
    expect(resolveFact(deps, "SHIPS on")).toEqual({ kind: "one", fact: "the team ships on Fridays" });
    expect(resolveFact(deps, "through the pod")).toEqual({ kind: "one", fact: "billing deploys go through the pod" });
  });

  test("a fragment that matches several lines lists them all", () => {
    const deps = setup({ "memory/NOTES.md": notes });
    expect(resolveFact(deps, "fridays")).toEqual({ kind: "many", facts: ["the team ships on Fridays", "lunch on Fridays is pizza"] });
  });

  test("a whole line wins over the longer lines it is part of", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n- lunch\n- lunch is at noon\n" });
    expect(resolveFact(deps, "lunch")).toEqual({ kind: "one", fact: "lunch" });
  });

  test("the same line in the notes and a channel note is one match", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n- billing deploys go through the pod\n", "memory/channels/C0TEAM00001.md": channel });
    expect(resolveFact(deps, "pod")).toEqual({ kind: "one", fact: "billing deploys go through the pod" });
  });

  test("a fragment typed through Slack matches the raw line", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n- docs: https://x.y/a?b=1&c=2\n" });
    expect(resolveFact(deps, "<https://x.y/a?b=1&amp;c=2>")).toEqual({ kind: "one", fact: "docs: https://x.y/a?b=1&c=2" });
  });

  test("no match, and nothing asked, are none", () => {
    const deps = setup({ "memory/NOTES.md": notes });
    expect(resolveFact(deps, "dinner")).toEqual({ kind: "none" });
    expect(resolveFact(deps, "  ")).toEqual({ kind: "none" });
  });
});

describe("forgetFact", () => {
  test("drops the line rememberFact wrote, as a new revision, and keeps the rest", () => {
    const deps = setup();
    rememberFact(deps, "the team ships on Fridays", { kind: "global" }, "U1");
    rememberFact(deps, "English only", { kind: "global" }, "U1");
    const r = forgetFact(deps, "the team ships on Fridays", { kind: "global" }, "U1");
    expect(r.ok).toBe(true);
    const notes = deps.store.load().notes;
    expect(notes).not.toContain("the team ships on Fridays");
    expect(notes).toContain("English only");
    expect(deps.revisions?.list().length).toBe(3);
    expect(deps.revisions?.list()[0]?.reason).toContain("forget:");
  });

  test("matches a multi-line fact the way rememberFact flattened it", () => {
    const deps = setup();
    rememberFact(deps, "line one\n\nline two", { kind: "global" }, "U1");
    forgetFact(deps, "line one\n\nline two", { kind: "global" }, "U1");
    expect(deps.store.load().notes).not.toContain("line one");
  });

  test("finds the line wherever a refine pass moved it, and leaves other facts alone", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n## Deploys\n- ships on Fridays\n- never on Mondays\n" });
    forgetFact(deps, "ships on Fridays", { kind: "global" }, "U1");
    expect(deps.store.files().get("memory/NOTES.md")).toBe("# Notes\n## Deploys\n- never on Mondays\n");
  });

  test("a fact that is not there is a no-op and records nothing", () => {
    const deps = setup();
    rememberFact(deps, "kept", { kind: "global" }, "U1");
    const before = deps.revisions?.list().length;
    expect(forgetFact(deps, "never taught", { kind: "global" }, "U1")).toEqual({ ok: true, warnings: [] });
    expect(forgetFact(deps, "kept as a longer line", { kind: "global" }, "U1").ok).toBe(true);
    expect(forgetFact(deps, "  ", { kind: "global" }, "U1").ok).toBe(true);
    expect(deps.revisions?.list().length).toBe(before);
    expect(deps.store.load().notes).toContain("kept");
  });

  test("the inbox heading goes with its last line, but not while it still has one", () => {
    const deps = setup();
    rememberFact(deps, "one", { kind: "global" }, "U1");
    rememberFact(deps, "two", { kind: "global" }, "U1");
    forgetFact(deps, "one", { kind: "global" }, "U1");
    expect(deps.store.load().notes).toContain(INBOX_HEADING);
    forgetFact(deps, "two", { kind: "global" }, "U1");
    expect(deps.store.load().notes).not.toContain(INBOX_HEADING);
  });

  test("a CRLF file is matched and comes back clean", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\r\n\r\n## Recently taught\r\n- one\r\n- two\r\n\r\n\r\n## Other\r\n- keep\r\n" });
    forgetFact(deps, "one", { kind: "global" }, "U1");
    forgetFact(deps, "two", { kind: "global" }, "U1");
    expect(deps.store.files().get("memory/NOTES.md")).toBe("# Notes\n\n## Other\n- keep\n");
  });

  test("a refused commit leaves the file as it was and records nothing", () => {
    // a file already over its max_bytes is a hard violation, whatever is removed
    const deps = setup({ "memory/NOTES.md": `# Notes\n- gone\n${"- filler line\n".repeat(900)}` });
    const before = deps.store.files().get("memory/NOTES.md");
    const r = forgetFact(deps, "gone", { kind: "global" }, "U1");
    expect(r.ok).toBe(false);
    expect(deps.store.files().get("memory/NOTES.md")).toBe(before);
    expect(deps.revisions?.list().length).toBe(0);
  });

  test("hasFact sees exactly what rememberFact wrote, and nothing looser", () => {
    const deps = setup();
    rememberFact(deps, "ships on Fridays", { kind: "global" }, "U1");
    expect(hasFact(deps, "  ships on Fridays ", { kind: "global" })).toBe(true);
    expect(hasFact(deps, "ships on", { kind: "global" })).toBe(false);
    expect(hasFact(deps, "", { kind: "global" })).toBe(false);
  });

  test("a person's file is removed when its last fact goes; later revisions survive", () => {
    const deps = setup();
    rememberFact(deps, "prefers short answers", { kind: "person", id: "U7" }, "U1");
    rememberFact(deps, "stays", { kind: "global" }, "U1");
    forgetFact(deps, "prefers short answers", { kind: "person", id: "U7" }, "U1");
    expect(deps.store.load().people.has("U7")).toBe(false);
    expect(deps.store.load().notes).toContain("stays");
  });
});

describe("rememberFact", () => {
  test("a fact lands under the inbox heading and is readable back", () => {
    const deps = setup();
    expect(rememberFact(deps, "the team ships on Fridays", { kind: "global" }, "U1").ok).toBe(true);
    const notes = deps.store.load().notes;
    expect(notes).toContain(INBOX_HEADING);
    expect(notes).toContain("the team ships on Fridays");
  });

  test("a person-scoped fact goes to their file and loads only for them", () => {
    const deps = setup();
    rememberFact(deps, "prefers short answers", { kind: "person", id: "U7" }, "U1");
    expect(deps.store.load().people.get("U7")).toContain("prefers short answers");
    expect(deps.store.load().notes).not.toContain("prefers short answers");
  });

  test("a channel-scoped fact goes to the channel's file", () => {
    const deps = setup();
    rememberFact(deps, "English only in here", { kind: "channel", id: "C3" }, "U1");
    expect(deps.store.load().channels.get("C3")).toContain("English only in here");
  });

  test("every fact is a revision, so a bad one can be undone", () => {
    const deps = setup();
    rememberFact(deps, "first", { kind: "global" }, "U1");
    rememberFact(deps, "second", { kind: "global" }, "U1");
    expect(deps.revisions?.list().length).toBe(2);
  });

  test("teaching is never refused for being over budget - it warns instead", () => {
    // the moment "remember this" can fail, people stop telling the bot things
    const deps = setup({ "memory/NOTES.md": `# Notes\n- ${"x".repeat(400)}\n` }, 50);
    const result = rememberFact(deps, "one more", { kind: "global" }, "U1");
    expect(result.ok).toBe(true);
    expect(result.ok && result.warnings.join()).toContain("always-on block");
    expect(deps.store.load().notes).toContain("one more");
  });

  test("nothing to remember is refused", () => {
    expect(rememberFact(setup(), "   ", { kind: "global" }, "U1").ok).toBe(false);
  });
});

describe("commitAdapter", () => {
  test("a proposal that fails the gate leaves the adapter untouched", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n- keep me\n" });
    const bad = new Map(deps.store.files());
    bad.set("memory/people/not-an-id.md", "x");
    const result = commitAdapter(deps, bad, { reason: "bad", actor: "U1" });

    expect(result.ok).toBe(false);
    // the live tree is exactly what it was - including the file the proposal added
    expect(deps.store.files().has("memory/people/not-an-id.md")).toBe(false);
    expect(deps.store.load().notes).toContain("keep me");
  });

  test("a refine pass may not rewrite the manifest that declares its own limits", () => {
    const deps = setup();
    const sneaky = new Map(deps.store.files());
    sneaky.set("adapter.yaml", MANIFEST.replace("max_bytes: 8000", "max_bytes: 99999999"));
    const result = commitAdapter(deps, sneaky, { reason: "x", actor: "U1", enforceFixed: true });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.violations.join()).toContain("adapter.yaml may not be changed");
  });

  test("a refine pass may not rewrite a fixed file either", () => {
    const deps = setup();
    const sneaky = new Map(deps.store.files());
    sneaky.set("README.md", "rewritten");
    expect(commitAdapter(deps, sneaky, { reason: "x", actor: "U1", enforceFixed: true }).ok).toBe(false);
  });

  test("a refine pass must come in under budget, unlike teaching", () => {
    const deps = setup({}, 20);
    const over = new Map(deps.store.files());
    over.set("memory/NOTES.md", `# Notes\n- ${"x".repeat(200)}\n`);
    expect(commitAdapter(deps, over, { reason: "x", actor: "U1", enforceBudget: true }).ok).toBe(false);
    expect(commitAdapter(deps, over, { reason: "x", actor: "U1", enforceBudget: false }).ok).toBe(true);
  });
});

describe("migrateLearnings", () => {
  test("every learning arrives, unsorted and unmerged", () => {
    const deps = setup();
    const result = migrateLearnings(deps, ["call them sistur", "call them sistur everywhere"], "U1");

    expect(result.ok).toBe(true);
    const notes = deps.store.load().notes;
    // the duplicate is deliberately carried over: merging is the refine pass's
    // job, done by something that can read them, not a heuristic in a migration
    expect(notes).toContain("call them sistur");
    expect(notes).toContain("call them sistur everywhere");
  });

  test("an empty list is a no-op", () => {
    expect(migrateLearnings(setup(), [], "U1").ok).toBe(true);
  });

  test("it empties the source once the commit has landed", () => {
    // two stores of memory means one of them is lying
    let cleared = false;
    migrateLearnings(setup(), ["a fact"], "U1", () => {
      cleared = true;
    });
    expect(cleared).toBe(true);
  });

  test("but never on a refusal - that would lose the only copy", () => {
    const deps = setup();
    let cleared = false;
    // a manifest that refuses the write: ADAPTER.md gone makes the gate fail
    const broken = { ...deps, store: { ...deps.store, write: () => { throw new Error("disk full"); } } };
    const result = migrateLearnings(broken, ["a fact"], "U1", () => {
      cleared = true;
    });
    expect(result.ok).toBe(false);
    expect(cleared).toBe(false);
  });
});

describe("createAdapterReader", () => {
  test("it reads the adapter", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n- a fact\n" });
    expect(createAdapterReader(deps.store).read()?.notes).toContain("a fact");
  });

  test("a manifest that stops parsing serves the LAST GOOD read, not nothing", () => {
    // the fallback used to be the old learnings table, which would restore the
    // pre-curation list and go staler every day while looking authoritative
    const deps = setup({ "memory/NOTES.md": "# Notes\n- a fact\n" });
    const errors: unknown[] = [];
    const reader = createAdapterReader(deps.store, (e) => errors.push(e));
    expect(reader.read()?.notes).toContain("a fact");

    const files = new Map(deps.store.files());
    files.set("adapter.yaml", "template: not a mapping at all\nexports: []");
    deps.store.write(files);

    expect(reader.read()?.notes).toContain("a fact");
    expect(errors.length).toBe(1);
  });

  test("with no adapter at all there is nothing to serve", () => {
    const deps = setup();
    deps.store.write(new Map());
    expect(createAdapterReader(deps.store).read()).toBeUndefined();
  });
});

describe("revertAdapter", () => {
  test("it restores a previous revision and records the restore", () => {
    const deps = setup();
    rememberFact(deps, "first fact", { kind: "global" }, "U1");
    const first = deps.revisions?.list()[0]?.id ?? 0;
    rememberFact(deps, "second fact", { kind: "global" }, "U1");
    expect(deps.store.load().notes).toContain("second fact");

    const result = revertAdapter(deps, first, "U1");
    expect(result.ok).toBe(true);
    expect(deps.store.load().notes).toContain("first fact");
    expect(deps.store.load().notes).not.toContain("second fact");
    expect(deps.revisions?.list()[0]?.reason).toContain(`revert to #${first}`);
  });

  test("reverting to a revision that does not exist says so", () => {
    expect(revertAdapter(setup(), 99, "U1").ok).toBe(false);
  });
});

describe("editAdapterFile", () => {
  test("a hand edit rewrites the file and is a revision of its own", () => {
    const deps = setup({ "memory/NOTES.md": "- old wording\n" });
    const result = editAdapterFile(deps, "memory/NOTES.md", "- new wording", "dashboard");
    expect(result.ok).toBe(true);
    expect(deps.store.load().notes).toContain("new wording");
    expect(deps.store.load().notes).not.toContain("old wording");
    expect(deps.revisions?.list()[0]?.reason).toBe("edit memory/NOTES.md by hand");
  });

  test("so a bad edit is one revert away", () => {
    const deps = setup({ "memory/NOTES.md": "- keep me\n" });
    rememberFact(deps, "anchor", { kind: "global" }, "U1");
    const before = deps.revisions?.list()[0]?.id ?? 0;
    editAdapterFile(deps, "memory/NOTES.md", "- oops", "dashboard");
    revertAdapter(deps, before, "U1");
    expect(deps.store.load().notes).toContain("keep me");
  });

  test("an unchanged save records nothing", () => {
    const deps = setup({ "memory/NOTES.md": "- same\n" });
    const count = deps.revisions?.list().length ?? 0;
    expect(editAdapterFile(deps, "memory/NOTES.md", "- same\n", "dashboard").ok).toBe(true);
    expect(deps.revisions?.list().length ?? 0).toBe(count);
  });

  test("an untouched file with no trailing newline is still an unchanged save", () => {
    const deps = setup({ "memory/NOTES.md": "- no newline" });
    const count = deps.revisions?.list().length ?? 0;
    expect(editAdapterFile(deps, "memory/NOTES.md", "- no newline", "dashboard").ok).toBe(true);
    expect(deps.revisions?.list().length ?? 0).toBe(count);
  });

  test("CRLF from a browser textarea is stored as LF", () => {
    const deps = setup();
    editAdapterFile(deps, "memory/NOTES.md", "- a\r\n- b", "dashboard");
    expect(deps.store.files().get("memory/NOTES.md")).toBe("- a\n- b");
  });

  test("a manifest edit is checked against its own new limits, so teaching keeps working", () => {
    const deps = setup({ "memory/NOTES.md": "- a note\n" });
    const narrowed = MANIFEST.replace(/    - path: memory\/NOTES\.md\n      format: \{max_bytes: 8000\}\n/, "");
    expect(narrowed).not.toBe(MANIFEST);
    const result = editAdapterFile(deps, "adapter.yaml", narrowed, "dashboard");
    expect(result.ok).toBe(false);
    expect(deps.store.files().get("adapter.yaml")).toBe(MANIFEST);
    expect(rememberFact(deps, "still teachable", { kind: "global" }, "U1").ok).toBe(true);
  });

  test("a save opened on stale text is refused, so a fact taught meanwhile survives", () => {
    const deps = setup({ "memory/NOTES.md": "- old\n" });
    rememberFact(deps, "taught while the page was open", { kind: "global" }, "U1");
    const result = editAdapterFile(deps, "memory/NOTES.md", "- old edited\n", "dashboard", "- old\n");
    expect(result.ok).toBe(false);
    expect(deps.store.load().notes).toContain("taught while the page was open");
    const fresh = deps.store.files().get("memory/NOTES.md") ?? "";
    expect(editAdapterFile(deps, "memory/NOTES.md", `${fresh}- more\n`, "dashboard", fresh).ok).toBe(true);
  });

  test("a new file with an empty base is refused when the path already exists", () => {
    const deps = setup({ "memory/people/U7.md": "- here\n" });
    expect(editAdapterFile(deps, "memory/people/U7.md", "- clobber", "dashboard", "").ok).toBe(false);
    expect(deps.store.files().get("memory/people/U7.md")).toBe("- here\n");
  });

  test("a path differing from an existing one only in case is refused", () => {
    const deps = setup({ "memory/people/U7.md": "- here\n" });
    expect(editAdapterFile(deps, "memory/people/u7.md", "- other", "dashboard").ok).toBe(false);
    expect(editAdapterFile(deps, "memory/People/U8.md", "- other", "dashboard").ok).toBe(false);
    expect(editAdapterFile(deps, "memory/people/U8.md", "- fine", "dashboard").ok).toBe(true);
  });

  test("a base sent with CRLF line ends still matches the LF text stored", () => {
    const deps = setup({ "memory/NOTES.md": "- a\n- b\n" });
    expect(editAdapterFile(deps, "memory/NOTES.md", "- a\n", "dashboard", "- a\r\n- b\r\n").ok).toBe(true);
  });

  test("a file stored with CRLF line ends can still be saved against its own base", () => {
    const deps = setup({ "memory/NOTES.md": "- a\r\n- b\r\n" });
    const stored = deps.store.files().get("memory/NOTES.md") ?? "";
    expect(editAdapterFile(deps, "memory/NOTES.md", "- a\n- c\n", "dashboard", stored).ok).toBe(true);
    expect(deps.store.files().get("memory/NOTES.md")).toBe("- a\n- c\n");
  });

  test("an existing case clash can be removed by blanking the exact path", () => {
    const deps = setup({ "memory/people/U7.md": "- seven\n" });
    const clashed = new Map(deps.store.files());
    clashed.set("memory/People/U8.md", "- eight\n");
    deps.store.write(clashed);
    expect(editAdapterFile(deps, "memory/People/U8.md", "", "dashboard").ok).toBe(true);
    expect(deps.store.files().has("memory/People/U8.md")).toBe(false);
    expect(editAdapterFile(deps, "memory/People/U9.md", "- new", "dashboard").ok).toBe(false);
  });

  test("a live manifest that stopped parsing can still be repaired by a hand edit", () => {
    const deps = setup();
    const broken = new Map(deps.store.files());
    broken.set("adapter.yaml", "template: [unclosed");
    try {
      deps.store.write(broken);
    } catch {
      /* the store may refuse to load it back; the row is what matters */
    }
    expect(() => deps.store.load()).toThrow();
    expect(editAdapterFile(deps, "adapter.yaml", MANIFEST, "dashboard").ok).toBe(true);
    expect(deps.store.load().manifest.name).toBe("Memory");
  });

  test("a manifest edit that widens its limits is taken, and the new path can then be written", () => {
    const deps = setup();
    const widened = MANIFEST.replace("  fixed:", "    - path: extra/*.md\n      format: {max_bytes: 8000}\n  fixed:");
    expect(editAdapterFile(deps, "adapter.yaml", widened, "dashboard").ok).toBe(true);
    expect(editAdapterFile(deps, "extra/a.md", "- hi", "dashboard").ok).toBe(true);
  });

  test("a revert across a manifest change is checked against the revision's own manifest", () => {
    const deps = setup();
    rememberFact(deps, "anchor", { kind: "global" }, "U1");
    const before = deps.revisions?.list()[0]?.id ?? 0;
    const widened = MANIFEST.replace("  fixed:", "    - path: extra/*.md\n      format: {max_bytes: 8000}\n  fixed:");
    editAdapterFile(deps, "adapter.yaml", widened, "dashboard");
    editAdapterFile(deps, "extra/a.md", "- hi", "dashboard");
    const after = deps.revisions?.list()[0]?.id ?? 0;

    expect(revertAdapter(deps, before, "U1").ok).toBe(true);
    expect(deps.store.files().has("extra/a.md")).toBe(false);
    expect(revertAdapter(deps, after, "U1").ok).toBe(true);
    expect(deps.store.files().get("extra/a.md")).toBe("- hi");
  });

  test("a new scoped file can be created, and blanking it removes it", () => {
    const deps = setup();
    expect(editAdapterFile(deps, "memory/people/U7.md", "- likes tea", "dashboard").ok).toBe(true);
    expect(deps.store.load().people.has("U7")).toBe(true);
    expect(editAdapterFile(deps, "memory/people/U7.md", "  ", "dashboard").ok).toBe(true);
    expect(deps.store.load().people.has("U7")).toBe(false);
  });

  test("it still goes through the gate", () => {
    const deps = setup({ "memory/NOTES.md": "- fine\n" });
    const result = editAdapterFile(deps, "memory/NOTES.md", "x".repeat(9000), "dashboard");
    expect(result.ok).toBe(false);
    expect(deps.store.load().notes).toContain("fine");
  });

  test("over the always-on budget it warns instead of refusing, like teaching", () => {
    const deps = setup({}, 50);
    const result = editAdapterFile(deps, "memory/NOTES.md", `- ${"a".repeat(200)}`, "dashboard");
    expect(result.ok).toBe(true);
    expect(result.ok && result.warnings.length).toBeGreaterThan(0);
  });

  test("paths outside the adapter, the manifest's removal and a missing file are refused", () => {
    const deps = setup();
    expect(editAdapterFile(deps, "../escape.md", "x", "dashboard").ok).toBe(false);
    expect(editAdapterFile(deps, "/etc/passwd", "x", "dashboard").ok).toBe(false);
    expect(editAdapterFile(deps, "memory//NOTES.md", "x", "dashboard").ok).toBe(false);
    expect(editAdapterFile(deps, "memory/./NOTES.md", "x", "dashboard").ok).toBe(false);
    expect(editAdapterFile(deps, "memory\\NOTES.md", "x", "dashboard").ok).toBe(false);
    expect(editAdapterFile(deps, "adapter.yaml", "", "dashboard").ok).toBe(false);
    expect(editAdapterFile(deps, "memory/people/nobody.md", "", "dashboard").ok).toBe(false);
    expect(deps.store.files().has("adapter.yaml")).toBe(true);
  });
});

describe("adapterStatus", () => {
  test("it reports what memory costs every turn", () => {
    const deps = setup({ "memory/people/U9.md": "- a note" });
    const status = adapterStatus(deps);
    expect(status).toContain("always-on");
    expect(status).toContain("1 people");
  });

  test("over budget, it says what to do about it", () => {
    const deps = setup({ "memory/NOTES.md": `# Notes\n- ${"x".repeat(200)}\n` }, 20);
    expect(adapterStatus(deps)).toContain("adapter refine");
  });
});

describe("the staging copy", () => {
  test("a refine pass edits a copy, never the live adapter", () => {
    const deps = setup({ "memory/NOTES.md": "# Notes\n- live\n" });
    const staged = deps.store.stage();
    writeFileSync(join(staged, "memory/NOTES.md"), "# Notes\n- edited\n");

    // nothing has reached the live tree yet
    expect(deps.store.load().notes).toContain("live");

    const result = commitAdapter(deps, deps.store.collect(staged), { reason: "refine", actor: "U1" });
    expect(result.ok).toBe(true);
    expect(deps.store.load().notes).toContain("edited");
    deps.store.discard(staged);
  });
});
