// @feature model catalog | a model alias such as opus moves to the newest model of its family by itself, after a trial run | more: docs/agents/model-catalog.md | off: on by default; MODEL_CATALOG=off pins it | find: latest model, upgrade, version, sonnet, haiku, price
/**
 * The model catalog's rules (pure): which model id an alias (`opus`) means today, read from public documentation text
 * instead of from a list in this code, so a new model release needs no code change.
 *
 * The text is UNTRUSTED. Nothing of it is kept but ids of one strict shape and bounded numbers, and an id is only a
 * candidate: the application layer runs it once through the CLI before anything uses it.
 */
import type { ModelPrice, PriceTable } from "./workerUsage.ts";

/** The family aliases the claude CLI itself takes, each with the variable that tells it (and its subagents) which id the alias is. */
export const ALIAS_ENV: Readonly<Record<string, string>> = {
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
};
/** Families whose alias variable was filled in by the bot, comma separated, so an inherited one is never taken for the operator's own pin. */
export const ALIAS_MARKER_ENV = "BOT_MODEL_DEFAULTS";

/** family -> model id. */
export type ModelDefaults = Readonly<Record<string, string>>;

export type ParsedModel = { readonly id: string; readonly family: string; readonly major: number; readonly minor: number; readonly date?: string };

const SHAPE = "claude-([a-z]{3,12})-(\\d{1,2})(?:-(\\d{1,2}))?(?:-(\\d{8}))?";
const EXACT = new RegExp(`^${SHAPE}$`);
// Bounded on both sides: no provider prefix (`global.anthropic.claude-...`), path, `@date`, `-v1:0` or `-preview` tail.
const IN_TEXT = new RegExp(`(?<![\\w./:@-])${SHAPE}(?![\\w@:-]|\\.\\w)`, "g");

const fromMatch = (m: RegExpMatchArray): ParsedModel => ({
  id: m[0],
  family: m[1]!,
  major: Number(m[2]),
  minor: Number(m[3] ?? 0),
  ...(m[4] ? { date: m[4] } : {}),
});

export const parseModelId = (id: string): ParsedModel | undefined => {
  const m = id.match(EXACT);
  return m ? fromMatch(m) : undefined;
};

/** Version order inside one family. A dated id and the dateless one of the same version are the same model: 0. */
export const compareVersions = (a: ParsedModel, b: ParsedModel): number => a.major - b.major || a.minor - b.minor;

/** Is `id` a newer version of the same family than `than`? False when either is not an id of ours. */
export const isNewerModel = (id: string, than: string): boolean => {
  const a = parseModelId(id);
  const b = parseModelId(than);
  return !!a && !!b && a.family === b.family && compareVersions(a, b) > 0;
};

/** The id the CLI says it ran (`modelUsage`) is the one asked for, a date suffix aside. */
export const namesModel = (ran: string, asked: string): boolean => ran === asked || (ran.startsWith(`${asked}-`) && /^\d{8}$/.test(ran.slice(asked.length + 1)));

/** `modelUsage` marks a 1M-context run as `<id>[1m]`; the id is what comes before it. */
export const withoutTag = (ran: string): string => ran.replace(/\[[^\]]*\]$/, "");

/** Families taken from one page, and candidates kept per family: a hostile page cannot order hundreds of probes. */
export const MAX_FAMILIES = 8;
export const MAX_CANDIDATES = 2;

/** Every family the page names, each with its newest ids first. The CLI's own alias families come first. */
export const parseModelIds = (text: string): Map<string, string[]> => {
  const byFamily = new Map<string, ParsedModel[]>();
  for (const m of text.matchAll(IN_TEXT)) {
    const p = fromMatch(m);
    const list = byFamily.get(p.family) ?? [];
    const same = list.findIndex((x) => compareVersions(x, p) === 0);
    // The dateless spelling wins: it is the id the API documents for current models.
    if (same === -1) list.push(p);
    else if (list[same]!.date && !p.date) list[same] = p;
    byFamily.set(p.family, list);
  }
  const rank = (f: string): number => (f in ALIAS_ENV ? 0 : 1);
  return new Map(
    [...byFamily]
      .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
      .slice(0, MAX_FAMILIES)
      .map(([f, list]) => [f, list.sort((a, b) => compareVersions(b, a)).slice(0, MAX_CANDIDATES).map((p) => p.id)]),
  );
};

const cellsOf = (line: string): string[] | undefined => {
  const t = line.trim();
  return t.startsWith("|") && t.endsWith("|") ? t.slice(1, -1).split("|").map((c) => c.trim()) : undefined;
};

/** `$0.20 / MTok<sup>2</sup>` or `$8 USD / MTok`; anything else, zero or an absurd figure is no price. */
const dollars = (cell: string | undefined): number | undefined => {
  const m = cell?.match(/^\$(\d{1,4}(?:\.\d{1,4})?)(?: USD)? \/ MTok(?:<sup>\d{1,2}<\/sup>)?$/);
  const n = m ? Number(m[1]) : 0;
  return n > 0 && n <= 1000 ? n : undefined;
};

