import { buildRefGraph, objectId, type Change } from '@wb/config-format';
import type { CheckFinding } from '@wb/types';
import { sql } from 'kysely';
import type { PlanCheck } from '../plan/checks';
import { finding } from './finding';
import { MAPPING_COLUMN_PATH } from './inflow-mapping.check';

/**
 * A reference of the package that names an object it does not hold, and a removed object that data still points at.
 *
 * `unresolved_ref` (check `references`, a fact of the package: never acceptable) is the reference graph of the desired package. `wb lint` and the plan's own package
 * pass report the same edges first (and stop the plan), so this finding appears when the desired state differs from the parsed one; it is the defence behind them.
 *
 * `removed_but_referenced` (check `live_references`: acceptable only where the environment lets a person accept a data risk) is a workflow the package drops while a
 * status column of the workspace is still bound to it. Removed objects that the package's own files reference are `unresolved_ref` already; this reads the operational
 * data (the live columns), so it also catches a status column the package does not hold (a table or column left out of the files: the conformance case), and a column
 * or table the same plan drops (an apply's order of removing a workflow and the table it drives is not proven, so it fails closed).
 *
 * Covered: status-bound columns. NOT covered yet (spec 4.1 also lists them; follow-up): a removed column, function, rule, connector operation, form, role or config-data
 * row that a target-only object still points at. Task 19's `connector_in_use` and `config_row_linked` cover the connector and config-row cases from the data side.
 */
export const referencesCheck: PlanCheck = {
  name: 'references',
  async run(i) {
    const out: CheckFinding[] = [];
    const graph = buildRefGraph(i.desired);
    const seen = new Set<string>();
    for (const e of graph.edges) {
      if (graph.nodes.has(e.to) || MAPPING_COLUMN_PATH.test(`${e.file}#${e.at.join('.')}`)) continue;
      const k = `${e.from}\u0000${e.to}\u0000${e.via}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(finding('references', 'blocks', e.from, 'unresolved_ref', `Refers to ${e.to}, which the package does not hold (${e.file})`, 1));
    }
    out.push(...(await removedButReferenced(i)));
    return out;
  },
};

async function removedButReferenced(i: Parameters<PlanCheck['run']>[0]): Promise<CheckFinding[]> {
  const gone = i.changes.filter((c: Change) => c.kind === 'workflow' && c.op === 'remove').map((c) => c.key);
  if (gone.length === 0) return [];
  const rows = (
    await sql<{ wf: string; t: string; c: string }>`
      select w.key wf, t.key t, c.key c
      from public.data_columns c
      join public.data_tables t on t.id = c.table_id and t.workspace_id = c.workspace_id
      join public.workflows w on w.id = c.status_workflow_id and w.workspace_id = c.workspace_id
      where c.workspace_id = ${i.ctx.workspaceId}::uuid and w.key = any (${gone}::text[]) and c.deleted_at is null and t.archived_at is null
      order by w.key, t.key, c.position`.execute(i.tx)
  ).rows;
  const by = new Map<string, string[]>();
  // a column or table the same plan drops is still reported: the order in which an apply removes a workflow and the table it drives is not proven, so this fails closed
  // (remove the column in one plan, the workflow in the next; the data-safety checks judge the column's data)
  for (const r of rows) {
    by.set(r.wf, [...(by.get(r.wf) ?? []), `${r.t}.${r.c}`]);
  }
  return [...by].map(([wf, cols]) =>
    finding('live_references', 'blocks', objectId('workflow', wf), 'removed_but_referenced', `${cols.length} status columns of the workspace are still bound to this workflow; unbind or remove them first`, cols.length, cols),
  );
}
