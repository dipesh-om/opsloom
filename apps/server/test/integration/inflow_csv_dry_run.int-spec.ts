import { type InflowConnection, type InflowRun, type InflowSync, type SignedUploadDTO, type TableDTO, type TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { InflowAlerts } from '../../src/modules/inflow/runtime/alerts';
import { failRunOfDeadMessage } from '../../src/modules/inflow/runtime/dead-letter';
import { InflowReapedWorker } from '../../src/modules/inflow/runtime/reaped.worker';
import { drainQueue } from '../support/jobs';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { putTestObject, uploadWithToken } from '../support/storage';

// CE-M6: CSV import dry run (full-file, exact counts, nothing written) and second-person approval for flagged syncs.
// RowWriter costs ~20-75 ms per row and a dry run runs the real write path (rolled back), so the default suite uses a few
// dozen rows with a 4-row chunk; the 20k-row fixture is gated behind RUN_SLOW like the real-import tier test.
const CHUNK = 4;
const slowTest = process.env.RUN_SLOW ? test : test.skip;

describe('[inflow] CSV dry run + approval', () => {
  jest.setTimeout(120_000);
  let t: TestApp;
  let ws: string;
  let table: TableDTO;
  let meta: TableMeta;
  let conn: InflowConnection;
  const col: Record<string, string> = {};
  const S = (name: string): string => `$["${name}"]`;
  const sync = (over: Partial<Parameters<typeof makeSync>[2]> = {}): Promise<InflowSync> =>
    makeSync(
      table.id,
      conn.id,
      {
        stream: 'file',
        mapping: [
          { source: S('id'), columnId: col.ext_id! },
          { source: S('name'), columnId: col.name! },
          { source: S('amount'), columnId: col.amount! },
        ],
        upsertKeyColumnId: col.ext_id!,
        ...over,
      },
      { by: 'bob' },
    );
  const upload = async (syncId: string, content: string): Promise<string> => {
    const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId, name: 'people.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    return signed.path;
  };
  const start = (user: 'alice' | 'bob' | 'carol', syncId: string, path: string, body: Record<string, unknown> = {}) => as(user).post(`/v1/inflow/syncs/${syncId}/csv`).send({ path, ...body });
  const dryRun = async (s: InflowSync, content: string, user: 'alice' | 'bob' = 'bob', timeoutMs?: number): Promise<InflowRun> => {
    const r = await start(user, s.id, await upload(s.id, content), { dryRun: true }).expect(201);
    return runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true, timeoutMs });
  };
  const realImport = async (s: InflowSync, content: string): Promise<InflowRun> => {
    const r = await start('bob', s.id, await upload(s.id, content)).expect(201);
    return runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true });
  };
  const csv = (rows: [string, string, string | number][]): string => ['id,name,amount', ...rows.map((r) => r.join(','))].join('\n') + '\n';
  const pc = (key: string): string => `"${meta.columnsByKey.get(key)!.physicalName}"`;
  const tableRows = (): Promise<{ ext_id: string; name: string; amount: string }[]> =>
    adminSql(`select ${pc('ext_id')} ext_id, ${pc('name')} name, ${pc('amount')}::text amount from ${meta.schema}.${meta.physicalName} order by 1`);
  /** Everything a real run would leave behind in the user's data. */
  const footprint = async (syncId: string): Promise<unknown> => ({
    rows: await adminSql(`select id, version, ${pc('ext_id')} k, ${pc('name')} n, ${pc('amount')}::text a, archived_at, _last_seen_sync_run from ${meta.schema}.${meta.physicalName} order by id`),
    upserted: (await adminSql(`select count(*)::int n from public.queue_outbox where message->>'kind' = 'rows.upserted' and message->'payload'->>'tableId' = $1`, [table.id]))[0],
    sync: (await adminSql(`select cursor_value from public.inflow_syncs where id = $1`, [syncId]))[0],
    quota: await adminSql(`select rows_written from public.inflow_usage where workspace_id = $1 order by day`, [ws]).catch(() => null),
  });

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, csvChunkRows: CHUNK, timeoutMs: 1500 } }] });
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    table = await makeTable(ws, 'alice', 'csv_dry', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    conn = await makeConnection(ws, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(async () => {
    // a flagged sync refuses an unflagged CSV twin on its table: every test starts from a table with no syncs
    await adminSql(`delete from public.inflow_syncs where table_id = $1`, [table.id]);
    await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
  });

  test('reports exact would-insert / would-update / unchanged / fail counts across chunks, with the error lines, and writes nothing', async () => {
    const s = await sync();
    await realImport(s, csv([['a1', 'Ann', 1], ['a2', 'Bob', 2], ['a3', 'Cy', 3]]));
    const before = await footprint(s.id);

    const file = csv([
      ['a1', 'Ann', 1], //     unchanged
      ['a2', 'Bobby', 2], //   update
      ['a3', 'Cy', 30], //     update
      ['n1', 'New1', 1], //    insert
      ['n2', 'New2', 2], //    insert (chunk 2 starts here)
      ['bad', 'Bad', 'x'], //  fails: not a number (line 7)
      ['n1', 'New1', 1], //    repeat of a key from an EARLIER CHUNK: unchanged, as a real run counts it
      ['n3', 'New3', 3], //    insert
      ['n3', 'New3b', 4], //   repeat in the same chunk: unchanged
    ]);
    const run = await dryRun(s, file);
    expect(run).toMatchObject({ dryRun: true, status: 'partial', trigger: 'csv', pages: 3, rowsInserted: 3, rowsUpdated: 2, rowsUnchanged: 3, rowsFailed: 1 });
    const errs = await adminSql<{ row_ref: unknown; reason: string }>(`select row_ref, reason from inflow_run_errors where run_id = $1`, [run.id]);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.row_ref).toMatchObject({ line: 7 });

    expect(await footprint(s.id)).toEqual(before);
    expect(await adminSql(`select 1 from public.inflow_dry_run_keys where run_id = $1`, [run.id])).toHaveLength(0); // scratch keys are gone

    // the same file for real gives the same counts the dry run promised
    const real = await realImport(s, file);
    expect(real.error).toBeNull();
    expect(real).toMatchObject({ dryRun: false, status: 'partial', rowsInserted: 3, rowsUpdated: 2, rowsUnchanged: 3, rowsFailed: 1 });
  });

  test('a dry run emits no inflow.run.* event and does not move an incremental cursor or apply the delete policy', async () => {
    const s = await sync({ onDelete: 'mark' });
    await realImport(s, csv([['d1', 'One', 1], ['d2', 'Two', 2]]));
    const eventsOf = (): Promise<unknown[]> => adminSql(`select message->>'kind' k, message->'payload'->>'syncId' s from public.queue_outbox where message->>'kind' like 'inflow.run.%' and message->'payload'->>'syncId' = $1 order by id`, [s.id]);
    const events = await eventsOf();
    const run = await dryRun(s, csv([['d1', 'One', 1]])); // d2 is absent: a real run would archive it
    expect(run).toMatchObject({ dryRun: true, status: 'succeeded', rowsUnchanged: 1 });
    expect((await adminSql(`select count(*)::int n from ${meta.schema}.${meta.physicalName} where archived_at is not null`))[0]).toEqual({ n: 0 });
    expect(await eventsOf()).toEqual(events);
  });

  test('a flagged sync refuses a direct import; a dry run is allowed; a different user approves it and the real import starts from the same file', async () => {
    const s = await sync({ requireApproval: true });
    expect(s.requireApproval).toBe(true);
    const path = await upload(s.id, csv([['f1', 'One', 1], ['f2', 'Two', 2]]));
    const direct = await start('bob', s.id, path);
    expect([direct.status, direct.body.code]).toEqual([403, 'four_eyes']);
    expect(await tableRows()).toHaveLength(0);

    const dry = await runInflowToCompletion(((await start('bob', s.id, path, { dryRun: true }).expect(201)).body as InflowRun).id, { ignoreDelay: true });
    expect(dry).toMatchObject({ dryRun: true, status: 'succeeded', rowsInserted: 2 });
    expect(await tableRows()).toHaveLength(0);

    // not the person who ran the dry run, and not someone without manage_inflow
    const self = await as('bob').post(`/v1/inflow/runs/${dry.id}/approve`);
    expect([self.status, self.body.code]).toEqual([403, 'four_eyes']);
    expect((await as('carol').post(`/v1/inflow/runs/${dry.id}/approve`)).status).toBe(403);

    const approved = await as('alice').post(`/v1/inflow/runs/${dry.id}/approve`).expect(201);
    const real = await runInflowToCompletion((approved.body as InflowRun).id, { ignoreDelay: true });
    expect(real).toMatchObject({ dryRun: false, status: 'succeeded', rowsInserted: 2 });
    expect((await tableRows()).map((r) => r.ext_id)).toEqual(['f1', 'f2']);

    // once only, and the dry run records who approved and which run it started
    const again = await as('alice').post(`/v1/inflow/runs/${dry.id}/approve`);
    expect([again.status, again.body.code]).toEqual([409, 'conflict']);
    const detail = (await as('alice').get(`/v1/inflow/runs/${dry.id}`).expect(200)).body as { run: InflowRun };
    expect(detail.run).toMatchObject({ approvedRunId: real.id });
    expect(detail.run.approvedBy).toBeTruthy();
    expect(detail.run.approvedBy).not.toBe(detail.run.startedBy);
  });

  test('only a finished dry run can be approved; an unflagged sync still imports directly', async () => {
    const s = await sync();
    const real = await realImport(s, csv([['u1', 'One', 1]]));
    const r = await as('alice').post(`/v1/inflow/runs/${real.id}/approve`);
    expect([r.status, r.body.code]).toEqual([409, 'conflict']);
    expect(await tableRows()).toHaveLength(1);
  });

  // ---- r33 review fixes ----
  const approve = (user: 'alice' | 'bob' | 'carol' | 'dave', runId: string) => as(user).post(`/v1/inflow/runs/${runId}/approve`);
  const startDry = async (user: 'alice' | 'bob', syncId: string, path: string): Promise<InflowRun> => ((await start(user, syncId, path, { dryRun: true }).expect(201)).body as InflowRun);
  const swap = (path: string, content: string): Promise<void> => putTestObject('inflow-imports', path, content, 'text/csv');

  test('BLOCKER: an upload overwritten after the dry run (same size) cannot be approved', async () => {
    const s = await sync({ requireApproval: true });
    const path = await upload(s.id, csv([['w1', 'One', 1]]));
    const dry = await runInflowToCompletion((await startDry('bob', s.id, path)).id, { ignoreDelay: true });
    expect(dry.status).toBe('succeeded');
    await swap(path, csv([['w2', 'One', 1]])); // a different file, the same length: only the generation differs
    const r = await approve('alice', dry.id);
    expect([r.status, r.body.code]).toEqual([409, 'conflict']);
    expect(r.body.message).toMatch(/replaced/);
    expect(await tableRows()).toHaveLength(0);
    expect((await adminSql(`select approved_by from inflow_runs where id = $1`, [dry.id]))[0]).toEqual({ approved_by: null });
  });

  test('BLOCKER: an upload overwritten after the approval, before the real run reads it, fails the real run with file_changed and writes nothing', async () => {
    const s = await sync({ requireApproval: true });
    const path = await upload(s.id, csv([['x1', 'One', 1], ['x2', 'Two', 2]]));
    const dry = await runInflowToCompletion((await startDry('bob', s.id, path)).id, { ignoreDelay: true });
    const real = (await approve('alice', dry.id).expect(201)).body as InflowRun;
    await swap(path, csv([['y1', 'Evil', 9], ['y2', 'Evil', 9]]));
    const done = await runInflowToCompletion(real.id, { ignoreDelay: true });
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/^file_changed:/);
    expect(await tableRows()).toHaveLength(0);
  });

  test('an upload overwritten while a dry run waits fails it with file_changed, its scratch keys go and nobody is alerted or notified', async () => {
    const s = await sync();
    const path = await upload(s.id, csv([['z1', 'One', 1]]));
    const run = await startDry('bob', s.id, path);
    await adminSql(`insert into public.inflow_dry_run_keys (workspace_id, run_id, key) values ($1, $2, 'left-over')`, [ws, run.id]);
    const notifs = (): Promise<unknown[]> => adminSql(`select 1 from public.notifications where workspace_id = $1 and kind = 'inflow'`, [ws]);
    const eventsOf = (): Promise<unknown[]> => adminSql(`select 1 from public.queue_outbox where message->>'kind' like 'inflow.run.%' and message->'payload'->>'runId' = $1`, [run.id]);
    const notifsBefore = (await notifs()).length;
    await swap(path, csv([['z9', 'Other', 1]]));
    const done = await runInflowToCompletion(run.id, { ignoreDelay: true });
    expect(done).toMatchObject({ status: 'failed', dryRun: true });
    expect(done.error).toMatch(/^file_changed:/);
    expect(await adminSql(`select 1 from public.inflow_dry_run_keys where run_id = $1`, [run.id])).toHaveLength(0);
    expect(await eventsOf()).toHaveLength(0);
    expect((await notifs()).length).toBe(notifsBefore);
  });

  test('a cancelled dry run drops its scratch keys', async () => {
    const s = await sync();
    const run = await startDry('bob', s.id, await upload(s.id, csv([['c1', 'One', 1]])));
    await adminSql(`insert into public.inflow_dry_run_keys (workspace_id, run_id, key) values ($1, $2, 'left-over')`, [ws, run.id]);
    await as('bob').post(`/v1/inflow/runs/${run.id}/cancel`).expect(201);
    expect(await adminSql(`select 1 from public.inflow_dry_run_keys where run_id = $1`, [run.id])).toHaveLength(0);
  });

  test('MAJOR: a sync changed after the dry run cannot be approved on it; a fresh dry run can; a stale dry run cannot', async () => {
    const s = await sync({ requireApproval: true });
    const path = await upload(s.id, csv([['k1', 'One', 1]]));
    const dry = await runInflowToCompletion((await startDry('bob', s.id, path)).id, { ignoreDelay: true });
    await as('alice').patch(`/v1/inflow/syncs/${s.id}`).send({ mapping: [{ source: S('id'), columnId: col.ext_id! }, { source: S('name'), columnId: col.name! }] }).expect(200);
    const r = await approve('alice', dry.id);
    expect([r.status, r.body.code]).toEqual([409, 'conflict']);
    expect(r.body.message).toMatch(/changed after this dry run/);
    expect(await tableRows()).toHaveLength(0);

    const dry2 = await runInflowToCompletion((await startDry('bob', s.id, await upload(s.id, csv([['k1', 'One', 1]])))).id, { ignoreDelay: true });
    await adminSql(`update inflow_runs set finished_at = now() - interval '25 hours' where id = $1`, [dry2.id]);
    const stale = await approve('alice', dry2.id);
    expect([stale.status, stale.body.code]).toEqual([409, 'conflict']);
    expect(stale.body.message).toMatch(/older than 24 hours/);

    const dry3 = await runInflowToCompletion((await startDry('bob', s.id, await upload(s.id, csv([['k1', 'One', 1]])))).id, { ignoreDelay: true });
    const ok = await approve('alice', dry3.id).expect(201);
    expect((await runInflowToCompletion((ok.body as InflowRun).id, { ignoreDelay: true })).status).toBe('succeeded');
  });

  test('MAJOR: the dry run of a full sync reports what a real run would archive (mark) or delete (delete)', async () => {
    for (const policy of ['mark', 'delete'] as const) {
      const s = await sync({ onDelete: policy, name: `Full ${policy}` });
      await realImport(s, csv([['m1', 'One', 1], ['m2', 'Two', 2], ['m3', 'Three', 3]]));
      const before = await footprint(s.id);
      const run = await dryRun(s, csv([['m1', 'One', 1]])); // m2 and m3 are absent
      expect(run).toMatchObject({ dryRun: true, status: 'succeeded', wouldArchive: policy === 'mark' ? 2 : null, wouldDelete: policy === 'delete' ? 2 : null });
      expect(await footprint(s.id)).toEqual(before);
      // a keep-policy sync has nothing to report
      await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
    }
    const keep = await sync({ name: 'Full keep' });
    await realImport(keep, csv([['m1', 'One', 1], ['m2', 'Two', 2]]));
    expect(await dryRun(keep, csv([['m1', 'One', 1]]))).toMatchObject({ wouldArchive: null, wouldDelete: null });
  });

  test('MAJOR: a dry run writes no function_results row for a Function transform (a real run does)', async () => {
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'dry_upper', name: 'dry_upper' }).expect(201)).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`).expect(200)).body as { id: string };
    const obj = { type: 'object', 'x-wb-type': 'object', properties: {} };
    await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: { type: 'string', 'x-wb-type': 'text' }, code: '(i) => String(i.value).toUpperCase()', tests: [] }).expect(200);
    await adminSql(`update function_versions set status = 'published', published_at = now() where id = $1`, [d.id]);
    await adminSql(`update functions set published_version_id = $2 where id = $1`, [f.id, d.id]);
    const s = await sync({ mapping: [{ source: S('id'), columnId: col.ext_id! }, { source: S('name'), columnId: col.name!, transform: { functionId: f.id, versionId: d.id, bindings: [] } }] });
    const results = async (): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int n from function_results where workspace_id = $1`, [ws]))[0]!.n;
    const before = await results();
    const dry = await dryRun(s, csv([['fn1', 'one', 1], ['fn2', 'two', 2]]));
    expect(dry).toMatchObject({ status: 'succeeded', rowsInserted: 2 });
    expect(await results()).toBe(before);
    await realImport(s, csv([['fn1', 'one', 1], ['fn2', 'two', 2]]));
    expect(await results()).toBeGreaterThan(before);
  });

  test('MAJOR: a dry run writes no function_results for an on_create Function start check either (a real run does)', async () => {
    const obj = { type: 'object', 'x-wb-type': 'object', properties: {} };
    const out = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' } }, required: ['ok'] };
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'dry_check', name: 'dry_check' }).expect(201)).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`).expect(200)).body as { id: string };
    await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: out, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: {}, expect: { ok: true } }] }).expect(200);
    await as('alice').post(`/v1/function-versions/${d.id}/publish`).expect(200);
    const tbl = await makeTable(ws, 'alice', 'csv_dry_oc', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }), colReq('text', { key: 'name', label: 'Name' })]);
    const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
    await makeWorkflow(ws, 'alice', {
      key: 'dry_oc_wf',
      states: [st('start', 'initial'), st('done', 'final')],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: tbl.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', startChecks: [{ key: 'f', label: 'f', function: { functionId: f.id, versionId: null, bindings: [] }, message: 'no', severity: 'block' }] },
    });
    const cols = Object.fromEntries(tbl.columns.map((c) => [c.key, c.id]));
    const s = await makeSync(tbl.id, conn.id, { stream: 'file', mapping: [{ source: S('id'), columnId: cols.ext_id! }, { source: S('name'), columnId: cols.name! }], upsertKeyColumnId: cols.ext_id! }, { by: 'bob' });
    const results = async (): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int n from function_results where workspace_id = $1`, [ws]))[0]!.n;
    const before = await results();
    const dry = await dryRun(s, csv([['oc1', 'one', 1], ['oc2', 'two', 2]]));
    expect(dry).toMatchObject({ status: 'succeeded', rowsInserted: 2 });
    expect(await results()).toBe(before);
    await realImport(s, csv([['oc1', 'one', 1], ['oc2', 'two', 2]]));
    expect(await results()).toBeGreaterThan(before);
  });

  test('MAJOR: requireApproval can be set by manage_inflow, cleared only by an owner or admin, and only on CSV syncs', async () => {
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'inflow_ops', 'Inflow ops', '{manage_inflow}')`, [ws]);
    await adminSql(`update public.workspace_members set role_keys = '{inflow_ops}' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    const s = await sync({ requireApproval: true });
    const patch = (user: 'alice' | 'bob' | 'carol', body: Record<string, unknown>) => as(user).patch(`/v1/inflow/syncs/${s.id}`).send(body);
    // an unrelated edit keeps the flag; the flag cannot be dropped by a non-admin even with manage_inflow
    const carol = await patch('carol', { requireApproval: false });
    expect([carol.status, carol.body.code]).toEqual([403, 'forbidden']);
    expect((await patch('alice', { name: 'Renamed' }).expect(200)).body.requireApproval).toBe(true);
    // an admin can clear it, and anyone with manage_inflow can set it again
    expect((await patch('bob', { requireApproval: false }).expect(200)).body.requireApproval).toBe(false);
    expect((await patch('bob', { requireApproval: true }).expect(200)).body.requireApproval).toBe(true);
    // a sync that does not take CSV files cannot carry it
    const rest = await makeConnection(ws, { connectorKey: 'rest', name: 'Rest', config: { baseUrl: 'http://127.0.0.1:9/x', auth: 'none' } }, { by: 'bob' });
    const bad = await as('bob').post(`/v1/tables/${table.id}/inflow/syncs`).send({ connectionId: rest.id, name: 'R', stream: 'endpoint', params: {}, filters: null, trigger: 'manual', scheduleCron: null, mapping: [], upsertKeyColumnId: null, mode: 'full', cursorField: null, onDelete: 'keep', enabled: true, requireApproval: true });
    expect([bad.status, bad.body.code]).toEqual([422, 'invalid_config']);
  });

  /** A published Function usable as a check: passes everything. */
  const passingCheckFn = async (key: string): Promise<string> => {
    const obj = { type: 'object', 'x-wb-type': 'object', properties: {} };
    const out = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' } }, required: ['ok'] };
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key }).expect(201)).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`).expect(200)).body as { id: string };
    await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: out, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: {}, expect: { ok: true } }] }).expect(200);
    await as('alice').post(`/v1/function-versions/${d.id}/publish`).expect(200);
    return f.id;
  };
  const fnCheckOf = (functionId: string) => ({ key: 'f', label: 'f', function: { functionId, versionId: null, bindings: [] }, message: 'no', severity: 'block' as const });
  const wfStates = (a: 'initial' | 'normal' | 'final', b: 'initial' | 'normal' | 'final') => [{ key: 's0', name: 's0', kind: a }, { key: 's1', name: 's1', kind: b }];
  const resultsCount = async (): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int n from function_results where workspace_id = $1`, [ws]))[0]!.n;

  test('MAJOR: Function checks nested under a dry run write no function_results: a create_row effect into another on_create table, and a fire_transition effect', async () => {
    const fn = await passingCheckFn('dry_nested_check');
    const code = (key = 'code') => colReq('text', { key, label: key });
    // (a) src row -> on_create start effect create_row into `inner` -> inner's own on_create function start check
    const inner = await makeTable(ws, 'alice', 'dry_nest_inner', [code()]);
    await makeWorkflow(ws, 'alice', { key: 'dry_nest_inner_wf', states: wfStates('initial', 'final'), transitions: [{ key: 'fin', name: 'Fin', fromStateKey: 's0', toStateKey: 's1' }], binding: { tableId: inner.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', startChecks: [fnCheckOf(fn)] } });
    // (b) a vehicle's system_only transition with a function check, fired by the src row's start effect
    const veh = await makeTable(ws, 'alice', 'dry_nest_veh', [colReq('text', { key: 'code', label: 'code', unique: true })]);
    await makeWorkflow(ws, 'alice', {
      key: 'dry_nest_veh_wf',
      states: [{ key: 'free', name: 'free', kind: 'initial' }, { key: 'taken', name: 'taken', kind: 'final' }],
      transitions: [{ key: 'take', name: 'Take', fromStateKey: 'free', toStateKey: 'taken', systemOnly: true, checks: [fnCheckOf(fn)] }],
      binding: { tableId: veh.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create' },
    });
    await as('alice').post(`/v1/tables/${veh.id}/rows`).send({ values: { code: 'V1' } }).expect(201);
    await as('alice').post(`/v1/tables/${veh.id}/rows`).send({ values: { code: 'V2' } }).expect(201);

    const src = await makeTable(ws, 'alice', 'dry_nest_src', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }), colReq('text', { key: 'vehicle', label: 'Vehicle' })]);
    await makeWorkflow(ws, 'alice', {
      key: 'dry_nest_src_wf',
      states: wfStates('initial', 'final'),
      transitions: [{ key: 'fin', name: 'Fin', fromStateKey: 's0', toStateKey: 's1' }],
      binding: {
        tableId: src.id,
        statusColumn: { key: 'stage', label: 'Stage' },
        startPolicy: 'on_create',
        startEffects: [
          { key: 'mk', kind: 'create_row', table: inner.id, values: { code: '{{row.ext_id}}' } },
          { key: 'take', kind: 'fire_transition', table: veh.id, target: { lookup: { column: 'code', value: '{{row.vehicle}}' } }, transitionKey: 'take' },
        ],
      },
    });
    const cols = Object.fromEntries(src.columns.map((c) => [c.key, c.id]));
    const s = await makeSync(src.id, conn.id, { stream: 'file', mapping: [{ source: S('id'), columnId: cols.ext_id! }, { source: S('vehicle'), columnId: cols.vehicle! }], upsertKeyColumnId: cols.ext_id! }, { by: 'bob' });
    const file = (v1: string, v2: string): string => `id,vehicle\nn1,${v1}\nn2,${v2}\n`;
    const before = await resultsCount();
    const dry = await dryRun(s, file('V1', 'V2'));
    expect(dry).toMatchObject({ status: 'succeeded', rowsInserted: 2, rowsFailed: 0 });
    expect(await resultsCount()).toBe(before);
    // no real import here: a fire_transition check's audit row is written on its own connection while the importing transaction holds the
    // fired run's row locks, so a real run would wait on itself; the dry run never writes it
  });

  const withInflowOps = async (): Promise<void> => {
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'inflow_ops', 'Inflow ops', '{manage_inflow}') on conflict do nothing`, [ws]);
    await adminSql(`update public.workspace_members set role_keys = '{inflow_ops}' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
  };
  const csvSyncBody = (name: string, over: Record<string, unknown> = {}) => ({
    connectionId: conn.id, name, stream: 'file', params: {}, filters: null, trigger: 'manual', scheduleCron: null,
    mapping: [{ source: S('id'), columnId: col.ext_id! }, { source: S('name'), columnId: col.name! }],
    upsertKeyColumnId: col.ext_id!, mode: 'full', cursorField: null, onDelete: 'keep', enabled: true, ...over,
  });

  test('MAJOR: the flag cannot be dodged by deleting the flagged sync or by adding an unflagged CSV sync beside it (owner/admin only)', async () => {
    await withInflowOps();
    const tbl = await makeTable(ws, 'alice', 'csv_dry_twin', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }), colReq('text', { key: 'name', label: 'Name' })]);
    const cols = Object.fromEntries(tbl.columns.map((c) => [c.key, c.id]));
    const body = (name: string, over: Record<string, unknown> = {}) => ({ ...csvSyncBody(name, over), mapping: [{ source: S('id'), columnId: cols.ext_id! }, { source: S('name'), columnId: cols.name! }], upsertKeyColumnId: cols.ext_id! });
    const create = (user: 'alice' | 'bob' | 'carol', b: object) => as(user).post(`/v1/tables/${tbl.id}/inflow/syncs`).send(b);
    // no flagged sync on the table yet: anyone with manage_inflow may add an unflagged one
    const plain = (await create('carol', body('plain')).expect(201)).body as InflowSync;
    // the flag is refused while an unflagged CSV sync is on the table (it would only be advisory), on create and on patch alike
    const refusedFlag = await create('carol', body('flagged0', { requireApproval: true }));
    expect([refusedFlag.status, refusedFlag.body.code, refusedFlag.body.details?.reason]).toEqual([422, 'invalid_config', 'unflagged_twin']);
    const other = (await create('carol', body('other')).expect(201)).body as InflowSync;
    const refusedPatch = await as('carol').patch(`/v1/inflow/syncs/${plain.id}`).send({ requireApproval: true });
    expect([refusedPatch.status, refusedPatch.body.details?.reason]).toEqual([422, 'unflagged_twin']);
    expect((await as('carol').delete(`/v1/inflow/syncs/${other.id}`)).status).toBe(204);
    const flagged = (await as('carol').patch(`/v1/inflow/syncs/${plain.id}`).send({ requireApproval: true }).expect(200)).body as InflowSync;
    // beside a flagged sync: an unflagged CSV sync needs owner/admin; a flagged one does not
    const twin = await create('carol', body('twin'));
    expect([twin.status, twin.body.code]).toEqual([403, 'forbidden']);
    expect((await create('carol', body('twin2', { requireApproval: true }))).status).toBe(201);
    const twin3 = (await create('bob', body('twin3')).expect(201)).body as InflowSync;
    expect((await create('carol', body('twin4', { requireApproval: true }))).status).toBe(422); // twin3 is unflagged
    // turning an existing sync into a CSV sync beside the flagged one is the same
    const rest = await makeConnection(ws, { connectorKey: 'rest', name: 'Rest twin', config: { baseUrl: 'http://127.0.0.1:9/x', auth: 'none' } }, { by: 'bob' });
    const viaRest = (await create('bob', { ...body('viarest'), connectionId: rest.id, stream: 'endpoint', mapping: [], upsertKeyColumnId: null }).expect(201)).body as InflowSync;
    const move = await as('carol').patch(`/v1/inflow/syncs/${viaRest.id}`).send({ connectionId: conn.id, stream: 'file', mapping: body('x').mapping, upsertKeyColumnId: cols.ext_id! });
    expect([move.status, move.body.code]).toEqual([403, 'forbidden']);
    // deleting the flagged sync is clearing the flag: owner/admin only; deleting an unflagged one is not restricted
    const del = await as('carol').delete(`/v1/inflow/syncs/${flagged.id}`);
    expect([del.status, del.body.code]).toEqual([403, 'forbidden']);
    expect((await as('carol').delete(`/v1/inflow/syncs/${twin3.id}`)).status).toBe(204);
    expect((await as('bob').delete(`/v1/inflow/syncs/${flagged.id}`)).status).toBe(204);

    // two concurrent requests on an empty table cannot leave a flagged sync beside an unflagged one that carol made
    const tbl2 = await makeTable(ws, 'alice', 'csv_dry_race', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }), colReq('text', { key: 'name', label: 'Name' })]);
    const c2 = Object.fromEntries(tbl2.columns.map((c) => [c.key, c.id]));
    const b2 = (name: string, over: Record<string, unknown> = {}) => ({ ...csvSyncBody(name, over), mapping: [{ source: S('id'), columnId: c2.ext_id! }], upsertKeyColumnId: c2.ext_id! });
    const race = await Promise.all([as('carol').post(`/v1/tables/${tbl2.id}/inflow/syncs`).send(b2('r1')), as('carol').post(`/v1/tables/${tbl2.id}/inflow/syncs`).send(b2('r2', { requireApproval: true }))]);
    expect(race.map((r) => r.status).sort()).toEqual([201, race.some((r) => r.status === 403) ? 403 : 422].sort());
    expect((await adminSql(`select count(*)::int n from inflow_syncs where table_id = $1`, [tbl2.id]))[0]).toEqual({ n: 1 });
  });

  test('MAJOR: a sync that requires approval must pin every rule version it calls (422); unpinned is fine without the flag', async () => {
    const r = (await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'plus_one_dry', name: 'plus_one_dry', kind: 'expression' }).expect(201)).body.rule.id as string;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${r}/draft`).send({ inputs: { value: { type: 'number', required: true } }, params: {}, body: { '+': [{ var: 'value' }, 1] }, output: { type: 'number' }, tests: [{ name: 't', input: { value: 1 }, expect: 2 }] }).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${r}/publish`).send({ effectiveFrom: '2020-01-01' }).expect(201);
    const mapped = (pin?: number) => [{ source: S('id'), columnId: col.ext_id! }, { source: S('amount'), columnId: col.amount!, transform: { rule: 'plus_one_dry', ...(pin ? { pin } : {}) } }];
    const create = (b: object) => as('bob').post(`/v1/tables/${table.id}/inflow/syncs`).send(b);
    const floating = (await create(csvSyncBody('floating plain', { mapping: mapped() })).expect(201)).body as InflowSync;
    await as('bob').delete(`/v1/inflow/syncs/${floating.id}`).expect(204); // an unflagged CSV sync would block the flag below
    const refused = await create(csvSyncBody('floating flagged', { mapping: mapped(), requireApproval: true }));
    expect([refused.status, refused.body.code, refused.body.details?.reason]).toEqual([422, 'invalid_config', 'unpinned_rule']);
    const pinned = (await create(csvSyncBody('pinned flagged', { mapping: mapped(1), requireApproval: true })).expect(201)).body as InflowSync;
    // un-pinning later, or flagging a floating sync, is refused the same way
    expect((await as('bob').patch(`/v1/inflow/syncs/${pinned.id}`).send({ mapping: mapped() })).status).toBe(422);
    const plain = (await create(csvSyncBody('floating again', { mapping: mapped() })).expect(201)).body as InflowSync;
    const flagFloating = await as('bob').patch(`/v1/inflow/syncs/${plain.id}`).send({ requireApproval: true });
    expect([flagFloating.status, flagFloating.body.details?.reason]).toEqual([422, 'unpinned_rule']);
  });

  test('a reaped dry run and a dead-lettered one drop their scratch keys; a dry run with no recorded starter cannot be approved', async () => {
    const s = await sync();
    const reaped = await startDry('bob', s.id, await upload(s.id, csv([['r1', 'One', 1]])));
    await adminSql(`insert into public.inflow_dry_run_keys (workspace_id, run_id, key) values ($1, $2, 'left-over')`, [ws, reaped.id]);
    await adminSql(`delete from public.queue_outbox where queue = 'inflow_jobs' and message->'payload'->>'runId' = $1`, [reaped.id]);
    await adminSql(`update inflow_runs set status = 'running', started_at = now() - interval '20 minutes', last_progress_at = now() - interval '20 minutes', created_at = now() - interval '20 minutes' where id = $1`, [reaped.id]);
    await adminSql(`select private.reap_stale_inflow_runs()`);
    await drainQueue('inflow_jobs');
    expect(await adminSql(`select status, error from inflow_runs where id = $1`, [reaped.id])).toMatchObject([{ status: 'failed' }]);
    expect(await adminSql(`select 1 from public.inflow_dry_run_keys where run_id = $1`, [reaped.id])).toHaveLength(0);
    // a redelivered reaped message is harmless
    await t.app.get(DbService).withWorker(ws, 'reaped-again', (tx) => t.app.get(InflowReapedWorker).handle({ workspaceId: ws, payload: { syncId: s.id, runId: reaped.id } }, { tx } as never));

    const dead = await startDry('bob', s.id, await upload(s.id, csv([['d1', 'One', 1]])));
    await adminSql(`insert into public.inflow_dry_run_keys (workspace_id, run_id, key) values ($1, $2, 'left-over')`, [ws, dead.id]);
    await t.app.get(DbService).withWorker(ws, 'dead', (tx) => failRunOfDeadMessage(t.app.get(InflowAlerts), { workspaceId: ws, payload: { runId: dead.id } }, 'boom', { tx } as never));
    expect(await adminSql(`select 1 from public.inflow_dry_run_keys where run_id = $1`, [dead.id])).toHaveLength(0);
    expect((await adminSql(`select status from inflow_runs where id = $1`, [dead.id]))[0]).toMatchObject({ status: 'failed' });

    await adminSql(`delete from inflow_syncs where id = $1`, [s.id]); // an unflagged CSV sync would block the flag below
    const f = await sync({ requireApproval: true });
    const done = await runInflowToCompletion((await startDry('bob', f.id, await upload(f.id, csv([['n1', 'One', 1]])))).id, { ignoreDelay: true });
    await adminSql(`update inflow_runs set started_by = null where id = $1`, [done.id]);
    const r = await approve('alice', done.id);
    expect([r.status, r.body.code]).toEqual([403, 'four_eyes']);
  });

  test('concurrent approvals start exactly one real run; another workspace gets 404', async () => {
    const s = await sync({ requireApproval: true });
    const dry = await runInflowToCompletion((await startDry('bob', s.id, await upload(s.id, csv([['p1', 'One', 1]])))).id, { ignoreDelay: true });
    const results = await Promise.all([approve('alice', dry.id), approve('alice', dry.id), approve('alice', dry.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect((await adminSql(`select count(*)::int n from inflow_runs where sync_id = $1 and not dry_run`, [s.id]))[0]).toEqual({ n: 1 });

    expect((await approve('dave', dry.id)).status).toBe(404); // dave is in no part of this workspace
  });
});

// the 20k fixture runs with the production chunk size (4 chunks), in its own app
describe('[inflow] CSV dry run, 20k rows', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  const upload20k = async (syncId: string, content: string): Promise<string> => {
    const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId, name: 'big.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    return signed.path;
  };
  slowTest('exact counts, error rows and no writes on 20,000 rows', async () => {
    const wsId = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const tbl = await makeTable(wsId, 'alice', 'csv_dry_20k', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }), colReq('number', { key: 'amount', label: 'Amount' })]);
    const cid = Object.fromEntries(tbl.columns.map((c) => [c.key, c.id])) as Record<string, string>;
    await adminSql(`update workspace_quotas set rows_per_day = 1000000, runs_per_hour = 1000 where workspace_id = $1`, [wsId]);
    const c = await makeConnection(wsId, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
    const s = await makeSync(tbl.id, c.id, { stream: 'file', mapping: [{ source: '$["id"]', columnId: cid.ext_id! }, { source: '$["amount"]', columnId: cid.amount! }], upsertKeyColumnId: cid.ext_id! }, { by: 'bob' });
    const lines = ['id,amount', ...Array.from({ length: 20_000 }, (_, i) => `k${i},${i % 1000 === 7 ? 'bad' : i}`)];
    const path = await upload20k(s.id, lines.join('\n') + '\n');
    const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path, dryRun: true }).expect(201);
    const run = await runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true, timeoutMs: 3_500_000 });
    expect([run.status, run.error]).toEqual(['partial', null]);
    expect(run).toMatchObject({ dryRun: true, pages: 4, rowsInserted: 19_980, rowsFailed: 20 });
    const m = await t.app.get(DbService).withWorker(wsId, 'meta', (tx) => t.app.get(TableCatalog).load(tx, tbl.id, { workspaceId: wsId }));
    expect((await adminSql(`select count(*)::int n from ${m.schema}.${m.physicalName}`))[0]).toEqual({ n: 0 });
  }, 3_600_000);
});
