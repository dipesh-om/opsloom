import type { TableMeta } from '@wb/types';
import { type RawBuilder, sql } from 'kysely';
import { tableRef } from '../tables/ddl/physical';

/**
 * `select <columns | *> from <data table> where <schema-version guard> and id = $row [and archived_at is null]`: the
 * engine's single-row read. The table is named through `tableRef`, so stale physical names raise WB001 (retried by
 * `TableCatalog.withMeta` where the caller wraps one, else a 409 `schema_changed`).
 */
export function selectRowById<R = Record<string, unknown>>(meta: TableMeta, rowId: string, opts: { columns?: RawBuilder<unknown>; live?: boolean } = {}): RawBuilder<R> {
  const { rel, guard } = tableRef(meta);
  const live = opts.live ? sql` and archived_at is null` : sql``;
  return sql`select ${opts.columns ?? sql`*`} from ${rel} where ${guard} and id = ${rowId}::uuid${live}`;
}
