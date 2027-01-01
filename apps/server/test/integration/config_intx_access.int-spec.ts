// The report and access operations compose inside ONE caller-owned `withDdl` transaction (their `…InTx` helpers): no permission check, the
// access-cache invalidation handed back as post-commit work instead of run, everything rolling back with the caller. The first caller is the
// config apply. Fictional data only.
import type { ReportDefinition, TableMeta } from '@wb/types';
import { runWithRequestContext, type RequestContext, type TenantContext } from '../../src/common/request-context';
import type { PostCommit } from '../../src/common/post-commit';
import { runPostCommit } from '../../src/common/post-commit';
import { DbService } from '../../src/db/db.service';
import { GrantsService } from '../../src/modules/access/grants.service';
import { WorkflowAccessService } from '../../src/modules/access/workflow-access.service';
import { ReportAccessService } from '../../src/modules/reports/report-access';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { withRole } from '../../src/modules/tables/ddl/ddl-executor';
import { makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

type Tx = Parameters<Parameters<DbService['withDdl']>[2]>[0];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEF: ReportDefinition = {
  version: 1,
  source: { kind: 'table', table: 'trips' },
  joins: [],
  filters: [],
  dimensions: [{ key: 'hub', label: 'Hub', ref: 'hub' }],
  measures: [{ key: 'km', label: 'Km', fn: 'sum', ref: 'km' }],
};
const DEF2: ReportDefinition = { ...DEF, measures: [{ key: 'km_total', label: 'Total km', fn: 'sum', ref: 'km' }] };
const TR_ACCESS = { allowedRoles: ['member', 'clerk'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] };
const WF_GRANT = { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false };

describe('[platform] report and access helpers inside one withDdl transaction', () => {
  let t: TestApp;
  let db: DbService;
  let reports: ReportsService;
  let reportAccess: ReportAccessService;
  let grants: GrantsService;
  let wfAccess: WorkflowAccessService;
  let ws: string;
  let ctx: TenantContext;
  let orders: TableMeta;
  let moduleId: string;
  let colId: { amount: string; notes: string };
  let wfBound: WorkflowFixture;
  let n = 0;
  const key = (base: string): string => `${base}_${++n}`;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    reports = t.app.get(ReportsService);
    reportAccess = t.app.get(ReportAccessService);
    grants = t.app.get(GrantsService);
    wfAccess = t.app.get(WorkflowAccessService);
    ws = (await makeWorkspace('alice')).id;
    await adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{reports}', '{"enabled":true}'::jsonb) where id = $1`, [ws]);
    // 'owner' as the first role: rule 7 (a caller can only grant roles they may) is satisfied, as for the applying owner
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-cfg-access' };
    await makeTable(ws, 'alice', 'trips', [colReq('text', { key: 'hub' }), colReq('number', { key: 'km' })]);
    orders = await makeAccessTable(ws, 'orders', { stage: 'status', amount: 'number', notes: 'text' });
    moduleId = orders.table.moduleId;
    colId = { amount: orders.columnsByKey.get('amount')!.id, notes: orders.columnsByKey.get('notes')!.id };
    wfBound = await makeWorkflowFixture(ws, {
      status: 'draft',
      states: ['draft', 'done'],
      transitions: [{ key: 'go', allowedRoles: ['member'] }],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    await addRole(ws, 'clerk', []);
  }, 60_000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  // the config apply's shape: one withDdl transaction, metadata writes as the app role (RLS applies)
  const run = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => db.withDdl(ctx, null, (tx) => withRole(tx, 'wb_app', () => fn(tx)));
  const boom = new Error('last step failed');
  const newRole = async (): Promise<string> => {
    const k = key('role');
    await addRole(ws, k, []);
    return k;
  };
  const newWorkflow = (): Promise<WorkflowFixture> => makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
  /** A fresh catalogue table with a status column, and a draft workflow bound to it (a workflow binds to one status column of one table). */
  const boundWorkflow = async (): Promise<{ wf: WorkflowFixture; amount: string }> => {
    const tbl = await makeAccessTable(ws, key('lt'), { stage: 'status', amount: 'number' });
    const wf = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['member'] }], bindTo: { tableId: tbl.table.id, statusColumnKey: 'stage' } });
    return { wf, amount: tbl.columnsByKey.get('amount')!.id };
  };
  const newReport = async (): Promise<{ id: string; key: string }> => {
    const k = key('rep');
    const rep = await run((tx) => reports.createInTx(tx, ctx, { key: k, name: k, definition: DEF }));
    return { id: rep.report.id, key: k };
  };

  /** Rolls `act` back (a throw after it) and commits it; `observe` must show no change after the first and a change after the second. */
  const rollbackThenCommit = async (act: (tx: Tx) => Promise<unknown>, observe: () => Promise<string>): Promise<void> => {
    const before = await observe();
    await expect(run(async (tx) => { await act(tx); throw boom; })).rejects.toThrow('last step failed');
    expect(await observe()).toBe(before);
    await run(act);
    expect(await observe()).not.toBe(before);
  };

  const cacheCtx = (): RequestContext & { accessCache: Map<string, Promise<never>> } => ({ requestId: 'req-cache', actor: null, accessCache: new Map([['t', Promise.resolve(undefined as never)]]) });

  // --- observers (admin connection, outside the transactions under test) ---
  const one = async (text: string, params: unknown[]): Promise<string> => (await adminSql<{ s: string }>(text, params))[0]?.s ?? '';
  const reportState = (id: string) =>
    one(`select lock_version::text || '|' || md5(definition::text) || '|' || coalesce(schedule_cron, '') || '|' || coalesce(deleted_at::text, '') s from public.reports where workspace_id = $1 and id = $2`, [ws, id]);
  const reportAccessState = (id: string) =>
    one(`select coalesce(string_agg(role_key || ':' || actions::text, ',' order by role_key), '') s from public.report_access where workspace_id = $1 and report_id = $2`, [ws, id]);
  const tableGrantState = (role: string) =>
    one(`select coalesce(string_agg(actions::text, ','), '') s from public.table_access where workspace_id = $1 and table_id = $2 and role_key = $3`, [ws, orders.table.id, role]);
  const columnState = (role: string) =>
    one(`select coalesce(string_agg(column_id || ':' || level, ','), '') s from public.column_access where workspace_id = $1 and table_id = $2 and role_key = $3`, [ws, orders.table.id, role]);
  const moduleGrantState = (role: string) =>
    one(`select coalesce(string_agg(actions::text, ','), '') s from public.module_access where workspace_id = $1 and module_id = $2 and role_key = $3`, [ws, moduleId, role]);
  const wfGrantState = (wf: string, role: string) =>
    one(`select coalesce(string_agg(can_start::text || can_view_runs::text, ','), '') s from public.workflow_access where workspace_id = $1 and workflow_id = $2 and role_key = $3`, [ws, wf, role]);
  const transitionState = (id: string) => one(`select allowed_roles::text s from public.transitions where workspace_id = $1 and id = $2`, [ws, id]);
  const lockState = (wf: string) =>
    one(`select coalesce(string_agg(state_key || ':' || column_id || ':' || level, ',' order by state_key, column_id), '') s from public.state_column_locks where workspace_id = $1 and workflow_id = $2`, [ws, wf]);
  const auditData = async (action: string, targetId: string): Promise<{ data: Record<string, unknown> }[]> =>
    adminSql(`select data from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3 order by created_at`, [ws, action, targetId]);
  const refreshRows = async (): Promise<number> => Number(await one(`select count(*)::text s from public.report_refreshes where workspace_id = $1`, [ws]));

  describe('one transaction with every report and access change', () => {
    /** A report (create, put, schedule, access) and every access helper, on `tx`; returns the post-commit work of all of them. */
    const steps = async (tx: Tx, rKey: string, role: string, wf: WorkflowFixture): Promise<{ post: PostCommit[]; reportId: string }> => {
      // the global lock order: data_tables → modules → workflow_versions → workflows → transitions → reports
      const post: PostCommit[] = [];
      post.push(...(await grants.putTableGrantInTx(tx, ctx, orders.table.id, role, { actions: ['view'], scopes: {} })).post);
      post.push(...(await grants.putColumnAccessInTx(tx, ctx, orders.table.id, [{ columnId: colId.amount, roleKey: role, level: 'read' }])).post);
      post.push(...(await grants.putModuleGrantInTx(tx, ctx, moduleId, role, { actions: ['view'], scopes: {} })).post);
      post.push(...(await wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, role, WF_GRANT)).post);
      post.push(...(await wfAccess.putStateLocksInTx(tx, ctx, wfBound.id, [{ stateKey: 'done', columnId: colId.amount, level: 'read' }])).post);
      post.push(...(await wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, { ...TR_ACCESS, allowedRoles: ['member', role] })).post);
      const rep = await reports.createInTx(tx, ctx, { key: rKey, name: rKey, definition: DEF });
      post.push(...rep.post);
      const saved = await reports.putInTx(tx, ctx, rep.report.id, { definition: DEF2, lockVersion: rep.report.lockVersion });
      post.push(...saved.post);
      post.push(...(await reports.putScheduleInTx(tx, ctx, rep.report.id, { cron: '0 6 * * *', refreshOnChange: false })).post);
      post.push(...(await reportAccess.putInTx(tx, ctx, rep.report.id, { grants: [{ roleKey: role, actions: ['view'] }] })).post);
      return { post, reportId: rep.report.id };
    };
    const snapshot = async (rKey: string, role: string, wf: WorkflowFixture): Promise<string[]> => [
      await one(`select count(*)::text s from public.reports where workspace_id = $1 and key = $2`, [ws, rKey]),
      await tableGrantState(role),
      await columnState(role),
      await moduleGrantState(role),
      await wfGrantState(wf.id, role),
      await transitionState(wf.transitions.go),
      await lockState(wfBound.id),
      await one(`select count(*)::text s from public.report_access where workspace_id = $1 and role_key = $2`, [ws, role]),
    ];

    it('commits atomically; the post-commit work runs once, after the commit', async () => {
      const rKey = key('rep_all');
      const role = await newRole();
      const wf = await newWorkflow();
      const before = await snapshot(rKey, role, wf);
      const rc = cacheCtx();
      const post = await runWithRequestContext(rc, () => run(async (tx) => (await steps(tx, rKey, role, wf)).post));
      expect(rc.accessCache.size).toBe(1); // nothing cleared the cache inside the transaction
      const after = await snapshot(rKey, role, wf);
      expect(after.map((v, i) => v !== before[i])).toEqual(after.map(() => true));
      expect(post.length).toBeGreaterThan(0);
      let ran = 0;
      const counted = post.map((p): PostCommit => ({ name: p.name, run: async () => { ran++; await p.run(); } }));
      expect((await runWithRequestContext(rc, () => runPostCommit(counted))).every((r) => r.ok)).toBe(true);
      expect(ran).toBe(post.length);
      expect(rc.accessCache.size).toBe(0); // the invalidation ran after the commit
      expect(await refreshRows()).toBe(0); // no build was queued
    });

    it('rolls back everything when the last step throws, and runs no post-commit work', async () => {
      const rKey = key('rep_gone');
      const role = await newRole();
      const wf = await newWorkflow();
      const before = await snapshot(rKey, role, wf);
      const rc = cacheCtx();
      const handed: PostCommit[] = [];
      let ran = 0;
      await expect(
        runWithRequestContext(rc, () =>
          run(async (tx) => {
            const out = await steps(tx, rKey, role, wf);
            handed.push(...out.post.map((p): PostCommit => ({ name: p.name, run: async () => { ran++; await p.run(); } })));
            throw boom;
          }),
        ),
      ).rejects.toThrow('last step failed');
      expect(handed.length).toBeGreaterThan(0); // there was post-commit work to hand back ...
      expect(ran).toBe(0); // ... and nobody ran it
      expect(rc.accessCache.size).toBe(1); // the cache is untouched
      expect(await snapshot(rKey, role, wf)).toEqual(before);
      expect(await refreshRows()).toBe(0);
      expect((await auditData('access.table', orders.table.id)).filter((a) => (a.data as { roleKey?: string }).roleKey === role)).toEqual([]);
    });
  });

  describe('every entry point commits and rolls back', () => {
    it('ReportsService.createInTx', async () => {
      const k = key('rep_c');
      await rollbackThenCommit((tx) => reports.createInTx(tx, ctx, { key: k, name: k, definition: DEF }), () => one(`select count(*)::text s from public.reports where workspace_id = $1 and key = $2`, [ws, k]));
    });
    it('ReportsService.putInTx', async () => {
      const r = await newReport();
      await rollbackThenCommit((tx) => reports.putInTx(tx, ctx, r.id, { definition: DEF2, lockVersion: 0 }), () => reportState(r.id));
    });
    it('ReportsService.putScheduleInTx', async () => {
      const r = await newReport();
      await rollbackThenCommit((tx) => reports.putScheduleInTx(tx, ctx, r.id, { cron: '30 5 * * *', refreshOnChange: false }), () => reportState(r.id));
    });
    it('ReportsService.deleteInTx', async () => {
      const r = await newReport();
      await rollbackThenCommit((tx) => reports.deleteInTx(tx, ctx, r.id), () => reportState(r.id));
      expect((await auditData('report.delete', r.id)).length).toBe(1); // the rolled-back attempt left no audit row
    });
    it('ReportAccessService.putInTx', async () => {
      const r = await newReport();
      await rollbackThenCommit((tx) => reportAccess.putInTx(tx, ctx, r.id, { grants: [{ roleKey: 'clerk', actions: ['view'] }] }), () => reportAccessState(r.id));
    });
    it('GrantsService.putTableGrantInTx', async () => {
      const role = await newRole();
      await rollbackThenCommit((tx) => grants.putTableGrantInTx(tx, ctx, orders.table.id, role, { actions: ['view', 'edit'], scopes: {} }), () => tableGrantState(role));
    });
    it('GrantsService.deleteTableGrantInTx', async () => {
      const role = await newRole();
      await adminSql(`insert into public.table_access (workspace_id, table_id, role_key, actions, scopes) values ($1, $2, $3, '{view}', '{}')`, [ws, orders.table.id, role]);
      await rollbackThenCommit((tx) => grants.deleteTableGrantInTx(tx, ctx, orders.table.id, role), () => tableGrantState(role));
    });
    it('GrantsService.putColumnAccessInTx', async () => {
      const role = await newRole();
      await rollbackThenCommit((tx) => grants.putColumnAccessInTx(tx, ctx, orders.table.id, [{ columnId: colId.notes, roleKey: role, level: 'hidden' }]), () => columnState(role));
    });
    it('GrantsService.putModuleGrantInTx', async () => {
      const role = await newRole();
      await rollbackThenCommit((tx) => grants.putModuleGrantInTx(tx, ctx, moduleId, role, { actions: ['view'], scopes: {} }), () => moduleGrantState(role));
    });
    it('WorkflowAccessService.putWorkflowGrantInTx', async () => {
      const role = await newRole();
      const wf = await newWorkflow();
      await rollbackThenCommit((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, role, WF_GRANT), () => wfGrantState(wf.id, role));
    });
    it('WorkflowAccessService.putTransitionAccessInTx', async () => {
      const wf = await newWorkflow();
      await rollbackThenCommit((tx) => wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, TR_ACCESS), () => transitionState(wf.transitions.go));
    });
    it('WorkflowAccessService.putStateLocksInTx', async () => {
      const { wf, amount } = await boundWorkflow();
      await rollbackThenCommit((tx) => wfAccess.putStateLocksInTx(tx, ctx, wf.id, [{ stateKey: 'done', columnId: amount, level: 'hidden' }]), () => lockState(wf.id));
    });
  });

  describe('post-commit work and role bases', () => {
    it('every access helper hands back non-empty post-commit work that has not run, and it clears the cache only when run', async () => {
      const role = await newRole();
      const wf = await newWorkflow();
      const bound = await boundWorkflow();
      await adminSql(`insert into public.table_access (workspace_id, table_id, role_key, actions, scopes) values ($1, $2, $3, '{view}', '{}')`, [ws, orders.table.id, role]);
      const helpers: [string, (tx: Tx) => Promise<{ post: PostCommit[] }>][] = [
        ['putTableGrantInTx', (tx) => grants.putTableGrantInTx(tx, ctx, orders.table.id, role, { actions: ['edit'], scopes: {} })],
        ['deleteTableGrantInTx', (tx) => grants.deleteTableGrantInTx(tx, ctx, orders.table.id, role)],
        ['putColumnAccessInTx', (tx) => grants.putColumnAccessInTx(tx, ctx, orders.table.id, [{ columnId: colId.notes, roleKey: role, level: 'read' }])],
        ['putModuleGrantInTx', (tx) => grants.putModuleGrantInTx(tx, ctx, moduleId, role, { actions: ['view'], scopes: {} })],
        ['putWorkflowGrantInTx', (tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, role, WF_GRANT)],
        ['putTransitionAccessInTx', (tx) => wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, TR_ACCESS)],
        ['putStateLocksInTx', (tx) => wfAccess.putStateLocksInTx(tx, ctx, bound.wf.id, [{ stateKey: 'done', columnId: bound.amount, level: 'read' }])],
      ];
      for (const [name, call] of helpers) {
        const rc = cacheCtx();
        const post = await runWithRequestContext(rc, () => run(async (tx) => (await call(tx)).post));
        expect([name, post.length, post.every((p) => p.name === 'access-cache-invalidate')]).toEqual([name, 1, true]);
        expect([name, rc.accessCache.size]).toEqual([name, 1]); // returned, not run
        await runWithRequestContext(rc, () => runPostCommit(post));
        expect([name, rc.accessCache.size]).toEqual([name, 0]);
      }
    });
    it('ReportsService.deleteInTx works from a withTenant (wb_app) base as well as from the withDdl base', async () => {
      const r = await newReport();
      await db.withTenant(ctx, (tx) => reports.deleteInTx(tx, ctx, r.id));
      expect(await reportState(r.id)).toMatch(/\|20\d\d-/);
      expect((await auditData('report.delete', r.id)).length).toBe(1);
    });
    it('ReportAccessService.putInTx with overrides on a built report: the rebuild is queued on commit, none on rollback', async () => {
      const r = await newReport();
      await adminSql(`update public.reports set live_definition = definition, status = 'ready' where workspace_id = $1 and id = $2`, [ws, r.id]);
      const queued = () =>
        one(`select (select count(*) from public.report_refreshes where workspace_id = $1 and report_id = $2 and trigger = 'build' and status = 'queued')::text || ':' || (select count(*) from public.report_measure_overrides where workspace_id = $1 and report_id = $2)::text s`, [ws, r.id]);
      await rollbackThenCommit(
        (tx) => reportAccess.putInTx(tx, ctx, r.id, { grants: [{ roleKey: 'clerk', actions: ['view'] }], overrides: [{ measureKey: 'km', roleKey: 'clerk', kMin: 10 }] }),
        queued,
      );
      expect(await queued()).toBe('1:1');
    });
  });

  describe('the public methods keep their behaviour', () => {
    it('a public put and delete (the route checks the permission) still work end to end', async () => {
      const k = key('rep_pub');
      const created = await reports.create(ctx, { key: k, name: k, definition: DEF });
      const saved = await reports.put(ctx, created.id, { definition: DEF2, lockVersion: created.lockVersion });
      expect(saved.report.lockVersion).toBe(created.lockVersion + 1);
      expect((await reports.putSchedule(ctx, created.id, { cron: '0 7 * * *', refreshOnChange: false })).schedule).toBe('0 7 * * *');
      await reports.delete(ctx, created.id);
      expect(await reportState(created.id)).toMatch(/\|20\d\d-/);
    });
    it('a public grant clears the request access cache after the commit', async () => {
      const role = await newRole();
      const rc: RequestContext = { requestId: 'req-pub', actor: null, accessCache: new Map([['t', Promise.resolve(undefined as never)]]) };
      await runWithRequestContext(rc, () => grants.putTableGrant(ctx, orders.table.id, role, { actions: ['view'], scopes: {} }));
      expect(rc.accessCache!.size).toBe(0);
      expect(await tableGrantState(role)).toBe('{view}');
    });
  });

  describe('a second transaction changing the object while the first waits for the lock: the first sees fresh state', () => {
    /** Holds `lockSql` in a second transaction, starts `act`, checks it is waiting, then runs `changeSql` and commits. */
    const whileLocked = async <T>(lockSql: string, changeSql: string, params: unknown[], act: () => Promise<T>): Promise<PromiseSettledResult<T>> => {
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query(lockSql, params);
        const p = act();
        const settled = Promise.allSettled([p]);
        expect(await Promise.race([settled.then(() => 'done'), sleep(600).then(() => 'waiting')])).toBe('waiting');
        await c.query(changeSql, params);
        await c.query('commit');
        return (await settled)[0];
      } catch (e) {
        await c.query('rollback').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
    };

    it('ReportsService.putInTx sees the lock version bumped meanwhile', async () => {
      const r = await newReport();
      const res = await whileLocked(
        `select 1 from public.reports where workspace_id = $1 and id = $2 for update`,
        `update public.reports set lock_version = lock_version + 1 where workspace_id = $1 and id = $2`,
        [ws, r.id],
        () => run((tx) => reports.putInTx(tx, ctx, r.id, { definition: DEF2, lockVersion: 0 })),
      );
      expect(res).toMatchObject({ status: 'rejected', reason: { code: 'conflict', details: { reason: 'stale_lock_version', lockVersion: 1 } } });
    });
    it('ReportsService.putScheduleInTx sees the report built meanwhile and schedules its next refresh', async () => {
      const r = await newReport();
      const res = await whileLocked(
        `select 1 from public.reports where workspace_id = $1 and id = $2 for update`,
        `update public.reports set live_definition = definition, status = 'ready' where workspace_id = $1 and id = $2`,
        [ws, r.id],
        () => run((tx) => reports.putScheduleInTx(tx, ctx, r.id, { cron: '0 8 * * *', refreshOnChange: false })),
      );
      expect(res.status).toBe('fulfilled');
      expect(await one(`select (next_refresh_at is not null)::text s from public.reports where workspace_id = $1 and id = $2`, [ws, r.id])).toBe('true');
    });
    it('ReportsService.deleteInTx sees the report deleted meanwhile and does not audit a second delete', async () => {
      const r = await newReport();
      const res = await whileLocked(
        `select 1 from public.reports where workspace_id = $1 and id = $2 for update`,
        `update public.reports set deleted_at = now() where workspace_id = $1 and id = $2`,
        [ws, r.id],
        () => run((tx) => reports.deleteInTx(tx, ctx, r.id)),
      );
      expect(res).toMatchObject({ status: 'rejected', reason: { code: 'not_found' } });
      expect((await auditData('report.delete', r.id)).length).toBe(0);
    });
    it('ReportsService.createInTx waits for the workspace lock and sees the quota used up meanwhile', async () => {
      const have = Number(await one(`select count(*)::text s from public.reports where workspace_id = $1 and deleted_at is null`, [ws]));
      const fill = 50 - have;
      const res = await whileLocked(
        `select pg_advisory_xact_lock(hashtextextended('reports:' || $1::text, 0))`,
        `insert into public.reports (workspace_id, key, name, definition) select $1, 'bulk_' || g, 'b', '{}'::jsonb from generate_series(1, ${fill}) g`,
        [ws],
        () => run((tx) => reports.createInTx(tx, ctx, { key: key('rep_q'), name: 'q', definition: DEF })),
      );
      await adminSql(`delete from public.reports where workspace_id = $1 and key like 'bulk\\_%'`, [ws]);
      expect(res).toMatchObject({ status: 'rejected', reason: { code: 'quota_exceeded' } });
    });
    it('ReportAccessService.putInTx sees the report deleted meanwhile', async () => {
      const r = await newReport();
      const res = await whileLocked(
        `select 1 from public.reports where workspace_id = $1 and id = $2 for update`,
        `update public.reports set deleted_at = now() where workspace_id = $1 and id = $2`,
        [ws, r.id],
        () => run((tx) => reportAccess.putInTx(tx, ctx, r.id, { grants: [{ roleKey: 'clerk', actions: ['view'] }] })),
      );
      expect(res).toMatchObject({ status: 'rejected', reason: { code: 'not_found' } });
      expect(await reportAccessState(r.id)).toBe('');
    });
    it('GrantsService.putTableGrantInTx audits the grant the other transaction made as its before', async () => {
      const role = await newRole();
      const res = await whileLocked(
        `select 1 from public.data_tables where workspace_id = $1 and id = $2 for update`,
        `insert into public.table_access (workspace_id, table_id, role_key, actions, scopes) values ($1, $2, '${role}', '{view}', '{}')`,
        [ws, orders.table.id],
        () => run((tx) => grants.putTableGrantInTx(tx, ctx, orders.table.id, role, { actions: ['edit'], scopes: {} })),
      );
      expect(res.status).toBe('fulfilled');
      const last = (await auditData('access.table', orders.table.id)).filter((a) => (a.data as { roleKey: string }).roleKey === role).at(-1)!;
      expect(last.data).toMatchObject({ before: { actions: ['view'] }, after: { actions: ['edit'] } });
    });
    it('GrantsService.deleteTableGrantInTx deletes the grant the other transaction made', async () => {
      const role = await newRole();
      const res = await whileLocked(
        `select 1 from public.data_tables where workspace_id = $1 and id = $2 for update`,
        `insert into public.table_access (workspace_id, table_id, role_key, actions, scopes) values ($1, $2, '${role}', '{view}', '{}')`,
        [ws, orders.table.id],
        () => run((tx) => grants.deleteTableGrantInTx(tx, ctx, orders.table.id, role)),
      );
      expect(res.status).toBe('fulfilled');
      expect(await tableGrantState(role)).toBe('');
    });
    it('GrantsService.putColumnAccessInTx audits the level the other transaction set as its before', async () => {
      const role = await newRole();
      const res = await whileLocked(
        `select 1 from public.data_tables where workspace_id = $1 and id = $2 for update`,
        `insert into public.column_access (workspace_id, table_id, column_id, role_key, level) values ($1, $2, '${colId.notes}', '${role}', 'read')`,
        [ws, orders.table.id],
        () => run((tx) => grants.putColumnAccessInTx(tx, ctx, orders.table.id, [{ columnId: colId.notes, roleKey: role, level: 'hidden' }])),
      );
      expect(res.status).toBe('fulfilled');
      const last = (await auditData('access.column', orders.table.id)).at(-1)!;
      expect(last.data).toMatchObject({ changes: [{ roleKey: role, before: 'read', after: 'hidden' }] });
    });
    it('GrantsService.putModuleGrantInTx audits the grant the other transaction made as its before', async () => {
      const role = await newRole();
      const res = await whileLocked(
        `select 1 from public.modules where workspace_id = $1 and id = $2 for update`,
        `insert into public.module_access (workspace_id, module_id, role_key, actions, scopes) values ($1, $2, '${role}', '{view}', '{}')`,
        [ws, moduleId],
        () => run((tx) => grants.putModuleGrantInTx(tx, ctx, moduleId, role, { actions: ['edit'], scopes: {} })),
      );
      expect(res.status).toBe('fulfilled');
      const last = (await auditData('access.module', moduleId)).filter((a) => (a.data as { roleKey: string }).roleKey === role).at(-1)!;
      expect(last.data).toMatchObject({ before: { actions: ['view'] }, after: { actions: ['edit'] } });
    });
    it('WorkflowAccessService.putWorkflowGrantInTx audits the grant the other transaction made as its before', async () => {
      const role = await newRole();
      const wf = await newWorkflow();
      const res = await whileLocked(
        `select 1 from public.workflows where workspace_id = $1 and id = $2 for update`,
        `insert into public.workflow_access (workspace_id, workflow_id, role_key, can_start) values ($1, $2, '${role}', true)`,
        [ws, wf.id],
        () => run((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, role, { ...WF_GRANT, canStart: false })),
      );
      expect(res.status).toBe('fulfilled');
      const last = (await auditData('access.workflow', wf.id)).at(-1)!;
      expect(last.data).toMatchObject({ before: { canStart: true }, after: { canStart: false } });
    });
    it('WorkflowAccessService.putTransitionAccessInTx waits for a designer holding the version (share) and the transition row, and audits the roles that edit set as its before', async () => {
      const wf = await newWorkflow();
      const res = await whileLocked(
        `select 1 from public.workflow_versions wv join public.transitions t on t.workspace_id = wv.workspace_id and t.version_id = wv.id
          where wv.workspace_id = $1 and t.id = $2 for share of wv for update of t`,
        `update public.transitions set allowed_roles = '{member,clerk}' where workspace_id = $1 and id = $2`,
        [ws, wf.transitions.go],
        () => run((tx) => wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, { ...TR_ACCESS, allowedRoles: ['member'] })),
      );
      expect(res.status).toBe('fulfilled');
      const last = (await auditData('access.transition', wf.transitions.go)).at(-1)!;
      expect(last.data).toMatchObject({ before: { allowedRoles: ['member', 'clerk'] } });
    });
    it('WorkflowAccessService.putTransitionAccessInTx waits for the workflow row and audits the roles the other transaction set as its before', async () => {
      const wf = await newWorkflow();
      const res = await whileLocked(
        `select 1 from public.workflows where workspace_id = $1 and id = $2 for update`,
        `update public.transitions set allowed_roles = '{member,clerk}' where workspace_id = $1 and version_id = (select id from public.workflow_versions where workspace_id = $1 and workflow_id = $2)`,
        [ws, wf.id],
        () => run((tx) => wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, { ...TR_ACCESS, allowedRoles: ['member'] })),
      );
      expect(res.status).toBe('fulfilled');
      expect((await auditData('access.transition', wf.transitions.go)).at(-1)!.data).toMatchObject({ before: { allowedRoles: ['member', 'clerk'] } });
    });
    it('WorkflowAccessService.putWorkflowGrantInTx waits for a publish holding the draft version row, before it takes the workflow row', async () => {
      const role = await newRole();
      const wf = await newWorkflow();
      const res = await whileLocked(
        `select 1 from public.workflow_versions where workspace_id = $1 and id = $2 for update`,
        `insert into public.workflow_access (workspace_id, workflow_id, role_key, can_start) select $1, workflow_id, '${role}', true from public.workflow_versions where workspace_id = $1 and id = $2`,
        [ws, wf.versionId],
        () => run((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, role, { ...WF_GRANT, canStart: false })),
      );
      expect(res.status).toBe('fulfilled');
      expect((await auditData('access.workflow', wf.id)).at(-1)!.data).toMatchObject({ before: { canStart: true }, after: { canStart: false } });
    });
    it('WorkflowAccessService.putStateLocksInTx waits for a publish holding the draft version row, before it takes the workflow row', async () => {
      const { wf, amount } = await boundWorkflow();
      const res = await whileLocked(
        `select 1 from public.workflow_versions where workspace_id = $1 and id = $2 for update`,
        `insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) select $1, workflow_id, 'draft', '${amount}', 'read' from public.workflow_versions where workspace_id = $1 and id = $2`,
        [ws, wf.versionId],
        () => run((tx) => wfAccess.putStateLocksInTx(tx, ctx, wf.id, [{ stateKey: 'done', columnId: amount, level: 'hidden' }])),
      );
      expect(res.status).toBe('fulfilled');
      expect(((await auditData('access.state_lock', wf.id)).at(-1)!.data as { before: unknown[] }).before).toHaveLength(1);
    });
    it('WorkflowAccessService.putTransitionAccessInTx waits for the version row and refuses a version published meanwhile', async () => {
      const wf = await newWorkflow();
      const res = await whileLocked(
        `select 1 from public.workflow_versions where workspace_id = $1 and id = $2 for update`,
        `update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`,
        [ws, wf.versionId],
        () => run((tx) => wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, TR_ACCESS)),
      );
      expect(res).toMatchObject({ status: 'rejected', reason: { code: 'workflow_locked' } });
      expect(await transitionState(wf.transitions.go)).toBe('{member}');
    });
    it('WorkflowAccessService.putStateLocksInTx audits the locks the other transaction made as its before', async () => {
      const { wf, amount } = await boundWorkflow();
      const res = await whileLocked(
        `select 1 from public.workflows where workspace_id = $1 and id = $2 for update`,
        `insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'draft', '${amount}', 'read')`,
        [ws, wf.id],
        () => run((tx) => wfAccess.putStateLocksInTx(tx, ctx, wf.id, [{ stateKey: 'done', columnId: amount, level: 'hidden' }])),
      );
      expect(res.status).toBe('fulfilled');
      const last = (await auditData('access.state_lock', wf.id)).at(-1)!;
      expect((last.data as { before: unknown[] }).before).toHaveLength(1);
      expect(await lockState(wf.id)).toBe(`done:${amount}:hidden`);
    });
  });

  describe('opposite lock orders do not deadlock', () => {
    const noDeadlock = (rs: PromiseSettledResult<unknown>[]): void => {
      for (const r of rs) {
        if (r.status === 'rejected') expect(`${(r.reason as { code?: string }).code} ${(r.reason as Error).message}`).not.toMatch(/40P01|deadlock/i);
        else expect(r.status).toBe('fulfilled');
      }
    };

    it('access: a table grant then column levels in one transaction, against column levels then a table grant', async () => {
      const role = await newRole();
      const a = run(async (tx) => {
        await grants.putTableGrantInTx(tx, ctx, orders.table.id, role, { actions: ['view'], scopes: {} });
        await sleep(500);
        return grants.putColumnAccessInTx(tx, ctx, orders.table.id, [{ columnId: colId.amount, roleKey: role, level: 'hidden' }]);
      });
      await sleep(150);
      const b = run(async (tx) => {
        await grants.putColumnAccessInTx(tx, ctx, orders.table.id, [{ columnId: colId.amount, roleKey: role, level: 'read' }]);
        return grants.putTableGrantInTx(tx, ctx, orders.table.id, role, { actions: ['edit'], scopes: {} });
      });
      noDeadlock(await Promise.allSettled([a, b]));
      expect(await columnState(role)).toContain(colId.amount);
    });
    it('workflows: a workflow grant then transition access in one transaction, against transition access then a workflow grant', async () => {
      const wf = await newWorkflow();
      const a = run(async (tx) => {
        await wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, 'clerk', WF_GRANT);
        await sleep(500);
        return wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, TR_ACCESS);
      });
      await sleep(150);
      const b = run(async (tx) => {
        await wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, { ...TR_ACCESS, allowedRoles: ['member'] });
        return wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, 'clerk', { ...WF_GRANT, canStart: false });
      });
      noDeadlock(await Promise.allSettled([a, b]));
    });
    it('reports: a definition save then access in one transaction, against access then a schedule', async () => {
      const r = await newReport();
      const a = run(async (tx) => {
        await reports.putInTx(tx, ctx, r.id, { definition: DEF2, lockVersion: 0 });
        await sleep(500);
        return reportAccess.putInTx(tx, ctx, r.id, { grants: [{ roleKey: 'clerk', actions: ['view'] }] });
      });
      await sleep(150);
      const b = run(async (tx) => {
        await reportAccess.putInTx(tx, ctx, r.id, { grants: [{ roleKey: 'clerk', actions: ['view', 'export'] }] });
        return reports.putScheduleInTx(tx, ctx, r.id, { cron: '0 9 * * *', refreshOnChange: false });
      });
      noDeadlock(await Promise.allSettled([a, b]));
      expect(await reportAccessState(r.id)).toContain('clerk');
    });

    /** A raw second transaction on the admin connection (the shape of a publish, a build swap or a table purge), steps run in order. */
    const second = async (steps: (q: (text: string, params?: unknown[]) => Promise<unknown>) => Promise<void>): Promise<void> => {
      const c = await adminClient();
      try {
        await c.query('begin');
        await steps((text, params) => c.query(text, params));
        await c.query('commit');
      } catch (e) {
        await c.query('rollback').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
    };
    /** Starts `other` (which takes its first lock at once), then `mine` 150 ms later: a cycle between them would surface as 40P01. */
    const against = async (other: Promise<unknown>, mine: () => Promise<unknown>): Promise<PromiseSettledResult<unknown>[]> => {
      await sleep(150);
      return Promise.allSettled([other, mine()]);
    };

    describe('against a publish (the version row for update, then the workflow row for update)', () => {
      const publishing = (wf: WorkflowFixture) =>
        second(async (q) => {
          await q(`select 1 from public.workflow_versions where workspace_id = $1 and id = $2 for update`, [ws, wf.versionId]);
          await sleep(700);
          await q(`select 1 from public.workflows where workspace_id = $1 and id = $2 for update`, [ws, wf.id]);
        });
      it('putTransitionAccessInTx', async () => {
        const wf = await newWorkflow();
        noDeadlock(await against(publishing(wf), () => run((tx) => wfAccess.putTransitionAccessInTx(tx, ctx, wf.transitions.go, { ...TR_ACCESS, allowedRoles: ['member', 'clerk'] }))));
        expect(await transitionState(wf.transitions.go)).toContain('clerk');
      });
      it('putWorkflowGrantInTx', async () => {
        const wf = await newWorkflow();
        noDeadlock(await against(publishing(wf), () => run((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, 'clerk', WF_GRANT))));
        expect(await wfGrantState(wf.id, 'clerk')).not.toBe('');
      });
      it('putStateLocksInTx', async () => {
        const { wf, amount } = await boundWorkflow();
        noDeadlock(await against(publishing(wf), () => run((tx) => wfAccess.putStateLocksInTx(tx, ctx, wf.id, [{ stateKey: 'done', columnId: amount, level: 'read' }]))));
        expect(await lockState(wf.id)).not.toBe('');
      });
    });

    describe('reports against the other kinds', () => {
      // a table purge holds data_tables, then the reports rows it breaks (`#breakDependentReports`)
      const purging = (reportId: string) =>
        second(async (q) => {
          await q(`select 1 from public.data_tables where workspace_id = $1 and id = $2 for update`, [ws, orders.table.id]);
          await sleep(700);
          await q(`select 1 from public.reports where workspace_id = $1 and id = $2 for update`, [ws, reportId]);
        });
      it('a report helper then another report helper in one transaction, against a table purge: the report helpers take no table lock under the report row', async () => {
        const r = await newReport();
        noDeadlock(
          await against(purging(r.id), () =>
            run(async (tx) => {
              await reports.putInTx(tx, ctx, r.id, { definition: DEF2, lockVersion: 0 });
              await sleep(1000);
              return reportAccess.putInTx(tx, ctx, r.id, { grants: [{ roleKey: 'clerk', actions: ['view'] }] });
            }),
          ),
        );
        expect(await reportAccessState(r.id)).toContain('clerk');
      });
      it('a table grant then a report save in one transaction (the global order), against a table purge', async () => {
        const r = await newReport();
        const role = await newRole();
        noDeadlock(
          await against(purging(r.id), () =>
            run(async (tx) => {
              await grants.putTableGrantInTx(tx, ctx, orders.table.id, role, { actions: ['view'], scopes: {} });
              await sleep(300);
              return reports.putInTx(tx, ctx, r.id, { definition: DEF2, lockVersion: 0 });
            }),
          ),
        );
        expect(await tableGrantState(role)).toBe('{view}');
      });
      it('a report save then a delete in one transaction, against a build swap (advisory lock, then the row): no inversion', async () => {
        const r = await newReport();
        const swapping = () =>
          second(async (q) => {
            await q(`select pg_advisory_xact_lock(hashtextextended('report:' || $1::text, 0))`, [r.id]);
            await q(`select 1 from public.reports where workspace_id = $1 and id = $2 for update`, [ws, r.id]);
          });
        noDeadlock(
          await Promise.allSettled([
            run(async (tx) => {
              await reports.putInTx(tx, ctx, r.id, { definition: DEF2, lockVersion: 0 });
              await sleep(700);
              return reports.deleteInTx(tx, ctx, r.id);
            }),
            (async () => {
              await sleep(150);
              return swapping();
            })(),
          ]),
        );
        expect(await reportState(r.id)).toMatch(/\|20\d\d-/);
      });
    });
  });


  describe('the transaction must have been opened for the context workspace', () => {
    // a context of ANOTHER workspace than the one the transaction was opened for: refused before any read or write
    let other: TenantContext;
    beforeAll(() => {
      other = { ...ctx, workspaceId: '00000000-0000-4000-8000-0000000000aa' };
    });
    const mismatch = (rejects: Promise<unknown>) => expect(rejects).rejects.toMatchObject({ name: 'TxWorkspaceMismatchError', code: 'internal' });
    it('access and report helpers throw TxWorkspaceMismatchError and write nothing', async () => {
      const role = await newRole();
      const wf = await newWorkflow();
      const r = await newReport();
      const rKey = key('rep_mm');
      await mismatch(run((tx) => grants.putTableGrantInTx(tx, other, orders.table.id, role, { actions: ['view'], scopes: {} })));
      await mismatch(run((tx) => grants.deleteTableGrantInTx(tx, other, orders.table.id, role)));
      await mismatch(run((tx) => grants.putColumnAccessInTx(tx, other, orders.table.id, [{ columnId: colId.amount, roleKey: role, level: 'read' }])));
      await mismatch(run((tx) => grants.putModuleGrantInTx(tx, other, moduleId, role, { actions: ['view'], scopes: {} })));
      await mismatch(run((tx) => wfAccess.putWorkflowGrantInTx(tx, other, wf.id, role, WF_GRANT)));
      await mismatch(run((tx) => wfAccess.putTransitionAccessInTx(tx, other, wf.transitions.go, TR_ACCESS)));
      await mismatch(run((tx) => wfAccess.putStateLocksInTx(tx, other, wfBound.id, [])));
      await mismatch(run((tx) => reportAccess.putInTx(tx, other, r.id, { grants: [{ roleKey: role, actions: ['view'] }] })));
      await mismatch(run((tx) => reports.createInTx(tx, other, { key: rKey, name: rKey, definition: DEF })));
      await mismatch(run((tx) => reports.putInTx(tx, other, r.id, { definition: DEF2, lockVersion: 0 })));
      await mismatch(run((tx) => reports.putScheduleInTx(tx, other, r.id, { cron: '0 6 * * *', refreshOnChange: false })));
      await mismatch(run((tx) => reports.deleteInTx(tx, other, r.id)));
      expect(await tableGrantState(role)).toBe('');
      expect(await columnState(role)).toBe('');
      expect(await moduleGrantState(role)).toBe('');
      expect(await wfGrantState(wf.id, role)).toBe('');
      expect(await reportAccessState(r.id)).toBe('');
      expect(await one(`select count(*)::text s from public.reports where workspace_id = $1 and key = $2`, [ws, rKey])).toBe('0');
      expect(await reportState(r.id)).toMatch(/^0\|[0-9a-f]+\|\|$/);
      expect(await transitionState(wf.transitions.go)).toBe('{member}');
    });
    it('the same helper with the right context still works (public paths unaffected)', async () => {
      const role = await newRole();
      await run((tx) => grants.putTableGrantInTx(tx, ctx, orders.table.id, role, { actions: ['view'], scopes: {} }));
      expect(await tableGrantState(role)).toBe('{view}');
    });
  });

  describe('rule 7 through the InTx helpers: a non-admin member with a limited role', () => {
    // base role member holding 'clerk': may not change access for 'clerk' (or 'member'); owner ctx above would pass
    let limited: TenantContext;
    beforeAll(() => {
      limited = { ...ctx, actor: { kind: 'user', userId: SEED.users.alice, roles: ['member', 'clerk'], attributes: {} } };
    });
    const refused = (p: Promise<unknown>, key: string) => expect(p).rejects.toMatchObject({ code: 'not_grantable', details: { key } });
    it('table, column, module and workflow grants for a held role get not_grantable and write nothing', async () => {
      const wf = await newWorkflow();
      await refused(run((tx) => grants.putTableGrantInTx(tx, limited, orders.table.id, 'clerk', { actions: ['view'], scopes: {} })), 'clerk');
      await refused(run((tx) => grants.putModuleGrantInTx(tx, limited, moduleId, 'member', { actions: ['view'], scopes: {} })), 'member');
      await refused(run((tx) => grants.deleteTableGrantInTx(tx, limited, orders.table.id, 'clerk')), 'clerk');
      await refused(run((tx) => grants.putColumnAccessInTx(tx, limited, orders.table.id, [{ columnId: colId.amount, roleKey: 'clerk', level: 'hidden' }])), 'clerk');
      await refused(run((tx) => wfAccess.putWorkflowGrantInTx(tx, limited, wf.id, 'clerk', WF_GRANT)), 'clerk');
      expect(await tableGrantState('clerk')).toBe('');
      expect(await moduleGrantState('member')).toBe('');
      expect(await columnState('clerk')).toBe('');
      expect(await wfGrantState(wf.id, 'clerk')).toBe('');
    });
    it('a role the caller does not hold passes rule 7 (the control)', async () => {
      const role = await newRole();
      await run((tx) => grants.putTableGrantInTx(tx, limited, orders.table.id, role, { actions: ['view'], scopes: {} }));
      expect(await tableGrantState(role)).toBe('{view}');
    });
    it('a non-user actor is refused with forbidden by the grant helpers (documented), not by putStateLocksInTx', async () => {
      const sys: TenantContext = { ...ctx, actor: { kind: 'system', userId: null, roles: [], attributes: {} } };
      await expect(run((tx) => grants.putTableGrantInTx(tx, sys, orders.table.id, 'clerk', { actions: ['view'], scopes: {} }))).rejects.toMatchObject({ code: 'forbidden' });
    });
  });

});
