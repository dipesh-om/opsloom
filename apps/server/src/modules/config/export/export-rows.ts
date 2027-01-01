import type { RowsFile } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { isPgError } from '../../../db/pg-errors';
import { isEngineType } from '../../tables/ddl/column-types';
import { tableRef } from '../../tables/ddl/physical';

/**
 * Runs the row reads in a transaction of the reader's choosing. `private.assert_schema_version` (the guard every data-table read carries)
 * refuses any isolation level but read committed, so a repeatable-read export reads its rows through a read-committed reader: the guard then
 * compares the CURRENT committed version with the one in the snapshot's metadata. The default reads in the caller's own transaction.
 */
export type RowsReader = <T>(fn: (tx: Transaction<DB>) => Promise<T>) => Promise<T>;

/** How often a trivial statement keeps a snapshot transaction from idling while a data read runs in another one (the limit is 10 s). */
const SNAPSHOT_KEEPALIVE_MS = 3_000;
/** The most time one config table's rows may take to read (a lock wait counts), so a stuck read does not hold the snapshot. Exported (mutable) for tests only. */
export const rowsRead = { statementTimeoutMs: 30_000 };

/**
 * The reader of the data reads next to a snapshot (the config rows of the export, the data checks of a plan): a read-committed transaction of its own, because
 * the schema-version guard of a data table cannot run in the repeatable-read snapshot. While it runs the snapshot sends nothing, and on a populated workspace that
 * outlasts the idle-in-transaction limit, which would end the snapshot. A trivial statement on the snapshot every few seconds keeps it from idling; it reads no
 * data, so the snapshot's view is unchanged.
 */
export function snapshotReader(db: Pick<DbService, 'withTenantRead'>, snapshot: Transaction<DB>, ctx: TenantContext, opts: { primary?: boolean } = {}): RowsReader {
  return async (fn) => {
    const beat = setInterval(() => void sql`select 1`.execute(snapshot).catch(() => undefined), SNAPSHOT_KEEPALIVE_MS);
    try {
      return await db.withTenantRead(ctx, fn, opts);
    } finally {
      clearInterval(beat);
    }
  };
}

export interface RowsTable {
  id: string;
  key: string;
  physicalName: string;
  schemaVersion: number;
  rowKeyColumnId: string | null;
  columns: readonly RowsColumn[];
}
export interface RowsColumn {
  id: string;
  key: string;
  type: string;
  physicalName: string;
  isSystem: boolean;
  calc: unknown;
  mask: unknown;
  /** True when any role has a masked or hidden level on the column in `column_access`. */
  restricted: boolean;
  linkTableId: string | null;
}

/** Column types whose values are personal or workspace-specific files and people: never written to a config-data file (spec section 6). */
const NEVER_IN_ROWS: ReadonlySet<string> = new Set(['member', 'file', 'photo_checklist', 'created_by', 'updated_by', 'email', 'phone', 'location', 'sensitive', 'code_sequence']);

/**
 * A column whose values never reach a file: a mask is set, any role has a masked or hidden level on it, or its type is personal (see above).
 * The column definition stays in `table.yaml` and its access levels stay in `access.yaml`, which carry the masking; the spec only says
 * config tables must have no personal or masked columns and does not say to drop the definition, so only the values are left out.
 * `long_text` is not listed: it is legitimate config text (messages, notes on a rule). Views use this too, to drop filters on such a column.
 */
export const isNeverInRows = (c: { type: string; mask: unknown; restricted: boolean }): boolean => c.mask != null || c.restricted || NEVER_IN_ROWS.has(c.type);

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The columns a config-data table writes: its own, not system, not calculated, not masked, not people or files, not a code_sequence (the database assigns it), not a status (engine) column (only the workflow writes one, so a package could never set it). */
export function rowColumns(t: RowsTable): RowsColumn[] {
  return t.columns.filter((c) => !c.isSystem && c.calc == null && !isEngineType(c.type) && !isNeverInRows(c));
}

/**
 * The rows of every config-data table, by table id, sorted by row key. A link to another config table is the target row's row key; a link to
 * an operational table is not allowed in config data and is left out. System and calculated columns are not written, nor are empty cells.
 * Operational tables are never passed in here.
 */
export async function exportRows(tx: Transaction<DB>, schema: string, configTables: readonly RowsTable[], reader: RowsReader = (fn) => fn(tx)): Promise<Map<string, RowsFile>> {
  const raw = new Map<string, Record<string, unknown>[]>();
  const keyOfRow = new Map<string, Map<string, string>>(); // table id -> row id -> row key
  for (const t of configTables) {
    if (!rowColumns(t).some((c) => c.id === t.rowKeyColumnId)) {
      // the rows would come out without their key while links to them write it: refuse (table key only, never a value)
      throw new PlatformError('internal', `export: the row key column of config table ${t.key} is missing or not exportable (masked, restricted, personal or calculated)`);
    }
  }
  try {
    await reader(async (rtx) => {
      // put back at the end: with the default reader this is the caller's own transaction
      const before = (await sql<{ v: string }>`select current_setting('statement_timeout') as v`.execute(rtx)).rows[0]?.v ?? '0';
      await sql`select set_config('statement_timeout', ${String(rowsRead.statementTimeoutMs)}, true)`.execute(rtx);
      for (const t of configTables) {
        const keyCol = rowColumns(t).find((c) => c.id === t.rowKeyColumnId)!;
        const { rel, guard } = tableRef({ id: t.id, schema, physicalName: t.physicalName, schemaVersion: t.schemaVersion });
        const rows = (await sql<{ r: Record<string, unknown> }>`select to_jsonb(r) as r from ${rel} as r where ${guard} and r.archived_at is null`.execute(rtx)).rows.map((x) => x.r);
        const keyed = rows.filter((r) => r[keyCol.physicalName] !== null && r[keyCol.physicalName] !== undefined); // a row without a key is not written
        raw.set(t.id, keyed);
        keyOfRow.set(t.id, new Map(keyed.map((r) => [String(r.id), String(r[keyCol.physicalName])])));
      }
      await sql`select set_config('statement_timeout', ${before}, true)`.execute(rtx);
    });
  } catch (e) {
    // the guard saw a schema version other than the one in the export's metadata snapshot: the table changed since; fail, never read stale names
    if (isPgError(e) && e.code === 'WB001') throw new PlatformError('schema_changed', 'A table changed while the export was running; try again');
    throw e;
  }
  const configIds = new Set(configTables.map((t) => t.id));
  const out = new Map<string, RowsFile>();
  for (const t of configTables) {
    const cols = rowColumns(t).filter((c) => c.type !== 'link' || (c.linkTableId !== null && configIds.has(c.linkTableId)));
    const keyCol = t.columns.find((c) => c.id === t.rowKeyColumnId)!;
    const rows = raw.get(t.id)!;
    rows.sort((a, b) => byText(String(a[keyCol.physicalName]), String(b[keyCol.physicalName])));
    out.set(t.id, {
      rows: rows.map((r) => {
        const row: Record<string, unknown> = {};
        for (const c of cols) {
          const v = r[c.physicalName];
          if (v === null || v === undefined) continue;
          if (c.type === 'link') {
            const target = keyOfRow.get(c.linkTableId!)?.get(String(v));
            if (target !== undefined) row[c.key] = target; // a link to a deleted row is an empty cell
          } else row[c.key] = v;
        }
        return row;
      }),
    });
  }
  return out;
}