/** `Claude Opus 5.6` -> `claude-opus-5-6`. A linked note (`([retired](...))`) is dropped; any other tail (a prompt-length tier) is not this model's one price. */
const idOfName = (cell: string): string | undefined => {
  const m = cell.match(/^Claude ([A-Z][a-z]{2,11}) (\d{1,2})(?:\.(\d{1,2}))?(?: \(\[[^|]*\))?$/);
  return m ? `claude-${m[1]!.toLowerCase()}-${m[2]}${m[3] ? `-${m[3]}` : ""}` : undefined;
};

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;

const tableRows = (lines: readonly string[], from: number): string[][] => {
  const rows: string[][] = [];
  for (let i = from; i < lines.length; i++) {
    const cells = cellsOf(lines[i]!);
    if (!cells) break;
    if (!cells.every((c) => /^:?-+:?$/.test(c))) rows.push(cells);
  }
  return rows;
};

const header = (...names: string[]) => (line: string): boolean => cellsOf(line)?.join("|").toLowerCase() === names.join("|");
const isBase = header("model", "base input tokens", "5m cache writes", "1h cache writes", "cache hits and refreshes", "output tokens");
const isFast = header("model", "input", "output");

/** Rows by model id; a name that appears twice has no single price, so it is left out. */
const uniqueRows = (rows: readonly string[][]): Map<string, string[]> => {
  const seen = new Map<string, string[] | undefined>();
  for (const r of rows) {
    const id = idOfName(r[0] ?? "");
    if (id) seen.set(id, seen.has(id) ? undefined : r);
  }
  return new Map([...seen].filter((e): e is [string, string[]] => e[1] !== undefined));
};

/**
 * List prices from the pricing page: its base table, and the fast-mode table as a multiple of it. A row is kept only when
 * every figure parses and the cache writes are the 1.25x / 2x `priceOf` derives, so a page that changed shape gives no
 * price rather than a wrong one.
 */
export const parsePrices = (text: string): PriceTable => {
  const lines = text.split(/\r?\n/);
  const models: Record<string, ModelPrice> = {};
  const fast: Record<string, number> = {};
  const bases = lines.flatMap((l, i) => (isBase(l) ? [i] : []));
  if (bases.length !== 1) return { models, fast };
  for (const [id, r] of uniqueRows(tableRows(lines, bases[0]! + 1))) {
    const [input, w5m, w1h, cacheRead, output] = r.slice(1).map(dollars);
    if (r.length !== 6 || !input || !w5m || !w1h || !cacheRead || !output) continue;
    if (!near(w5m, input * 1.25) || !near(w1h, input * 2) || cacheRead > input || output < input) continue;
    models[id] = { input, output, cacheRead };
  }
  const heading = lines.findIndex((l) => /^#{2,4} Fast mode pricing\s*$/i.test(l));
  const end = heading === -1 ? -1 : lines.findIndex((l, i) => i > heading && /^#{1,4} /.test(l));
  const at = heading === -1 ? -1 : lines.findIndex((l, i) => i > heading && (end === -1 || i < end) && isFast(l));
  if (at !== -1) {
    for (const [id, r] of uniqueRows(tableRows(lines, at + 1))) {
      const [input, output] = r.slice(1).map(dollars);
      const base = models[id];
      if (r.length !== 3 || !base || !input || !output) continue;
      const times = input / base.input;
      if (times >= 1 && times <= 20 && near(times, output / base.output)) fast[id] = times;
    }
  }
  return { models, fast };
};

/**
 * The one resolver. A family alias (any case, a `[1m]` tag kept) becomes the id `defaults` holds for it; a full id, an
 * alias nobody has an id for and anything else come back as they are.
 */
export const resolveModel = (model: string, defaults: ModelDefaults): string => {
  const m = model.trim().match(/^([A-Za-z]{3,12})(\[[^\]]*\])?$/);
  const family = m?.[1]?.toLowerCase();
  return family && Object.hasOwn(defaults, family) ? `${defaults[family]}${m?.[2] ?? ""}` : model;
};

/**
 * For a place the CLI itself reads (`CLAUDE_CODE_SUBAGENT_MODEL`, an agent's `model`): an alias it knows stays, because the
 * variables of `aliasEnv` already say which id it is, and a run that falls back to another id then takes its subagents along.
 */
export const modelForCli = (model: string, defaults: ModelDefaults): string => (Object.hasOwn(ALIAS_ENV, familyOf(model) ?? "") ? model : resolveModel(model, defaults));

/** The family a bare alias names, or undefined for a full id. */
export const familyOf = (model: string): string | undefined => model.trim().match(/^([A-Za-z]{3,12})(?:\[[^\]]*\])?$/)?.[1]?.toLowerCase();

/** The operator's own `ANTHROPIC_DEFAULT_*_MODEL` values: they beat the catalog. One the bot injected into a process that started this one is not theirs. */
export const operatorDefaults = (env: Readonly<Record<string, string | undefined>>): ModelDefaults => {
  const injected = new Set((env[ALIAS_MARKER_ENV] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  return Object.fromEntries(
    Object.entries(ALIAS_ENV).flatMap(([family, name]) => {
      const v = env[name]?.trim();
      return v && !injected.has(family) ? [[family, v]] : [];
    }),
  );
};

/** What a CLI process needs so its own alias handling (subagents, `model: opus` in an agent or a skill) agrees with `resolveModel`. Undefined removes an inherited value. */
export const aliasEnv = (defaults: ModelDefaults, operator: ModelDefaults): Record<string, string | undefined> => {
  const ours = Object.keys(ALIAS_ENV).filter((f) => Object.hasOwn(defaults, f) && !Object.hasOwn(operator, f));
  return {
    ...Object.fromEntries(Object.entries(ALIAS_ENV).map(([family, name]) => [name, defaults[family]])),
    [ALIAS_MARKER_ENV]: ours.length ? ours.join(",") : undefined,
  };
};

/** The DM the owner gets when a family moves. */
export const movedMessage = (family: string, from: string | undefined, to: string, prefix: string): string =>
  from
    ? `Model update: \`${family}\` moved from \`${from}\` to \`${to}\`. New turns and workers use it now. To undo it: \`${prefix} model rollback ${family}\`.`
    : `Model update: new model family \`${family}\`, \`${to}\`. Nothing uses it until a model setting names it.`;
