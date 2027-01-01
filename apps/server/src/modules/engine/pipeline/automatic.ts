import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { cancelPendingTimers, type TransitionRow } from './run-move';

/** A run may follow this many automatic transitions in one call; the next one fails it (`LOOP_NOTE`). */
export const MAX_AUTOMATIC_HOPS = 25;
/** Safety cap on the hops of all runs of one `runAutomatic` call together (fan-out); the run whose hop would exceed it fails. */
export const MAX_CALL_HOPS = 250;
export const LOOP_NOTE = 'Automatic transitions looped more than 25 times.';

/**
 * The automatic transitions that leave the run's state (a null `from_state_id` leaves every state), in the order they are
 * tried: `priority` descending, then `key`.
 */
export function automaticCandidates(rows: TransitionRow[], currentStateId: string | null): TransitionRow[] {
  return rows
    .filter((t) => t.is_automatic && (t.from_state_id === null || t.from_state_id === currentStateId))
    .sort((a, b) => b.priority - a.priority || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * A run that loops through automatic transitions ends `failed` with a `step` entry on its history. Guarded on `running`, so a
 * second caller (a replay) finds nothing to do. Returns whether this call failed the run.
 */
export async function failLoopedRun(tx: Transaction<DB>, ws: string, runId: string, note: string = LOOP_NOTE): Promise<boolean> {
  const run = (
    await sql<{ current_state_id: string | null }>`
      update public.workflow_runs set status = 'failed', completed_at = now(), lock_version = lock_version + 1
      where workspace_id = ${ws}::uuid and id = ${runId}::uuid and status = 'running'
      returning current_state_id`.execute(tx)
  ).rows[0];
  if (!run) return false;
  await cancelPendingTimers(tx, ws, runId);
  await tx
    .insertInto('run_history')
    .values({ workspace_id: ws, run_id: runId, kind: 'step', from_state_id: run.current_state_id, to_state_id: null, actor_kind: 'system', actor_id: null, note })
    .execute();
  return true;
}
