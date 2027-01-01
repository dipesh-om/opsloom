// An engine step's write marks a refresh_on_change report dirty for any run owner, and a change refresh is then queued once the debounce is over.
import type { ReportDefinition, TableMeta } from '@wb/types';
import { ReportDTOSchema } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { PipelineService } from '../../src/modules/engine/pipeline/pipeline.service';
import type { ResolvedDefinition } from '../../src/modules/reports/definition';
import { ReportCompiler, type CompiledReport } from '../../src/modules/reports/compiler/report-compiler';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, suspend, toTableMeta } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { SEED } from '../support/tokens';

// the test-local compiler of reports_refresh: count(*) per dimension over the source table
const fakeCompiler: Pick<ReportCompiler, 'compile'> = {
  compile(def: ResolvedDefinition, metas): CompiledReport {
    const meta = metas.get(def.source.tableId) as TableMeta;
    const phys = (id: string): string => [...meta.columnsByKey.values()].find((x) => x.id === id)!.physicalName;
    const dims = def.dimensions.map((d) => `"${phys(d.ref)}" as "${d.key}"`);
    const group = def.dimensions.length ? ` group by ${def.dimensions.map((_d, i) => i + 1).join(', ')}` : '';
    const selectSql = `select ${[...dims, 'count(*)::bigint as "n"'].join(', ')} from "${meta.schema}"."${meta.physicalName}" where archived_at is null${group}`;
    return { selectSql, dimensionColumns: def.dimensions.map((d) => d.key), measureColumns: ['n'], helperColumns: [], relations: [`${meta.schema}.${meta.physicalName}`] };
  },
};
const def = (): ReportDefinition => ({
  version: 1,
  source: { kind: 'table', table: 'lines' },
  joins: [],
  filters: [],
  dimensions: [{ key: 'src', label: 'Source', ref: 'src' }],
  measures: [{ key: 'n', label: 'N', fn: 'count' }],
});

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const effect = (key: string) => ({ key, kind: 'create_row' as const, table: '', values: { src: key, emi: '{{row.emi.id}}' } });

