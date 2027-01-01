import type { CalcSpec, ColumnType, RowCheck } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/** A calculated column of a table: its key, its `CalcSpec` and its column type. */
export interface CalcColumn {
  key: string;
  calc: CalcSpec;
  type: ColumnType;
}

/**
 * Where a table's calculated columns and row checks come from (Track R Task 28, Open point 6). `calc` and `checks` do not
 * exist on columns and tables until Track R Task 45, so Explain, Compare, impact and `GET /v1/tables/:id/rules` read
 * them through this port. Every method reads inside the caller's transaction and is scoped by the workspace the
 * transaction belongs to (a table id of another workspace has no columns). `workspaceId` is the caller's workspace: given,
 * the live provider (`tables/calc/calc-source.ts`, bound by `RulesModule`) answers only for a table of that workspace, on top
 * of the tenant wall of the transaction; every in-repo caller passes it.
 */
export interface CalcSource {
  calcColumns(tx: Transaction<DB>, tableId: string, workspaceId?: string): Promise<CalcColumn[]>;
  rowChecks(tx: Transaction<DB>, tableId: string, workspaceId?: string): Promise<RowCheck[]>;
  columnFor(tx: Transaction<DB>, tableId: string, key: string, workspaceId?: string): Promise<CalcColumn | null>;
}

export const CALC_SOURCE = Symbol('CALC_SOURCE');
