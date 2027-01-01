import { Injectable } from '@nestjs/common';
import type { PermissionKey, ResolvedAccess, SyncMapping } from '@wb/types';
import type { Transaction } from 'kysely';
import { levelOf } from '../../../common/access/column-levels';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { AccessService } from '../../access/access.service';
import { TableCatalog } from '../../tables/table-catalog';
import { assertPermission, PermissionService } from '../../workspace/permission.service';

export type ImportRefusalReason = 'table_view' | 'table_write' | 'row_scope' | 'column_access' | 'missing_rows_policy' | 'table_archived';

/**
 * What an import-only holder (`run_inflow_import`, no `manage_inflow`) may do with a sync's table. A run writes with the sync's own
 * reach, so the holder's own table rights are checked once, at start: view, create and edit with no row scope on create or edit,
 * edit on every column the mapping fills (and the upsert key), and an unscoped delete when a full sync removes the rows a file leaves out. Pure; `null` = allowed.
 */
export function importRefusal(input: {
  access: ResolvedAccess;
  mapped: { key: string; label: string }[];
  onDelete: 'keep' | 'mark' | 'delete';
  mode: 'full' | 'incremental';
  archived: boolean;
}): { reason: ImportRefusalReason; message: string } | null {
  const { access } = input;
  const can = (a: string): boolean => (access.actions as string[]).includes(a);
  if (input.archived) return { reason: 'table_archived', message: 'This table is archived.' };
  if (!can('view')) return { reason: 'table_view', message: 'You need view on this table to import into it.' };
  if (!can('create') || !can('edit')) return { reason: 'table_write', message: 'You need create and edit on this table to import into it.' };
  if ((access.rowPredicate.create ?? null) !== null || (access.rowPredicate.edit ?? null) !== null) {
    return { reason: 'row_scope', message: 'Your edit right on this table covers only some rows; an import writes across the table.' };
  }
  const below = input.mapped.find((m) => levelOf(access.columns, m.key) !== 'edit');
  if (below) return { reason: 'column_access', message: `You need edit on every column this import fills; ${below.label} is read-only for you.` };
  if (input.mode === 'full' && input.onDelete !== 'keep') {
    if (!can('delete')) return { reason: 'missing_rows_policy', message: 'This import removes rows missing from the file, which needs delete on this table.' };
    if ((access.rowPredicate.delete ?? null) !== null) {
      return { reason: 'row_scope', message: 'Your delete right on this table covers only some rows; this import removes rows across the table.' };
    }
  }
  return null;
}

/** Who may import into, and read, a CSV sync: `manage_inflow` as ever, or `run_inflow_import` for CSV syncs within their own table rights. */
@Injectable()
export class InflowImportAccess {
  constructor(
    private readonly db: DbService,
    private readonly permissions: PermissionService,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
  ) {}

  /**
   * `'manage'` for a `manage_inflow` holder (no table checks, as before). Otherwise the caller needs `run_inflow_import`, the sync must
   * use the CSV connector (else `404`), and the table rules in `importRefusal` apply (`403 forbidden`, `details.reason`).
   * The role is read now, not from a cache: a holder whose role changed since the last call is refused.
   */
  async assertMayImport(ctx: TenantContext, syncId: string): Promise<'manage' | 'import'> {
    return this.db.withTenant(ctx, async (tx) => {
      const held = await this.permissions.permissionsIn(tx, ctx);
      if (held.includes('manage_inflow')) return 'manage';
      assertPermission(held, 'run_inflow_import');
      const sync = await this.#csvSync(tx, ctx.workspaceId, syncId);
      const meta = await this.catalog.load(tx, sync.table_id, { workspaceId: ctx.workspaceId });
      const access = await this.access.effectiveAccessIn(tx, ctx.actor, sync.table_id);
      const byId = new Map(meta.table.columns.map((c) => [c.id, c]));
      const filled = [...((sync.mapping ?? []) as SyncMapping[]).map((m) => m.columnId), ...(sync.upsert_key_column_id ? [sync.upsert_key_column_id] : [])];
      const mapped = [...new Set(filled)].flatMap((columnId) => {
        const c = byId.get(columnId);
        return c ? [{ key: c.key, label: c.label === '' ? c.key : c.label }] : [];
      });
      const refusal = importRefusal({ access, mapped, onDelete: sync.on_delete as 'keep' | 'mark' | 'delete', mode: sync.mode as 'full' | 'incremental', archived: meta.table.archivedAt !== null });
      if (refusal) throw new PlatformError('forbidden', refusal.message, { reason: refusal.reason });
      return 'import';
    });
  }

  /**
   * The preview route: `manage_inflow` previews anything; an import-only caller previews a CSV sync's saved mapping over
   * a file (`csvPath`), never an override (an override is a way to probe values) and never the live source.
   */
  async assertMayPreview(ctx: TenantContext, syncId: string, req: { overrides?: unknown; csvPath?: string }): Promise<void> {
    const importOnly = await this.db.withTenant(ctx, async (tx) => {
      const held = await this.permissions.permissionsIn(tx, ctx);
      if (held.includes('manage_inflow')) return false;
      assertPermission(held, 'run_inflow_import');
      await this.#csvSync(tx, ctx.workspaceId, syncId.toLowerCase());
      if (req.overrides !== undefined) throw new PlatformError('forbidden', 'Only the saved mapping can be previewed with this right.');
      if (req.csvPath === undefined) throw new PlatformError('forbidden', 'Only a file can be previewed with this right.');
      return true;
    });
    // a preview precedes an import: it answers to the same table rules, so the two routes never disagree
    if (importOnly) await this.assertMayImport(ctx, syncId.toLowerCase());
  }

  /** Reads of a sync's previews and runs: an import-only caller (no `manage_inflow`, no `view_inflow_runs`) sees CSV syncs only (`404` otherwise). */
  async assertMayReadSync(tx: Transaction<DB>, ctx: TenantContext, syncId: string): Promise<void> {
    const held = await this.permissions.permissionsIn(tx, ctx);
    if (held.includes('manage_inflow') || held.includes('view_inflow_runs')) return;
    assertPermission(held, 'run_inflow_import');
    await this.#csvSync(tx, ctx.workspaceId, syncId);
  }

  /**
   * How much of the Inflow reads the caller gets: `full` with `manage_inflow` or `view_inflow_runs`, `csv` with only
   * `run_inflow_import` (CSV syncs and their connections), and `missing_permission` naming `view_inflow_runs` otherwise.
   */
  async readMode(tx: Transaction<DB>, ctx: TenantContext): Promise<'full' | 'csv'> {
    const held = await this.permissions.permissionsIn(tx, ctx);
    if (held.includes('manage_inflow') || held.includes('view_inflow_runs')) return 'full';
    if (held.includes('run_inflow_import')) return 'csv';
    assertPermission(held, 'view_inflow_runs');
    return 'full';
  }

  async #csvSync(tx: Transaction<DB>, ws: string, syncId: string) {
    const row = await tx
      .selectFrom('inflow_syncs as s')
      .innerJoin('inflow_connections as c', (j) => j.onRef('c.workspace_id', '=', 's.workspace_id').onRef('c.id', '=', 's.connection_id'))
      .select(['s.table_id', 's.mapping', 's.upsert_key_column_id', 's.mode', 's.on_delete', 'c.connector_key'])
      .where('s.workspace_id', '=', ws)
      .where('s.id', '=', syncId)
      .executeTakeFirst();
    if (!row || row.connector_key !== 'csv') throw new PlatformError('not_found', 'Not found');
    return row;
  }
}
