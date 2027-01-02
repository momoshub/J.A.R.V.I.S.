/**
 * The model catalog: which id each model family's alias (`opus`) means, kept current without a code change.
 *
 * A refresh asks the claude CLI what its own aliases mean (once per CLI version: the floor the catalog never goes below),
 * reads the public model pages, and adopts a newer id only after one run through the CLI really ran on it. Whatever
 * fails - the page, its shape, the run - the last good id stays. Ids only ever move forward; going back is a person's
 * `model rollback`.
 */
import {
  ALIAS_ENV,
  aliasEnv,
  familyOf,
  isNewerModel,
  movedMessage,
  namesModel,
  parseModelId,
  parseModelIds,
  parsePrices,
  modelForCli,
  resolveModel,
  withoutTag,
  type ModelDefaults,
} from "../domain/modelCatalog.ts";
import { mergePrices, OFFLINE_PRICES, type PriceTable } from "../domain/workerUsage.ts";
import type { KnownModels } from "../domain/taskTuning.ts";
import { logAndIgnore } from "./ignoredError.ts";

export type CatalogRow = { readonly family: string; readonly id: string; readonly previous?: string; readonly blocked?: string; readonly adoptedAt: number };
export type CatalogState = { readonly triedAt: number; readonly okAt: number; readonly error: string; readonly cliVersion: string };

export type ModelCatalogStore = {
  rows: () => CatalogRow[];
  /** Record `id` for the family if it is newer than what is there. Undefined: nothing changed. No `from`: the family's first row. */
  adopt: (family: string, id: string, at: number) => { readonly from?: string } | undefined;
  /** Back to the previous id, refusing the current one from now on. Undefined: there is no previous one. */
  rollback: (family: string, at: number) => { readonly from: string; readonly to: string } | undefined;
  unblock: (family: string) => void;
  prices: () => PriceTable;
  savePrices: (table: PriceTable, at: number) => void;
  state: () => CatalogState;
  saveState: (s: CatalogState) => void;
};

export type ModelCatalogDeps = {
  /** `MODEL_CATALOG`; off: nothing is fetched, run or resolved. */
  readonly enabled: boolean;
  readonly refreshMs: number;
  readonly clock: () => number;
  readonly store: ModelCatalogStore;
  /** The public pages' text. Untrusted. */
  readonly source: { readonly models: () => Promise<string>; readonly prices: () => Promise<string> };
  /** One tiny run through the CLI on `model` (an id, or an alias as the CLI itself reads it): the id it ran on. Throws when it did not run. */
  readonly probe: (model: string) => Promise<string>;
  readonly cliVersion: () => Promise<string>;
  /** The operator's own `ANTHROPIC_DEFAULT_*_MODEL`: these families are theirs, the catalog leaves them alone. */
  readonly operator: ModelDefaults;
  readonly tellOwner: (text: string) => Promise<unknown>;
  readonly prefix: string;
  readonly log: (line: string) => void;
};

/** A source that failed is asked again this soon, instead of a whole interval later. */
export const SOURCE_RETRY_MS = 60 * 60_000;
/** Runs one refresh may spend on ids it has not adopted. */
export const MAX_PROBES = 6;

const SOURCE_ERROR = "source: ";
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);

export type ModelMove = { readonly family: string; readonly from?: string; readonly to: string };
export type RefreshResult = { readonly moves: readonly ModelMove[]; readonly error: string };

/** What a refused run may be run on instead: a model and the alias variables that go with it. */
export type ModelFallback = { readonly model: string; readonly env: Readonly<Record<string, string | undefined>> };

