import type { FormCheckReport } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { lockOmitSet } from '../access/lock-omit';
import { bindingsReadRow } from '../access/state-lock-reads';
import type { TableMeta } from '@wb/types';

type Warning = FormCheckReport['warnings'][number];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const allFields = (fields: unknown[]): Record<string, unknown>[] => fields.filter(isRecord).flatMap((f) => [f, ...allFields(list(f.fields))]);

/**
 * (spec 2026-11-20-state-lock-hidden-reads, D13) A computed field runs its function as the submitting user, and forms have no `read_as`. A function that
 * reads the row (a `row` binding, or `row.` in a binding expression) computes on a MISSING value for a column the row's state hides from members, so the
 * submission can store a wrong value with no error. `hiddenByState`: per state key, the columns that state hides (locked ones and calculated ones reading
 * them). Names the field, the columns and the state(s). Pure; keys only, never a value. A warning, not a publish blocker.
 */
export function formLockReadWarnings(definition: unknown, hiddenByState: ReadonlyMap<string, ReadonlySet<string>>): Warning[] {
  if (!isRecord(definition) || hiddenByState.size === 0) return [];
  const out: Warning[] = [];
  const sections = list(definition.sections).filter(isRecord);
  for (const sec of sections) {
    for (const f of allFields(list(sec.fields))) {
      if (f.type !== 'computed' || !isRecord(f.rules) || !isRecord(f.rules.function)) continue;
      const bindings = list(f.rules.function.bindings);
      const readsRow = bindingsReadRow(bindings);
      if (!readsRow) continue;
      const states = [...hiddenByState].filter(([, cols]) => cols.size > 0).sort(([a], [b]) => a.localeCompare(b));
      if (states.length === 0) continue;
      const where = states.map(([state, cols]) => `'${state}' (${[...cols].sort().join(', ')})`).join('; ');
      out.push({
        path: `fields.${String(f.key)}`,
        message:
          `The computed field '${String(f.key)}' runs a function that reads the row, and a state hides columns from members: ${where}. ` +
          'For a member the function sees no value for them and the field can store a wrong value. A form has no read_as: move the computation to a transition transform with read_as: workflow, or take the value from a field the member may see.',
      });
    }
  }
  return out;
}

/**
 * Per state key, the columns a `hidden` lock hides for a submission of this form: the states of the transitions that use it (every state of the workflow for a
 * transition with no from-state), and the locks of the OTHER workflows bound to the table (any state: the row can be in any of them), keyed `<workflow key>/<state>`.
 */
export async function hiddenStatesOfForm(tx: Transaction<DB>, ws: string, formId: string, meta: TableMeta): Promise<Map<string, Set<string>>> {
  const rows = await sql<{ state_key: string; column_id: string }>`
    select distinct l.state_key, l.column_id
    from public.transitions t
    join public.workflow_versions v on v.workspace_id = t.workspace_id and v.id = t.version_id
    join public.workflows w on w.workspace_id = v.workspace_id and w.id = v.workflow_id and (v.status = 'draft' or v.id = w.published_version_id)
    left join public.states s on s.workspace_id = t.workspace_id and s.id = t.from_state_id
    join public.state_column_locks l on l.workspace_id = t.workspace_id and l.workflow_id = w.id and l.level = 'hidden' and (t.from_state_id is null or s.key = l.state_key)
    where t.workspace_id = ${ws}::uuid and t.form_id = ${formId}::uuid`.execute(tx);
  const usedBy = await sql<{ id: string }>`
    select distinct w.id from public.transitions t
    join public.workflow_versions v on v.workspace_id = t.workspace_id and v.id = t.version_id
    join public.workflows w on w.workspace_id = v.workspace_id and w.id = v.workflow_id
    where t.workspace_id = ${ws}::uuid and t.form_id = ${formId}::uuid`.execute(tx);
  const others = await sql<{ key: string; state_key: string; column_id: string }>`
    select w.key, l.state_key, l.column_id from public.state_column_locks l
    join public.workflows w on w.workspace_id = l.workspace_id and w.id = l.workflow_id
    where l.workspace_id = ${ws}::uuid and l.level = 'hidden' and l.workflow_id = any(${meta.table.workflows.map((b) => b.workflowId)}::uuid[])
      and l.workflow_id <> all(${usedBy.rows.map((r) => r.id)}::uuid[])`.execute(tx);
  const keyOf = new Map(meta.table.columns.map((c) => [c.id, c.key]));
  const locked = new Map<string, Set<string>>();
  const add = (state: string, columnId: string) => {
    const k = keyOf.get(columnId);
    if (k) locked.set(state, (locked.get(state) ?? new Set<string>()).add(k));
  };
  for (const r of rows.rows) add(r.state_key, r.column_id);
  for (const r of others.rows) add(`${r.key}/${r.state_key}`, r.column_id);
  return new Map([...locked].map(([state, keys]) => [state, lockOmitSet(meta, keys)]));
}
