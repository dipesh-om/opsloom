// Thin adapter over A's `TableCatalog.load` (`modules/tables/table-catalog.ts`, A1), kept at this path/name (03
// "Track K notes") because a dozen call sites across K's access services and tests use `loadTableMeta(tx, tableId)`
// as a free function rather than an injected class — `TableCatalog` has no constructor dependencies, so `new
// TableCatalog()` needs no DI wiring and this file stays a one-line indirection instead of a rewrite of every call
// site to inject `TableCatalog`. Not interim any more: A's real catalog reads columns (including the five system
// columns, which A stores as real `data_columns` rows, unlike this file's old synthesized ones) and workflow
// bindings from `data_tables`/`data_columns`/`table_workflows`, same `TableMeta` shape, `not_found` when missing.
import type { TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { type CatalogScope, TableCatalog } from '../../tables/table-catalog';

const catalog = new TableCatalog();

/** `TableCatalog.load`'s contract (02 §3 TablesModule): `not_found` unless the table is visible in `tx`. */
export function loadTableMeta(tx: Transaction<DB>, tableId: string, scope: CatalogScope = {}): Promise<TableMeta> {
  return catalog.load(tx, tableId, scope);
}