export const createModelCatalog = (deps: ModelCatalogDeps) => {
  const { store, clock, operator } = deps;
  const rows = (): CatalogRow[] => (deps.enabled ? store.rows() : []);
  const defaults = (): ModelDefaults => ({ ...Object.fromEntries(rows().map((r) => [r.family, r.id])), ...operator });
  const isOperators = (family: string): boolean => Object.hasOwn(operator, family);

  /** The CLI version last asked about its aliases, whether or not all of them answered. */
  let askedVersion = "";

  /** Ask the CLI what its aliases mean. Returns the errors; a move it finds needs no probe, the CLI just ran on it. */
  const askCli = async (moves: ModelMove[]): Promise<string[]> => {
    const errors: string[] = [];
    for (const family of Object.keys(ALIAS_ENV).filter((f) => !isOperators(f))) {
      try {
        const ran = withoutTag(await deps.probe(family));
        if (parseModelId(ran)?.family !== family) throw new Error(`ran on ${ran.slice(0, 60) || "no named model"}`);
        const done = store.adopt(family, ran, clock());
        if (done?.from) moves.push({ family, from: done.from, to: ran });
      } catch (e) {
        errors.push(`alias ${family}: ${why(e)}`);
      }
    }
    return errors;
  };

  const adoptFromSource = async (moves: ModelMove[]): Promise<string[]> => {
    const errors: string[] = [];
    const found = parseModelIds(await deps.source.models());
    if (found.size === 0) throw new Error("the model page named no model id");
    let left = MAX_PROBES;
    for (const [family, ids] of found) {
      if (isOperators(family)) continue;
      const row = store.rows().find((r) => r.family === family);
      // The CLI takes this alias but has not said what it means yet: adopting now could be a step back.
      if (!row && family in ALIAS_ENV) continue;
      for (const id of ids) {
        if (row && (!isNewerModel(id, row.id) || (row.blocked && !isNewerModel(id, row.blocked)))) continue;
        if (left-- <= 0) return [...errors, "too many new ids at once, the rest wait for the next refresh"];
        try {
          const ran = withoutTag(await deps.probe(id));
          if (!namesModel(ran, id)) throw new Error(`ran on ${ran.slice(0, 60) || "no named model"}`);
          const done = store.adopt(family, id, clock());
          if (done) moves.push({ family, ...(done.from ? { from: done.from } : {}), to: id });
          break;
        } catch (e) {
          errors.push(`${id} not adopted: ${why(e)}`);
        }
      }
    }
    return errors;
  };

  const run = async (): Promise<RefreshResult> => {
    const before = store.state();
    const errors: string[] = [];
    const moves: ModelMove[] = [];
    // First, so a crash half way does not start the whole refresh again on every tick.
    store.saveState({ ...before, triedAt: clock() });
    let { cliVersion, okAt } = before;
    const version = await deps.cliVersion().catch((e: unknown) => {
      errors.push(`claude --version: ${why(e)}`);
      return "";
    });
    if (version && version !== cliVersion) {
      askedVersion = version;
      const failed = await askCli(moves);
      errors.push(...failed);
      if (failed.length === 0) cliVersion = version;
    }
    try {
      errors.push(...(await adoptFromSource(moves)));
      okAt = clock();
    } catch (e) {
      errors.unshift(`${SOURCE_ERROR}${why(e)}`);
    }
    try {
      const table = parsePrices(await deps.source.prices());
      if (Object.keys(table.models).length === 0) throw new Error("the pricing page had no price table I can read");
      store.savePrices(table, clock());
    } catch (e) {
      errors.push(`prices: ${why(e)}`);
    }
    const error = errors.join("; ").slice(0, 1000);
    store.saveState({ triedAt: clock(), okAt, error, cliVersion });
    if (error) deps.log(error);
    for (const m of moves) {
      const text = movedMessage(m.family, m.from, m.to, deps.prefix);
      deps.log(text);
      await deps.tellOwner(text).catch(logAndIgnore("model update DM"));
    }
    return { moves, error };
  };

  let running: Promise<RefreshResult> | undefined;
  /** One refresh at a time; a second caller gets the running one's result. */
  const refresh = (): Promise<RefreshResult> => {
    if (!deps.enabled) return Promise.resolve({ moves: [], error: "the model catalog is off (MODEL_CATALOG=off)" });
    running ??= run().finally(() => (running = undefined));
    return running;
  };

  const due = async (): Promise<boolean> => {
    const s = store.state();
    const wait = s.error.startsWith(SOURCE_ERROR) ? Math.min(SOURCE_RETRY_MS, deps.refreshMs) : deps.refreshMs;
    if (clock() - s.triedAt >= wait) return true;
    // A CLI that updated itself may mean a newer model by the same alias: do not hold it back for a day.
    const version = await deps.cliVersion().catch(logAndIgnore("claude --version", ""));
    // Once: an alias that keeps failing on it waits for the normal interval.
    return !!version && !!s.cliVersion && version !== s.cliVersion && version !== askedVersion;
  };

  return {
    enabled: deps.enabled,
    refresh,
    /**
     * The CLI behind the probes changed without the host's version saying so (a new sandbox image): a refresh is due, and it
     * asks what the aliases mean again. A refresh still running used the old CLI and stores its state at its end, so it goes first.
     */
    invalidate: async (): Promise<void> => {
      while (running) await running.catch(logAndIgnore("model refresh"));
      store.saveState({ ...store.state(), triedAt: 0, cliVersion: "" });
    },
    tick: async (): Promise<void> => {
      if (deps.enabled && !running && (await due())) await refresh();
    },
    /** Alias -> id; a full id, or an alias the catalog has nothing for, unchanged. */
    resolve: (model: string): string => resolveModel(model, defaults()),
    /** The same for a setting the CLI reads itself: an alias it knows stays one. */
    forCli: (model: string): string => modelForCli(model, defaults()),
    /** The alias variables of a turn's (or a worker's) environment. */
    env: (): Record<string, string | undefined> => aliasEnv(defaults(), operator),
    /** When the API refused the id an alias resolved to: the family's previous id, else the bare alias as the CLI reads it. Undefined when the model was named outright or is the operator's. */
    fallback: (asked: string): ModelFallback | undefined => {
      const family = familyOf(asked);
      const row = family && !isOperators(family) ? rows().find((r) => r.family === family) : undefined;
      if (!family || !row) return undefined;
      const { [family]: _, ...rest } = defaults();
      const next = row.previous ? { ...rest, [family]: row.previous } : rest;
      return { model: resolveModel(asked, next), env: aliasEnv(next, operator) };
    },
    rollback: (family: string) => store.rollback(family, clock()),
    /** Let a rolled-back id be adopted again. */
    unblock: store.unblock,
    prices: (): PriceTable => catalogPrices(deps.enabled, store),
    known: (): KnownModels => ({ defaults: defaults(), ids: rows().flatMap((r) => [r.id, ...(r.previous ? [r.previous] : [])]) }),
    rows,
    state: store.state,
  };
};

/** List prices: what the pricing page said last, over the offline table. */
export const catalogPrices = (enabled: boolean, store: Pick<ModelCatalogStore, "prices">): PriceTable =>
  enabled ? mergePrices(OFFLINE_PRICES, store.prices()) : OFFLINE_PRICES;

export type ModelCatalog = ReturnType<typeof createModelCatalog>;
