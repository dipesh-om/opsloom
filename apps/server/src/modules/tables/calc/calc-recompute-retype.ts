import { type QueueMessage, type TableMeta, uuidv7 } from '@wb/types';
import type { Transaction } from 'kysely';
import type { JobsPort } from '../../../common/jobs/jobs.port';
import type { DB } from '../../../db/schema.generated';
import { type CalcResolver, readersOf } from './calc-spec';
import { CALC_RECOMPUTE_KIND, type CalcRecomputePayload } from './calc-recompute-payload';

/**
 * (Track R Task 50, the M5 gap of Task 47) After a column changed type (so its precision, scale or conversion changed): the
 * calculated columns whose stored cells no longer match what the rule would give now. These are the column itself when it is
 * calculated (new rounding) and every calculated column that reads it (the input was converted). One `calc_recompute` per
 * column, all rows (`fromDate` null), enqueued in the caller's transaction so it exists only if the change committed.
 * `meta` is the table AFTER the change. Runs reads as the transaction's current role: call it inside `withRole(tx, 'wb_app')`.
 * Returns the columns it asked for.
 */
export async function calcColumnsAfterRetype(tx: Transaction<DB>, meta: TableMeta, columnKey: string, resolver: CalcResolver): Promise<string[]> {
  const keys = new Set<string>();
  if (meta.columnsByKey.get(columnKey)?.calc) keys.add(columnKey);
  for (const c of (await readersOf(tx, meta, columnKey, resolver)).calcs) keys.add(c.key);
  return [...keys].sort();
}

export async function enqueueRetypeRecompute(tx: Transaction<DB>, jobs: JobsPort, ws: string, tableId: string, columnKeys: readonly string[], runId: string = uuidv7()): Promise<void> {
  for (const columnKey of columnKeys) {
    const payload: CalcRecomputePayload = { tableId, columnKey, fromDate: null, ruleKey: null, versionNo: null, calcHash: null, afterId: null };
    const msg: QueueMessage = {
      workspaceId: ws,
      kind: CALC_RECOMPUTE_KIND,
      jobId: uuidv7(),
      idempotencyKey: `${CALC_RECOMPUTE_KIND}:retype:${tableId}:${columnKey}:${runId}`,
      depth: 0,
      rootRunId: null,
      payload,
    };
    await jobs.enqueue(tx, msg);
  }
}
