import type { JsonLogic, ResolvedAccess, TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { Actor, TenantContext } from '../request-context';

/**
 * (02 §3 AccessModule, decisions C9/A-1) The data-access port every track reads table access through. Bound once, in
 * `AccessModule`: `{provide: ROW_ACCESS, useExisting: AccessService}` (A's interim `MembershipRowAccess` is gone).
 * Tests override it with `FakeRowAccess` (test/support/fake-access.ts).
 */
export const ROW_ACCESS = Symbol('ROW_ACCESS');

/** What `viewScopesIn` answers: `unknown` is never a reason to let a read through. */
export type ViewScopes = { kind: 'all' } | { kind: 'unknown' } | { kind: 'scoped'; scopes: JsonLogic[]; actor: Actor };

/** The status values of one row, by status column key (input to `lockedColumns`). */
export interface RowStatuses {
  statuses: Record<string /* status column key */, string | null>;
}

export interface RowAccessPort {
  /** The actor's access to one table; predicates already actor-bound. Unknown or foreign table → `not_found`. */
  effectiveAccess(ctx: TenantContext, tableId: string): Promise<ResolvedAccess>;
  /** `effectiveAccess` for `actor` inside the caller's transaction (optional: only the real service has it; uncached, no connection of its own; the transaction sees the caller's own uncommitted writes). */
  effectiveAccessIn?(tx: Transaction<DB>, actor: Actor, tableId: string): Promise<ResolvedAccess>;
  /** (SP-CB-11) The raw `view` scopes behind `effectiveAccessIn(...).rowPredicate.view` (optional: only the real service has it). */
  viewScopesIn?(tx: Transaction<DB>, actor: Actor, tableId: string): Promise<ViewScopes>;
  /** `effectiveAccessIn` for many actors with ONE load of the table's raw access inputs (results in the order of `actors`). */
  effectiveAccessForActorsIn?(tx: Transaction<DB>, actors: readonly Actor[], tableId: string): Promise<ResolvedAccess[]>;
  /** State column locks that apply to `row` for the actor, by column key; `{}` when the actor can manage the table. */
  lockedColumns(ctx: TenantContext, table: TableMeta, row: RowStatuses): Promise<Record<string /* column key */, 'read' | 'hidden'>>;
}
