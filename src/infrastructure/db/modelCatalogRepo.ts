/** The model catalog's rows (`model_catalog`, `model_prices`, `model_catalog_state`): see migration 067. */
import type { DbClient } from "./client.ts";
import type { CatalogRow, CatalogState, ModelCatalogStore } from "../../application/modelCatalog.ts";
import { isNewerModel } from "../../domain/modelCatalog.ts";
import type { ModelPrice, PriceTable } from "../../domain/workerUsage.ts";

type Row = { family: string; model_id: string; previous_id: string; blocked: string; adopted_at: number };
type PriceRow = { model_id: string; input: number; output: number; cache_read: number; fast: number | null };
type StateRow = { tried_at: number; ok_at: number; last_error: string; cli_version: string };

const toRow = (r: Row): CatalogRow => ({
  family: r.family,
  id: r.model_id,
  adoptedAt: r.adopted_at,
  ...(r.previous_id ? { previous: r.previous_id } : {}),
  ...(r.blocked ? { blocked: r.blocked } : {}),
});

export const createModelCatalogRepo = (db: DbClient): ModelCatalogStore => {
  const one = db.query<Row, [string]>("SELECT * FROM model_catalog WHERE family = ?");
  const all = db.query<Row, []>("SELECT * FROM model_catalog ORDER BY family");
  const insert = db.query("INSERT INTO model_catalog (family, model_id, adopted_at) VALUES (?, ?, ?)");
  const move = db.query("UPDATE model_catalog SET previous_id = model_id, model_id = ?, adopted_at = ? WHERE family = ?");
  const back = db.query("UPDATE model_catalog SET blocked = model_id, model_id = previous_id, previous_id = '', adopted_at = ? WHERE family = ?");
  const unblock = db.query("UPDATE model_catalog SET blocked = '' WHERE family = ?");
  const prices = db.query<PriceRow, []>("SELECT * FROM model_prices");
  const putPrice = db.query(
    `INSERT INTO model_prices (model_id, input, output, cache_read, fast, seen_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(model_id) DO UPDATE SET input = excluded.input, output = excluded.output, cache_read = excluded.cache_read,
       fast = excluded.fast, seen_at = excluded.seen_at`,
  );
  const readState = db.query<StateRow, []>("SELECT * FROM model_catalog_state WHERE id = 1");
  const writeState = db.query("INSERT OR REPLACE INTO model_catalog_state (id, tried_at, ok_at, last_error, cli_version) VALUES (1, ?, ?, ?, ?)");

  const adoptTx = db.transaction((family: string, id: string, at: number): { from?: string } | undefined => {
    const now = one.get(family);
    if (!now) {
      insert.run(family, id, at);
      return {};
    }
    // Never older, never the same, never one a person rolled back (or anything before it).
    if (!isNewerModel(id, now.model_id) || (now.blocked && !isNewerModel(id, now.blocked))) return undefined;
    move.run(id, at, family);
    return { from: now.model_id };
  });
  const rollbackTx = db.transaction((family: string, at: number): { from: string; to: string } | undefined => {
    const now = one.get(family);
    if (!now?.previous_id) return undefined;
    back.run(at, family);
    return { from: now.model_id, to: now.previous_id };
  });
  const pricesTx = db.transaction((table: PriceTable, at: number): void => {
    for (const [id, p] of Object.entries(table.models)) putPrice.run(id, p.input, p.output, p.cacheRead, table.fast[id] ?? null, at);
  });

  return {
    rows: () => all.all().map(toRow),
    adopt: (family, id, at) => adoptTx.immediate(family, id, at),
    rollback: (family, at) => rollbackTx.immediate(family, at),
    unblock: (family) => void unblock.run(family),
    prices: () => {
      const models: Record<string, ModelPrice> = {};
      const fast: Record<string, number> = {};
      for (const r of prices.all()) {
        models[r.model_id] = { input: r.input, output: r.output, cacheRead: r.cache_read };
        if (r.fast !== null) fast[r.model_id] = r.fast;
      }
      return { models, fast };
    },
    savePrices: (table, at) => pricesTx.immediate(table, at),
    state: (): CatalogState => {
      const s = readState.get();
      return { triedAt: s?.tried_at ?? 0, okAt: s?.ok_at ?? 0, error: s?.last_error ?? "", cliVersion: s?.cli_version ?? "" };
    },
    saveState: (s) => void writeState.run(s.triedAt, s.okAt, s.error, s.cliVersion),
  };
};
