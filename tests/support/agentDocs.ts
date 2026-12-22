import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** `AGENTS.md` (the index) and every guide under `docs/agents/` as one text: a doc test asks "is this said in the agent docs", not "in which file". */
export const readAgentDocs = (root = join(import.meta.dir, "..", "..")): string => {
  const dir = join(root, "docs", "agents");
  const guides = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  return [readFileSync(join(root, "AGENTS.md"), "utf8"), ...guides.map((f) => readFileSync(join(dir, f), "utf8"))].join("\n");
};
