/**
 * A dependency-free import scan for the ports-rule test (`tests/application/portsRule.test.ts`): the modules a source
 * file imports and the names it takes, read with comments blanked out and over the whole text, so a multi-line import
 * counts and a commented-out one does not.
 */
/** The source with every comment replaced by spaces (strings and template literals kept as they are), so positions hold. */
export const blankComments = (src: string): string => {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      out += " ".repeat(stop - i);
      i = stop;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
};

export type FoundImport = { specifier: string; names: string[] } | { dynamic: string };

/** Every module a source file imports, with the names it takes, and every import()/require() argument that is not a literal. */
export const importsOf = (src: string): FoundImport[] => {
  const text = blankComments(src);
  const found: FoundImport[] = [];
  // import ... from "x" / export ... from "x" (any clause, over several lines); a clause holds no quote or semicolon
  for (const m of text.matchAll(/(?<![\w$.])(import|export)(\s+type)?\s+([^;"'`]*?)\s*from\s*(["'])([^"'\n]+)\4/g)) {
    const clause = m[3]!.trim();
    const names: string[] = [];
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces) {
      for (const part of braces[1]!.split(",")) {
        const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
        if (name) names.push(name);
      }
    }
    const outside = clause.replace(/\{[^}]*\}/, "").replace(/^type\s+/, "").trim();
    if (/\*/.test(outside)) names.push("*");
    const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(outside);
    if (def) names.push("default");
    found.push({ specifier: m[5]!, names: names.length > 0 ? names : ["*"] });
  }
  // side-effect import "x"
  for (const m of text.matchAll(/(?<![\w$.])import\s*(["'])([^"'\n]+)\1/g)) found.push({ specifier: m[2]!, names: ["*"] });
  // import("x"), require("x"), import.meta.require("x") and module.require("x"): a plain literal is an import of the
  // whole module; anything else cannot be checked
  for (const m of text.matchAll(/(?<![\w$.])(?:(?:import\.meta|module)\.(?=require))?(import|require)\s*\(\s*([^)]*?)\s*\)/g)) {
    const literal = /^(["'])([^"'\n]+)\1$/.exec(m[2]!);
    found.push(literal ? { specifier: literal[2]!, names: ["*"] } : { dynamic: `${m[1]}(${m[2]})` });
  }
  return found;
};
