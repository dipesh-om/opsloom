import type { SyncMapping, TableMeta, ColumnDTO } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { isVisible } from '../../../common/access/column-levels';
import type { RowAccessPort } from '../../../common/access/row-access.port';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { uniqueModeOf } from '../../tables/ddl/column-types';
import type { MappedRecord } from './mapping';
import type { TableCatalog } from '../../tables/table-catalog';

/**
 * The rules a `matchBy` entry must meet when it is saved (spec: inflow link match). `target` is the mapped column, `linked` the match
 * column on the linked table; `visibleToSaver` is whether the saver may see it, so a mapping cannot probe a hidden column.
 * Returns the problem text, or null.
 */
export function matchByProblem(target: ColumnDTO | undefined, linked: ColumnDTO | undefined, visibleToSaver: boolean): string | null {
  if (target?.type !== 'link') return 'Match by works only on a link column';
  if (!linked || linked.deletedAt !== null) return 'The match column does not exist on the linked table';
  if (!linked.unique) return 'The match column must be unique';
  if (linked.indexStatus !== 'ready') return `The match column's unique index is not ready (${linked.indexStatus})`;
  if (linked.type === 'sensitive' || uniqueModeOf(linked.type) === null) return `A ${linked.type} column cannot be matched on`;
  if (!visibleToSaver) return "You can't see the match column";
  return null;
}

/**
 * A webhook delivery maps and writes inside one transaction with no lookup step, so a link column cannot be matched by
 * reference there: the sync is refused at save (and in a preview) rather than writing records with a null key.
 */
export function assertNoWebhookMatchBy(trigger: string, mapping: SyncMapping[]): void {
  if (trigger !== 'webhook') return;
  const i = mapping.findIndex((m) => m.matchBy);
  if (i === -1) return;
  const problem = 'A webhook sync cannot match link columns by reference; use a manual, scheduled or CSV sync';
  throw new PlatformError('invalid_config', `mapping[${i}].matchBy: ${problem}`, { field: `mapping[${i}].matchBy`, problem });
}

/**
 * A webhook delivery has no lookup step. A record that still has a reference waiting (a sync saved with `matchBy` before it was refused)
 * fails, one error per waiting column, rather than being written with an empty link.
 */
export function failPendingReferences(m: MappedRecord): MappedRecord {
  const stuck = Object.keys(m.pending);
  if (stuck.length === 0) return m;
  return { ...m, errors: { ...m.errors, ...Object.fromEntries(stuck.map((k) => [k, 'A webhook sync cannot match a link column by reference'])) } };
}

/** Save-time check of every `matchBy` in `mapping`: `invalid_config` with `details.field = 'mapping[i].matchBy'` and the problem text. */
export async function assertMatchBy(
  tx: Transaction<DB>,
  ctx: TenantContext,
  table: TableMeta,
  mapping: SyncMapping[],
  deps: { catalog: TableCatalog; access: RowAccessPort },
): Promise<void> {
  for (const [i, m] of mapping.entries()) {
    if (!m.matchBy) continue;
    const target = table.table.columns.find((c) => c.id === m.columnId);
    let linked: ColumnDTO | undefined;
    let visible = false;
    if (target?.type === 'link' && target.linkTableId) {
      const linkedTable = await deps.catalog.load(tx, target.linkTableId, { workspaceId: ctx.workspaceId });
      linked = linkedTable.table.columns.find((c) => c.id === m.matchBy!.columnId);
      const access = deps.access.effectiveAccessIn ? await deps.access.effectiveAccessIn(tx, ctx.actor, target.linkTableId) : await deps.access.effectiveAccess(ctx, target.linkTableId);
      visible = linked !== undefined && isVisible(access.columns, linked.key);
    }
    const problem = matchByProblem(target, linked, visible);
    if (problem) throw new PlatformError('invalid_config', `mapping[${i}].matchBy: ${problem}`, { field: `mapping[${i}].matchBy`, problem });
  }
}
