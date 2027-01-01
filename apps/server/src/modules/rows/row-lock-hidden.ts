import type { AccessLevel, EffectiveAccess, TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { Actor } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { lockOmitSet } from '../access/lock-omit';
import { locksFor } from '../access/workflow-access.service';
import { rowStatuses } from './state-locks';
import { withStateHidden } from './query/predicate-columns';

// A `hidden` state lock hides the column on every row READ, not only on writes (spec 2026-11-20-state-lock-hidden-reads, D1 to D5).
// This is the one place the rule lives: `lockDropFor` says whom it applies to, `lockHiddenForRows` the columns per row, and
// `lockedAccess` lowers an access object so the ordinary mapper (`toRowDTO`) leaves the cell out and drops the issues about it.

/**
 * D4: whom the drop applies to, decided from the ACTOR, not from `canManage` (which is also false for engine actors and API keys).
 * Dropped: a user without manage (break-glass included, with or without the approved flag) and an API key. Never dropped: a user
 * with manage, and the engine's `workflow` / `inflow` / `system` actors.
 */
export function lockDropFor(actor: Pick<Actor, 'kind' | 'apiKeyId'>, access: Pick<EffectiveAccess, 'canManage'>): boolean {
  if (actor.apiKeyId !== undefined) return true;
  return actor.kind === 'user' && !access.canManage;
}

/** The status columns a locking read must fetch beyond the visible columns (the reader may not see the status column). */
export function hiddenReadKeys(table: TableMeta, actor: Pick<Actor, 'kind' | 'apiKeyId'>, access: Pick<EffectiveAccess, 'canManage'>): string[] {
  if (!lockDropFor(actor, access) || table.table.workflows.length === 0) return [];
  return lockReadKeysOf(table);
}

function lockReadKeysOf(table: TableMeta): string[] {
  const statusIds = new Set(table.table.workflows.map((w) => w.statusColumnId));
  return [...table.columnsByKey.values()].filter((c) => statusIds.has(c.id) && !c.deletedAt).map((c) => c.key);
}

/** Every column some state of a workflow bound to the table hides (and the calculated ones reading them): what a record of unknown state must lose. */
export async function hiddenAnywhere(tx: Transaction<DB>, table: TableMeta): Promise<Set<string>> {
  const ids = table.table.workflows.map((w) => w.workflowId);
  const rows = await sql<{ column_id: string }>`
    select distinct column_id from public.state_column_locks where workspace_id = ${table.table.workspaceId}::uuid and level = 'hidden' and workflow_id = any(${ids}::uuid[])`.execute(tx);
  const keyOf = new Map([...table.columnsByKey.values()].map((c) => [c.id, c.key]));
  return lockOmitSet(table, new Set(rows.rows.flatMap((r) => (keyOf.has(r.column_id) ? [keyOf.get(r.column_id) as string] : []))));
}

/**
 * The columns to leave out per row id (D2, D9): the row's TRUE status, read from the same record as its values, looks up the
 * locks of that state; only level `hidden` counts (a `read` lock changes nothing on reads). One `locksFor` per distinct status
 * combination on the page. A row with no status matches no lock and keeps every value. A row with nothing to omit has no entry.
 * `recs` must carry the status columns (`hiddenReadKeys`).
 */
export async function lockHiddenForRows(
  tx: Transaction<DB>,
  table: TableMeta,
  access: Pick<EffectiveAccess, 'canManage'>,
  actor: Pick<Actor, 'kind' | 'apiKeyId'>,
  recs: readonly Record<string, unknown>[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!lockDropFor(actor, access) || table.table.workflows.length === 0) return out;
  const cache = new Map<string, Set<string>>();
  const statusPhysical = [...table.columnsByKey.values()].filter((c) => table.table.workflows.some((w) => w.statusColumnId === c.id) && !c.deletedAt).map((c) => c.physicalName);
  let anywhere: Set<string> | undefined;
  for (const rec of recs) {
    // fail CLOSED: a record read without its status column cannot say which state it is in, so every column some state hides is dropped
    if (statusPhysical.some((k) => !(k in rec))) {
      anywhere ??= await hiddenAnywhere(tx, table);
      if (anywhere.size > 0) out.set(String(rec.id), anywhere);
      continue;
    }
    const { statuses } = rowStatuses(table, rec);
    const k = JSON.stringify(statuses);
    let omit = cache.get(k);
    if (!omit) {
      const locks = await locksFor(tx, table.table.workspaceId, table, statuses);
      omit = lockOmitSet(table, new Set(Object.entries(locks).filter(([, l]) => l.level === 'hidden').map(([key]) => key)));
      cache.set(k, omit);
    }
    if (omit.size > 0) out.set(String(rec.id), omit);
  }
  return out;
}

/** `access` with the omitted columns hidden: `toRowDTO` then leaves their cells out and drops the rule issues about them. */
export function lockedAccess<A extends Pick<EffectiveAccess, 'columns'>>(access: A, omit: ReadonlySet<string> | undefined): A {
  if (!omit || omit.size === 0) return access;
  const columns: Record<string, AccessLevel> = { ...access.columns };
  for (const k of omit) columns[k] = 'hidden';
  return { ...access, columns };
}

/** `access` for one record a response returns: the columns a `hidden` state lock hides on the row's own state are lowered to hidden (one lookup). */
export async function lockedAccessFor<A extends Pick<EffectiveAccess, 'columns' | 'canManage'>>(
  tx: Transaction<DB>,
  table: TableMeta,
  rec: Record<string, unknown>,
  access: A,
  actor: Pick<Actor, 'kind' | 'apiKeyId'>,
): Promise<A> {
  const locked = await lockHiddenForRows(tx, table, access, actor, [rec]);
  return lockedAccess(access, locked.get(String(rec.id)));
}

/**
 * SLH-E1: `access` widened with `predicateColumns`, the map a filter, sort, group, facet or search is checked against: every
 * column some state of a workflow bound to the table hides (and the calculated ones over it) is hidden there for the actors
 * `lockDropFor` names, whatever state a row is in. Managers and engine actors get `access` back unchanged.
 */
export async function withPredicateColumns<A extends Pick<EffectiveAccess, 'columns' | 'canManage'>>(
  tx: Transaction<DB>,
  table: TableMeta,
  access: A,
  actor: Pick<Actor, 'kind' | 'apiKeyId'>,
): Promise<A & { predicateColumns?: Record<string, AccessLevel> }> {
  if (!lockDropFor(actor, access) || table.table.workflows.length === 0) return access;
  const hidden = await hiddenAnywhere(tx, table);
  return hidden.size === 0 ? access : { ...access, predicateColumns: withStateHidden(access.columns, hidden) };
}

export { lockOmitSet };