describe('[reports] a report that refreshes on change, over a table a workflow step writes', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let emis: string;
  let splits: string;
  let jobs: string;
  let lines: string;
  let reportId: string;
  let autoWf: string;
  let jobsStatusCol: string;
  const sys = (): TenantContext => ({ workspaceId: ws, requestId: `step-write-${Math.random()}`, actor: { kind: 'system', userId: null, roles: [], attributes: {} } });
  const dirty = async (): Promise<Date | null> => (await adminSql<{ dirty_since: Date | null }>(`select dirty_since from public.reports where id = $1`, [reportId]))[0].dirty_since;
  const reset = (): Promise<unknown> => adminSql(`update public.reports set dirty_since = null where id = $1`, [reportId]);
  const lineCount = async (src: string): Promise<number> => {
    const meta = await toTableMeta((await as('alice').get(`/v1/tables/${lines}`)).body);
    const col = meta.columnsByKey.get('src')!.physicalName;
    return Number((await adminSql<{ n: string }>(`select count(*) n from "${meta.schema}"."${meta.physicalName}" where "${col}" = $1`, [src]))[0].n);
  };

  const queuedTriggersAfterDebounce = async (): Promise<string[]> => {
    // pretend the 120 s debounce and the 5-minute floor have passed, then run the due-scan the maintenance tick runs
    await adminSql(`update public.reports set dirty_since = now() - interval '10 minutes', last_refresh_at = now() - interval '10 minutes' where id = $1`, [reportId]);
    await adminSql(`update public.report_refreshes set status = 'succeeded' where report_id = $1 and status in ('queued', 'running')`, [reportId]).catch(() => undefined);
    await adminSql(`select private.enqueue_due_reports()`);
    return (await adminSql<{ trigger: string }>(`select trigger from public.report_refreshes where report_id = $1 and status = 'queued'`, [reportId])).map((r) => r.trigger);
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: ReportCompiler, useValue: fakeCompiler }] });
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'reports_mgr', ['manage_reports']);
    await adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{reports}', '{"enabled":true}'::jsonb) where id = $1`, [ws]);
    emis = (await makeTable(ws, 'alice', 'emis', [colReq('text', { key: 'code' })])).id;
    lines = (await makeTable(ws, 'alice', 'lines', [colReq('text', { key: 'src' }), colReq('link', { key: 'emi', linkTableId: emis })])).id;
    splits = (await makeTable(ws, 'alice', 'splits', [colReq('link', { key: 'emi', linkTableId: emis })])).id;
    jobs = (await makeTable(ws, 'alice', 'jobs', [colReq('link', { key: 'emi', linkTableId: emis })])).id;
    const withTable = (e: ReturnType<typeof effect>) => ({ ...e, table: lines });

    // (1) the automatic step: new -> done fires by itself when the run starts, and creates a line linked to the row's emi
    ({ workflowId: autoWf } = await makeWorkflow(ws, 'alice', {
      key: 'interest_split',
      states: [st('new', 'initial'), st('done', 'final')],
      transitions: [{ key: 'split', name: 'Split', fromStateKey: 'new', toStateKey: 'done', isAutomatic: true, commitEffects: [withTable(effect('auto'))] }],
      binding: { tableId: splits, statusColumn: { key: 'stage', label: 'Stage' } },
    }));
    // (2) a step that is fired by hand or by the engine: used for the member control and for the run of a former member
    await makeWorkflow(ws, 'alice', {
      key: 'job_flow',
      states: [st('open', 'initial'), st('closed', 'final')],
      transitions: [{ key: 'close', name: 'Close', fromStateKey: 'open', toStateKey: 'closed', commitEffects: [withTable(effect('manual'))] }],
      binding: { tableId: jobs, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    jobsStatusCol = ((await as('alice').get(`/v1/tables/${jobs}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;

    // the report: built through the API and the build job, then refresh on change
    const created = await as('bob').post(`/v1/workspaces/${ws}/reports`).send({ key: 'interest_by_car', name: 'interest_by_car', definition: def() });
    expect(created.status).toBe(201);
    reportId = ReportDTOSchema.parse(created.body).id;
    expect((await as('bob').post(`/v1/reports/${reportId}/build`).send()).status).toBe(202);
    await drainQueue('wb_maintenance');
    expect((await as('bob').put(`/v1/reports/${reportId}/schedule`).send({ cron: '0 7 * * *', refreshOnChange: true, debounceSeconds: 120 })).status).toBe(200);
    expect((await adminSql<{ status: string }>(`select status from public.reports where id = $1`, [reportId]))[0].status).toBe('ready');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const job = async (): Promise<string> => {
    const e = ((await as('alice').post(`/v1/tables/${emis}/rows`).send({ values: { code: `e${Math.random()}` } })).body as { id: string }).id;
    return ((await as('alice').post(`/v1/tables/${jobs}/rows`).send({ values: { emi: e } })).body as { id: string }).id;
  };
  const startRun = async (row: string): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${jobs}/rows/${row}/runs/${jobsStatusCol}`).send({ input: {} });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };

  test('[core] a member fires the step by hand: the line is written and the report is dirty', async () => {
    const run = await startRun(await job());
    await reset();
    expect((await as('alice').post(`/v1/runs/${run}/transitions/close`).send({ input: {} })).status).toBe(200);
    expect(await lineCount('manual')).toBeGreaterThan(0);
    expect(await dirty()).not.toBeNull();
  });

  test('[core] a schedule fan-out through a link column: the automatic step of each run writes a line, the report is dirty and a change refresh is queued', async () => {
    for (const code of ['a', 'b', 'c']) expect((await as('alice').post(`/v1/tables/${emis}/rows`).send({ values: { code } })).status).toBe(201);
    const inv = await as('alice').post(`/v1/workflows/${autoWf}/invokers`).send({
      kind: 'schedule',
      mode: 'create_row_and_start',
      tableId: splits,
      config: { cron: '0 6 1 * *', fanOut: { tableId: emis, keyTemplate: 'split:{{rowId}}:{{date}}', chunkSize: 100 } },
      inputMapping: { emi: '$.payload.rowId' },
    });
    expect(inv.status).toBe(201);
    await reset();
    await adminSql(`select private.enqueue_invoker_tick($1::uuid, $2::bigint)`, [(inv.body as { id: string }).id, Math.floor(Date.parse('2026-12-01T00:30:00Z') / 60_000)]);
    await drainQueue('wb_jobs', { maxRounds: 100 });
    const runs = await adminSql<{ status: string; started_by: string | null }>(`select status, started_by from public.workflow_runs where workflow_id = $1`, [autoWf]);
    expect(runs.length).toBeGreaterThanOrEqual(3);
    expect(runs.every((r) => r.started_by === null)).toBe(true);
    expect(runs.every((r) => r.status === 'completed')).toBe(true);
    expect(await lineCount('auto')).toBeGreaterThanOrEqual(3);
    expect(await dirty()).not.toBeNull();
    expect(await queuedTriggersAfterDebounce()).toEqual(['change']);
  });

  test('[core] a run of a suspended member, its step fired by the engine as the system actor: the report is dirty and a change refresh is queued', async () => {
    const run = await startRun(await job());
    await adminSql(`update public.workflow_runs set started_by = $2 where id = $1`, [run, SEED.users.carol]);
    await suspend(ws, 'carol');
    await reset();
    await t.app.get(PipelineService).fire(sys(), run, 'close', { input: {} }, { trigger: 'signal', grantedKey: 'close' });
    expect((await adminSql<{ status: string }>(`select status from public.workflow_runs where id = $1`, [run]))[0].status).toBe('completed');
    expect(await dirty()).not.toBeNull();
    expect(await queuedTriggersAfterDebounce()).toEqual(['change']);
  });

  test('[core] a write made while the report is still a draft marks nothing', async () => {
    const created = await as('bob').post(`/v1/workspaces/${ws}/reports`).send({ key: 'draft_report', name: 'draft_report', definition: def() });
    expect(created.status).toBe(201);
    const id = ReportDTOSchema.parse(created.body).id;
    expect((await adminSql<{ status: string; dirty_since: Date | null }>(`select status, dirty_since from public.reports where id = $1`, [id]))[0]).toMatchObject({ status: 'draft', dirty_since: null });
    const run = await startRun(await job());
    expect((await as('alice').post(`/v1/runs/${run}/transitions/close`).send({ input: {} })).status).toBe(200);
    expect((await adminSql<{ dirty_since: Date | null }>(`select dirty_since from public.reports where id = $1`, [id]))[0].dirty_since).toBeNull();
  });
});
