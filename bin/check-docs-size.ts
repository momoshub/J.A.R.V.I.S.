// Size gate for the hand-written docs: AGENTS.md is the short index every session loads in full, the detail lives in docs/agents/*.md,
// and README.md, ARCHITECTURE.md and INVARIANTS.md stay short (the reference parts are generated: docs/reference/, bin/gen-reference.ts).
// Run by CI (`bun run check:docs`, part of the required `checks` job) and by hand. Exit 0 ok, 1 a cap is broken.
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";

/** AGENTS.md is loaded whole by every session: 20 KB is about 5k tokens, a little over the 16 KB the index is written to, so a few lines of drift pass and a pasted-back guide does not. */
export const AGENTS_MD_MAX_BYTES = 20 * 1024;
/** One guide is read on demand when its area is touched: 60 KB is about 15k tokens, big enough for a busy area, small enough to read whole. Past it, split the guide by area. */
export const GUIDE_MAX_BYTES = 60 * 1024;
/** A single line of AGENTS.md: an index line is a sentence or a table row, a 2000-character line is a guide entry pasted back in. */
export const AGENTS_MD_MAX_LINE_CHARS = 2000;

/** The top-level hand-written docs and their caps: a short README, a short map, a short list of rules. Reference material is generated (docs/reference/), never pasted back here. */
export const TOP_DOC_MAX_BYTES: Readonly<Record<string, number>> = {
  "README.md": 24 * 1024,
  "ARCHITECTURE.md": 12 * 1024,
  "INVARIANTS.md": 12 * 1024,
};

/** The generated feature list: 24 KB is about 6k tokens, so a turn whose grep found nothing can still read it whole. */
export const FEATURES_MD_MAX_BYTES = 24 * 1024;

const MOVE_HINT = "move the text into a guide under docs/agents/ and keep only a pointer in AGENTS.md";

export type DocsSizeInput = {
  readonly agentsMd: string;
  readonly guides: readonly { readonly name: string; readonly bytes: number }[];
  /** What `CLAUDE.md` is: the link target if it is a symlink, `undefined` when it is a regular file or missing. */
  readonly claudeMdLinkTarget: string | undefined;
  /** The sizes of the files in TOP_DOC_MAX_BYTES that exist (a missing one is not measured). */
  readonly topDocs?: readonly { readonly name: string; readonly bytes: number }[];
  /** The size of docs/reference/features.md; absent when there is none. */
  readonly featuresBytes?: number;
};

const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`;

/** Every broken cap as one message each (empty: all fine). Pure: no file is read here. */
export const checkDocsSize = (input: DocsSizeInput): readonly string[] => {
  const problems: string[] = [];
  const agentsBytes = Buffer.byteLength(input.agentsMd, "utf8");
  if (agentsBytes > AGENTS_MD_MAX_BYTES)
    problems.push(`AGENTS.md is ${agentsBytes} bytes (${kb(agentsBytes)}), over the cap of ${AGENTS_MD_MAX_BYTES} bytes (${kb(AGENTS_MD_MAX_BYTES)}): ${MOVE_HINT}.`);
  input.agentsMd.split("\n").forEach((line, i) => {
    if (line.length > AGENTS_MD_MAX_LINE_CHARS)
      problems.push(`AGENTS.md line ${i + 1} is ${line.length} characters, over the cap of ${AGENTS_MD_MAX_LINE_CHARS} per line: ${MOVE_HINT}.`);
  });
  for (const g of input.guides) {
    if (g.bytes > GUIDE_MAX_BYTES)
      problems.push(`docs/agents/${g.name} is ${g.bytes} bytes (${kb(g.bytes)}), over the cap of ${GUIDE_MAX_BYTES} bytes (${kb(GUIDE_MAX_BYTES)}): split it into two guides by area and move text out of it.`);
  }
  for (const d of input.topDocs ?? []) {
    const cap = TOP_DOC_MAX_BYTES[d.name];
    if (cap !== undefined && d.bytes > cap)
      problems.push(`${d.name} is ${d.bytes} bytes (${kb(d.bytes)}), over the cap of ${cap} bytes (${kb(cap)}): link the generated reference (docs/reference/) or the area's guide under docs/agents/ instead of restating it.`);
  }
  if (input.featuresBytes !== undefined && input.featuresBytes > FEATURES_MD_MAX_BYTES)
    problems.push(`docs/reference/features.md is ${input.featuresBytes} bytes (${kb(input.featuresBytes)}), over the cap of ${FEATURES_MD_MAX_BYTES} bytes (${kb(FEATURES_MD_MAX_BYTES)}): split the page by area (bin/gen-reference.ts), do not raise the cap.`);
  if (input.claudeMdLinkTarget !== "AGENTS.md")
    problems.push(
      input.claudeMdLinkTarget === undefined
        ? "CLAUDE.md is not a symlink to AGENTS.md (it is missing or a regular file): restore it with `ln -sf AGENTS.md CLAUDE.md` and edit AGENTS.md, never a copy."
        : `CLAUDE.md points to ${input.claudeMdLinkTarget}, not AGENTS.md: restore it with \`ln -sf AGENTS.md CLAUDE.md\`.`,
    );
  return problems;
};

/** Read the three inputs from a checkout. A missing guides folder or CLAUDE.md reads as none, so the gate reports it instead of throwing; a missing AGENTS.md throws (CI fails either way). */
export const readDocsSizeInput = (root: string): DocsSizeInput => {
  const agentsPath = join(root, "AGENTS.md");
  const guidesDir = join(root, "docs", "agents");
  const guideNames = (() => {
    try {
      return readdirSync(guidesDir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      // no guides folder: nothing to measure, and AGENTS.md alone is still checked
      return [];
    }
  })();
  const link = (() => {
    try {
      return lstatSync(join(root, "CLAUDE.md")).isSymbolicLink() ? readlinkSync(join(root, "CLAUDE.md")) : undefined;
    } catch {
      // CLAUDE.md missing: reported as "not a symlink"
      return undefined;
    }
  })();
  const featuresBytes = (() => {
    try {
      return readFileSync(join(root, "docs", "reference", "features.md")).byteLength;
    } catch {
      // not there: nothing to measure (gen-reference --check reports a missing page)
      return undefined;
    }
  })();
  return {
    ...(featuresBytes === undefined ? {} : { featuresBytes }),
    agentsMd: readFileSync(agentsPath, "utf8"),
    guides: guideNames.map((name) => ({ name, bytes: readFileSync(join(guidesDir, name)).byteLength })),
    claudeMdLinkTarget: link,
    topDocs: Object.keys(TOP_DOC_MAX_BYTES).flatMap((name) => {
      try {
        return [{ name, bytes: readFileSync(join(root, name)).byteLength }];
      } catch {
        // not there: nothing to measure
        return [];
      }
    }),
  };
};

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const problems = checkDocsSize(readDocsSizeInput(root));
  if (problems.length > 0) {
    for (const p of problems) console.error(`check-docs-size: ${p}`);
    process.exit(1);
  }
  console.log("check-docs-size: ok");
}
