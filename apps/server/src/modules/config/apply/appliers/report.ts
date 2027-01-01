import type { ReportFile } from '@wb/config-format';
import type { ReportAccessPutRequest, ReportCreateRequest, ReportDefinitionPutRequest, ReportScheduleRequest } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import type { ApplyEnv, KindApplier } from '../kind-applier';
import { asApp, same } from './util';

const unmet = (reason: string): PlatformError => new PlatformError('conflict', 'The workspace does not hold what this report change needs', { reason });

const scheduleOf = (r: ReportFile): ReportScheduleRequest => ({ cron: r.schedule, refreshOnChange: r.refreshOnChange, debounceSeconds: r.debounceSeconds });
const accessOf = (r: ReportFile): ReportAccessPutRequest => ({
  grants: (r.access?.grants ?? []).map((g) => ({ roleKey: g.role, actions: g.actions })),
  overrides: (r.access?.overrides ?? []).map((o) => ({ measureKey: o.measure, roleKey: o.role, kMin: o.kMin })),
});

async function rowOf(env: ApplyEnv, key: string): Promise<{ id: string; lockVersion: number }> {
  const r = await asApp(env, async () => (await sql<{ id: string; lock_version: number }>`select id, lock_version from public.reports where workspace_id = ${env.ctx.workspaceId}::uuid and key = ${key} and deleted_at is null`.execute(env.tx)).rows[0]);
  if (!r) throw unmet('report_unknown');
  return { id: r.id, lockVersion: Number(r.lock_version) };
}

/**
 * The grants and overrides the package cannot hold (an owner's or an admin's: the export leaves them out): they stay as they are, because the
 * access helper replaces the whole set. Read as stored; roles and measure keys only.
 */
async function keptAccess(env: ApplyEnv, id: string): Promise<{ grants: ReportAccessPutRequest['grants']; overrides: NonNullable<ReportAccessPutRequest['overrides']> }> {
  const ws = env.ctx.workspaceId;
  return asApp(env, async () => {
    const g = await sql<{ role_key: string; actions: string[] }>`select role_key, actions from public.report_access where workspace_id = ${ws}::uuid and report_id = ${id}::uuid and role_key in ('owner', 'admin')`.execute(env.tx);
    const o = await sql<{ measure_key: string; role_key: string; k_min: number | null }>`select measure_key, role_key, k_min from public.report_measure_overrides where workspace_id = ${ws}::uuid and report_id = ${id}::uuid and role_key in ('owner', 'admin')`.execute(env.tx);
    return {
      grants: g.rows.map((r) => ({ roleKey: r.role_key, actions: r.actions })) as ReportAccessPutRequest['grants'],
      overrides: o.rows.map((r) => ({ measureKey: r.measure_key, roleKey: r.role_key, kMin: r.k_min })),
    };
  });
}

async function putAccess(env: ApplyEnv, id: string, d: ReportFile): Promise<void> {
  const want = accessOf(d);
  const kept = await keptAccess(env, id);
  const { post } = await asApp(env, () => env.svc.reportAccess.putInTx(env.tx, env.ctx, id, { grants: [...want.grants, ...kept.grants], overrides: [...(want.overrides ?? []), ...kept.overrides] }));
  env.st.addPost(post);
}

/**
 * Reports by key (the live definition, the schedule and the access). A report has no versions: a new one is created, scheduled and given its
 * access; a changed one is updated by part (the definition with the stored lock version, the schedule, the access: only the parts that differ);
 * a removed one is deleted by the service's own helper (it switches roles itself, so it is not wrapped). The name and description of a report
 * have no update helper: a change of one is refused. Nothing builds a report here: the package describes the definition, and a built report
 * is rebuilt by a person (known limit: a built report exports its built definition, so a changed draft converges after the next build).
 */
export const reportApplier: KindApplier = {
  kind: 'report',
  unsupported(c, { current, desired }) {
    if (c.op === 'remove') return undefined;
    if (c.op === 'rename') return 'report_rename';
    const d = desired.reports[c.key];
    const cur = current.reports[c.key];
    if (c.op === 'change' && d && cur && (cur.name !== d.name || (cur.description ?? null) !== (d.description ?? null))) return 'report_header_change';
    return undefined;
  },
  async apply(change, env) {
    const { st, svc, tx, ctx } = env;
    const key = change.key;
    if (change.op === 'remove') {
      const { id } = await rowOf(env, key);
      st.addPost((await svc.reports.deleteInTx(tx, ctx, id)).post);
      return;
    }
    const d = st.desired.reports[key];
    if (!d) return;
    if (change.op === 'add') {
      const created = await asApp(env, () =>
        svc.reports.createInTx(tx, ctx, { key, name: d.name, ...(d.description ? { description: d.description } : {}), definition: d.definition } as ReportCreateRequest),
      );
      st.addPost(created.post);
      const id = created.report.id;
      st.addPost((await asApp(env, () => svc.reports.putScheduleInTx(tx, ctx, id, scheduleOf(d)))).post);
      if (d.access && (d.access.grants.length > 0 || d.access.overrides.length > 0)) await putAccess(env, id, d);
      return;
    }
    const cur = st.current.reports[key];
    if (!cur) throw unmet('report_unknown');
    const { id, lockVersion } = await rowOf(env, key);
    if (!same(cur.definition, d.definition)) st.addPost((await asApp(env, () => svc.reports.putInTx(tx, ctx, id, { definition: d.definition, lockVersion } as ReportDefinitionPutRequest))).post);
    if (!same(scheduleOf(cur), scheduleOf(d))) st.addPost((await asApp(env, () => svc.reports.putScheduleInTx(tx, ctx, id, scheduleOf(d)))).post);
    if (!same(accessOf(cur), accessOf(d))) await putAccess(env, id, d);
  },
};
