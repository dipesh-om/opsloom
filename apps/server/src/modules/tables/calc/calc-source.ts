import { Injectable } from '@nestjs/common';
import type { CalcSpec, ColumnType, RowCheck } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import type { CalcColumn, CalcSource } from '../../rules/calc-source.port';
import { withRole } from '../ddl/ddl-executor';

// The live `CalcSource` (Track R Task 50): a table's calculated columns and row checks, read from `data_columns.calc` and
// `data_tables.checks`. It answers for calculated columns only (a plain, a deleted or an unknown key is null) and for the
// table of the caller's workspace only. It does NOT decide who may see a column: every caller already filters by the
// caller's `access.columns`, where the Task 51 cap (a calculated column is hidden when an input is) lives, so nothing it
// returns is shown without that filter.

interface ColumnRow extends Record<string, unknown> {
  key: string;
  type: ColumnType;
  calc: CalcSpec;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class LiveCalcSource implements CalcSource {
  async calcColumns(tx: Transaction<DB>, tableId: string, workspaceId?: string): Promise<CalcColumn[]> {
    if (!UUID.test(tableId) || (workspaceId !== undefined && !UUID.test(workspaceId))) return [];
    const rows = await withRole(tx, 'wb_app', async () =>
      (
        await sql<ColumnRow>`
          select c.key, c.type, c.calc from public.data_columns c
          join public.data_tables t on t.workspace_id = c.workspace_id and t.id = c.table_id
          where c.table_id = ${tableId}::uuid and c.deleted_at is null and c.calc is not null
            and (${workspaceId ?? null}::uuid is null or c.workspace_id = ${workspaceId ?? null}::uuid)
          order by c.position, c.id`.execute(tx)
      ).rows,
    );
    return rows.map((r) => ({ key: r.key, type: r.type, calc: r.calc }));
  }

  async columnFor(tx: Transaction<DB>, tableId: string, key: string, workspaceId?: string): Promise<CalcColumn | null> {
    if (!UUID.test(tableId) || (workspaceId !== undefined && !UUID.test(workspaceId))) return null;
    const row = await withRole(tx, 'wb_app', async () =>
      (
        await sql<ColumnRow>`
          select c.key, c.type, c.calc from public.data_columns c
          join public.data_tables t on t.workspace_id = c.workspace_id and t.id = c.table_id
          where c.table_id = ${tableId}::uuid and c.key = ${key} and c.deleted_at is null and c.calc is not null
            and (${workspaceId ?? null}::uuid is null or c.workspace_id = ${workspaceId ?? null}::uuid)`.execute(tx)
      ).rows[0],
    );
    return row ? { key: row.key, type: row.type, calc: row.calc } : null;
  }

  async rowChecks(tx: Transaction<DB>, tableId: string, workspaceId?: string): Promise<RowCheck[]> {
    if (!UUID.test(tableId) || (workspaceId !== undefined && !UUID.test(workspaceId))) return [];
    const row = await withRole(tx, 'wb_app', async () =>
      (
        await sql<{ checks: RowCheck[] | null }>`
          select checks from public.data_tables
          where id = ${tableId}::uuid and (${workspaceId ?? null}::uuid is null or workspace_id = ${workspaceId ?? null}::uuid)`.execute(tx)
      ).rows[0],
    );
    return Array.isArray(row?.checks) ? row.checks : [];
  }
}
