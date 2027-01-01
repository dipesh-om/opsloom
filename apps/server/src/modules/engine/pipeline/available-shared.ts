// What `PipelineService.available` and the batched check (`AvailableBatch`) share, so the two cannot drift: which outgoing
// transitions are candidates for a run, how a stored transition becomes the access check's `TransitionRef`, and the DTO.
import type { AvailableTransitionDTO } from '@wb/types';
import type { RunRef, TransitionRef } from '../../access/workflow-access.service';
import { mayFire } from './may-fire';
import type { RunRow, TransitionRow } from './run-move';

/** The run's outgoing transitions a user could hand-fire: from its current state, not automatic, not system-only (`mayFire('user')`). */
export function candidateTransitions(run: Pick<RunRow, 'current_state_id'>, transitions: readonly TransitionRow[]): TransitionRow[] {
  return transitions.filter((t) => {
    if (t.from_state_id !== null && t.from_state_id !== run.current_state_id) return false;
    // not offered: system_only (mayFire) and is_automatic ones (a hand-fire is an explicit API call, not a listed action)
    return !t.is_automatic && mayFire('user', { key: t.key, isAutomatic: t.is_automatic, systemOnly: t.system_only }).ok;
  });
}

export const runRefOf = (run: RunRow): RunRef => ({ id: run.id, workflowId: run.workflow_id, statusColumnId: run.status_column_id, tableId: run.table_id, rowId: run.row_id, startedBy: run.started_by });

export const transitionRefOf = (t: TransitionRow): TransitionRef => ({
  key: t.key,
  allowedRoles: t.allowed_roles,
  condition: (t.condition as never) ?? null,
  hubScope: (t.hub_scope as never) ?? null,
  requireAssignee: t.require_assignee,
  fourEyes: (t.four_eyes as { notActorOf: string } | null) ?? null,
});

export const availableDto = (t: TransitionRow, stateKeys: ReadonlyMap<string, string>): AvailableTransitionDTO => ({
  key: t.key,
  name: t.name,
  toState: stateKeys.get(t.to_state_id) ?? '',
  formVersionId: t.form_version_id,
  bulkCapable: t.bulk_capable,
  optional: t.optional,
  hasChecks: Array.isArray(t.checks) && t.checks.length > 0,
  hasPreCalls: Array.isArray(t.pre_calls) && t.pre_calls.length > 0,
});
