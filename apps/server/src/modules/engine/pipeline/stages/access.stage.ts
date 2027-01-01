import { PlatformError } from '../../../../common/errors';
import { evalScope, scopeActor, scopeRefs, type ScopeRoot } from '../../../access/scope';
import { rowWithCreator } from '../../../access/workflow-access.service';
import type { Actor } from '../../../../common/request-context';
import type { PipelineContext } from '../pipeline-context';
import type { RunRow } from '../run-move';

/**
 * Whether an automatic transition's `condition` holds (#966), over the row and run with the system as the actor; no condition holds. Never throws: a condition
 * that needs a person's derived list, or that cannot be evaluated at all (an operator json-logic does not know), does not hold, so one bad candidate never
 * stops the others. The loop guard asks the same question, so a run whose only automatic exits are false just rests.
 */
export function automaticConditionHolds(condition: unknown, rowValues: Record<string, unknown> | null, run: Pick<RunRow, 'id' | 'workflow_id' | 'started_by' | 'row_id'>, actor: Actor): boolean {
  if (condition == null) return true;
  try {
    const logic = condition as never;
    const refs = scopeRefs(logic);
    if (refs.actorReports.length > 0 || refs.actorTeam.length > 0) return false;
    const root = { row: rowWithCreator(rowValues, run.row_id, null), run: { id: run.id, workflowId: run.workflow_id, startedBy: run.started_by }, input: {}, actor: scopeActor(actor) } as unknown as ScopeRoot;
    return evalScope(logic, root);
  } catch {
    return false;
  }
}

/**
 * Stage 1 (spec §5.4): a user trigger goes through `AccessService.transitionAccess` (row scope, roles, condition,
 * assignee, four-eyes); its first failure is the error (`transition_role`, `transition_condition`, `not_assignee`,
 * `four_eyes`, `row_scope`, `not_found`). Non-user triggers are `skipped`: `transitionAccess` lets them through outright,
 * so which transitions they may fire was decided before this stage by `mayFire`.
 */
export async function accessStage(p: PipelineContext): Promise<void> {
  const t0 = Date.now();
  const t = p.transition;
  if (p.trigger === 'automatic' && t.condition != null) {
    // #966: the condition is what picks between automatic steps out of one state. No person is checked (the system fires it), but the condition is
    // evaluated over the row and run with the system as the actor; false, or one that needs a person's derived list, refuses this candidate.
    if (!automaticConditionHolds(t.condition, p.rowValues, p.run, p.ctx.actor)) {
      const message = `The condition of "${t.key}" is not met.`;
      p.steps.push({ stage: 'access', status: 'failed', message, durationMs: Date.now() - t0 });
      throw new PlatformError('transition_condition', message);
    }
    p.steps.push({ stage: 'access', status: 'passed', message: 'automatic trigger: condition met', durationMs: Date.now() - t0 });
    return;
  }
  if (p.trigger !== 'user') {
    p.steps.push({ stage: 'access', status: 'skipped', message: `${p.trigger} trigger`, durationMs: Date.now() - t0 });
    return;
  }
  const runRef = { id: p.run.id, workflowId: p.run.workflow_id, statusColumnId: p.run.status_column_id, tableId: p.run.table_id, rowId: p.run.row_id, startedBy: p.run.started_by };
  const ref = {
    key: t.key,
    allowedRoles: t.allowed_roles,
    condition: (t.condition as never) ?? null,
    hubScope: (t.hub_scope as never) ?? null,
    requireAssignee: t.require_assignee,
    fourEyes: (t.four_eyes as { notActorOf: string } | null) ?? null,
  };
  const check = await p.services.access.transitionAccess(p.ctx, runRef, ref, p.rowValues);
  if (!check.ok) {
    p.steps.push({ stage: 'access', status: 'failed', message: check.message, durationMs: Date.now() - t0 });
    throw new PlatformError(check.code ?? 'transition_role', check.message ?? `You cannot perform "${t.key}".`);
  }
  p.steps.push({ stage: 'access', status: 'passed', durationMs: Date.now() - t0 });
}
