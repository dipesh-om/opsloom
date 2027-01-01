import type { FunctionDetailDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

export type UsedBy = FunctionDetailDTO['usedBy'][number];

/** Any object anywhere in the document that is a `FunctionRef` to this function (lax mode: arrays are unwrapped). */
const REF_PATH = '$.** ? (@.functionId == $fid)';

/**
 * Where a function is referenced (Track L Task 5): transition checks and transforms, emitter transforms, form
 * definitions (`rules.function` of fields, and any other `FunctionRef` in the definition) and Inflow sync mappings,
 * each scanned with `jsonb_path_exists` for a `FunctionRef` whose `functionId` is this function. Versions that were
 * archived (workflow or form) are left out. `name` is the transition/form/sync name; emitters have none, so their
 * `target`. `versionId` is the workflow version (transitions, emitters) or form version (forms); syncs are unversioned.
 * Confined to the function's own workspace (a reference from another workspace cannot be a real one), and runs in the
 * caller's tenant transaction, so RLS applies as well.
 */
export async function usedBy(tx: Transaction<DB>, functionId: string): Promise<UsedBy[]> {
  const vars = JSON.stringify({ fid: functionId });
  const refs = (col: ReturnType<typeof sql.ref>) => sql`jsonb_path_exists(${col}, ${REF_PATH}::jsonpath, ${vars}::jsonb)`;
  const r = await sql<UsedBy>`
    with fn as (select workspace_id from public.functions where id = ${functionId}::uuid)
    select 'transition' as kind, t.id, t.name, t.version_id as "versionId"
    from public.transitions t
    join public.workflow_versions wv on wv.workspace_id = t.workspace_id and wv.id = t.version_id
    where t.workspace_id = (select workspace_id from fn)
      and wv.status <> 'archived' and (${refs(sql.ref('t.checks'))} or ${refs(sql.ref('t.transforms'))})
    union all
    select 'emitter', e.id, e.target, e.version_id
    from public.emitters e
    join public.workflow_versions wv on wv.workspace_id = e.workspace_id and wv.id = e.version_id
    where e.workspace_id = (select workspace_id from fn)
      and wv.status <> 'archived' and e.transform is not null and ${refs(sql.ref('e.transform'))}
    union all
    select 'form', f.id, f.name, fv.id
    from public.form_versions fv
    join public.forms f on f.workspace_id = fv.workspace_id and f.id = fv.form_id
    where fv.workspace_id = (select workspace_id from fn)
      and fv.status <> 'archived' and ${refs(sql.ref('fv.definition'))}
    union all
    select 'sync', s.id, s.name, null
    from public.inflow_syncs s
    where s.workspace_id = (select workspace_id from fn) and ${refs(sql.ref('s.mapping'))}
    order by 1, 3, 2, 4`.execute(tx);
  return r.rows;
}
