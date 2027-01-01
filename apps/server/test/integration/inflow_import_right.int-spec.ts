import { type InflowConnection, type InflowRun, type InflowSync, type SignedUploadDTO, type TableDTO, type TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { uploadWithToken } from '../support/storage';

// The import-only right `run_inflow_import`: carol holds only that right (role `importer`) plus table rights; bob (admin) holds manage_inflow.
// Fixture: Drawdowns (`reference` unique) and Instalments (`ext_id` upsert key, `drawdown` link, `amount`), one CSV sync and one REST sync on Instalments.

describe('[inflow] run_inflow_import: upload, preview, import and read runs of CSV syncs only', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let drawdowns: TableDTO;
  let instalments: TableDTO;
  let imeta: TableMeta;
  let csvConn: InflowConnection;
  let restConn: InflowConnection;
  let csvSync: InflowSync;
  let restSync: InflowSync;
  const icol: Record<string, string> = {};
  let realRun = '';
  let restRun = '';
  const S = (name: string): string => `$["${name}"]`;
  const mapping = (): InflowSync['mapping'] => [
    { source: S('id'), columnId: icol.ext_id! },
    { source: S('amount'), columnId: icol.amount! },
  ];
  const pc = (key: string): string => `"${imeta.columnsByKey.get(key)!.physicalName}"`;
  const extIds = async (): Promise<string[]> => (await adminSql<{ e: string }>(`select ${pc('ext_id')} e from ${imeta.schema}.${imeta.physicalName} order by 1`)).map((r) => r.e);
  const file = (rows: [string, number][]): string => ['id,amount', ...rows.map((r) => r.join(','))].join('\n') + '\n';
  const upload = async (syncId: string, content: string): Promise<string> => {
    const signed = (await as('carol').post('/v1/inflow/csv/upload-url').send({ syncId, name: 'instalments.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    return signed.path;
  };
  const grants = (actions: Array<'view' | 'create' | 'edit' | 'delete'>, scopes = {}): Promise<void> => setGrant(ws, instalments.id, 'importer', actions, scopes);
  const grantsTo = (role: string, actions: Array<'view' | 'create' | 'edit' | 'delete'>): Promise<void> => setGrant(ws, instalments.id, role, actions);

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, csvChunkRows: 4, timeoutMs: 1500 } }] });
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', frank: 'member' })).id;
    await grantPermissionRole(ws, 'carol', 'importer', ['run_inflow_import']);
    await grantPermissionRole(ws, 'dave', 'editor', ['manage_tables']);
    await grantPermissionRole(ws, 'frank', 'reader', ['view_inflow_runs']);
    drawdowns = await makeTable(ws, 'alice', 'drawdowns', [colReq('text', { key: 'reference', label: 'Reference', unique: true })]);
    instalments = await makeTable(ws, 'alice', 'instalments', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('link', { key: 'drawdown', label: 'Drawdown', linkTableId: drawdowns.id }),
      colReq('number', { key: 'amount', label: 'Amount' }),
    ], { memberActions: null });
    for (const c of instalments.columns) icol[c.key] = c.id;
    imeta = await db.withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, instalments.id, { workspaceId: ws }));
    csvConn = await makeConnection(ws, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
    restConn = await makeConnection(ws, { connectorKey: 'rest', name: 'REST', config: { baseUrl: 'https://example.com', auth: 'none' } }, { by: 'bob' });
    csvSync = await makeSync(instalments.id, csvConn.id, { name: 'File', stream: 'file', mapping: mapping(), upsertKeyColumnId: icol.ext_id! }, { by: 'bob' });
    restSync = await makeSync(instalments.id, restConn.id, { name: 'Api', stream: 'endpoint', mapping: mapping(), upsertKeyColumnId: icol.ext_id! }, { by: 'bob' });
    {
      const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: csvSync.id, name: 'r.csv', size: 10 }).expect(201)).body as SignedUploadDTO;
      await uploadWithToken(signed, 'id,amount\nr,1\n', 'text/csv');
      await adminSql(`insert into public.table_access (workspace_id, table_id, role_key, actions) values ($1,$2,'admin','{view,create,edit}') on conflict do nothing`, [ws, instalments.id]);
      realRun = ((await as('bob').post(`/v1/inflow/syncs/${csvSync.id}/csv`).send({ path: signed.path }).expect(201)).body as InflowRun).id;
      await runInflowToCompletion(realRun, { ignoreDelay: true });
    }
    restRun = ((await as('bob').post(`/v1/inflow/syncs/${restSync.id}/run`).send({}).expect(201)).body as InflowRun).id;
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(async () => {
    await adminSql(`delete from ${imeta.schema}.${imeta.physicalName}`);
    await grants(['view', 'create', 'edit']);
  });

  describe('what carol may do', () => {
    test('upload, dry run, import, preview, lists and run reads all work on the CSV sync, and the audit names carol', async () => {
      const path = await upload(csvSync.id, file([['a', 1], ['b', 2]]));

      const dry = await as('carol').post(`/v1/inflow/syncs/${csvSync.id}/csv`).send({ path, dryRun: true }).expect(201);
      const dryRun = await runInflowToCompletion((dry.body as InflowRun).id, { ignoreDelay: true });
      expect(dryRun).toMatchObject({ status: 'succeeded' });
      expect(await extIds()).toEqual([]);

      const real = await as('carol').post(`/v1/inflow/syncs/${csvSync.id}/csv`).send({ path }).expect(201);
      const run = await runInflowToCompletion((real.body as InflowRun).id, { ignoreDelay: true });
      expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 2 });
      expect(await extIds()).toEqual(['a', 'b']);

      await as('carol').post(`/v1/inflow/syncs/${csvSync.id}/preview`).send({ csvPath: path }).expect(201);

      const syncs = await as('carol').get(`/v1/tables/${instalments.id}/inflow/syncs`).expect(200);
      expect((syncs.body as InflowSync[]).map((s) => s.id)).toEqual([csvSync.id]);
      const conns = await as('carol').get(`/v1/workspaces/${ws}/inflow/connections`).expect(200);
      expect((conns.body as InflowConnection[]).map((c) => c.id)).toEqual([csvConn.id]);
      await as('carol').get(`/v1/inflow/syncs/${csvSync.id}/runs`).expect(200);
      await as('carol').get(`/v1/inflow/runs/${run.id}`).expect(200);

      const audit = await adminSql<{ actor_id: string; data: { runId: string; dryRun: boolean } }>(
        `select actor_id, data from audit_log where workspace_id = $1 and action = 'inflow_sync.csv_import' and target_id = $2 order by created_at, id`,
        [ws, csvSync.id],
      );
      const mine = audit.filter((a) => [dryRun.id, run.id].includes(a.data.runId));
      expect(mine.map((a) => a.data)).toEqual([expect.objectContaining({ runId: dryRun.id, dryRun: true }), expect.objectContaining({ runId: run.id, dryRun: false })]);
      expect(new Set(mine.map((a) => a.actor_id)).size).toBe(1);
    });

    test('a manage_inflow holder, who has no run_inflow_import, imports as before (no table-rights check)', async () => {
      await setGrant(ws, instalments.id, 'admin', ['view', 'create', 'edit']);
      const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: csvSync.id, name: 'a.csv', size: 10 }).expect(201)).body as SignedUploadDTO;
      await uploadWithToken(signed, file([['x', 1]]), 'text/csv');
      const r = await as('bob').post(`/v1/inflow/syncs/${csvSync.id}/csv`).send({ path: signed.path }).expect(201);
      expect(await runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true })).toMatchObject({ rowsInserted: 1 });
    });

    test('losing the right between two calls: the second is 403', async () => {
      await as('carol').post('/v1/inflow/csv/upload-url').send({ syncId: csvSync.id, name: 'a.csv', size: 10 }).expect(201);
      await setRoleKeys(ws, 'carol', []);
      try {
        await as('carol').post('/v1/inflow/csv/upload-url').send({ syncId: csvSync.id, name: 'a.csv', size: 10 }).expect(403);
      } finally {
        await setRoleKeys(ws, 'carol', ['importer']);
      }
    });
  });

  describe('what carol may not do', () => {
    const id = (): { sync: string; conn: string } => ({ sync: csvSync.id, conn: csvConn.id });
    test.each([
      ['create a connection', (): Promise<{ status: number }> => as('carol').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'csv', name: 'X', config: {} })],
      ['change a connection', () => as('carol').patch(`/v1/inflow/connections/${id().conn}`).send({ name: 'Y' })],
      ['delete a connection', () => as('carol').delete(`/v1/inflow/connections/${id().conn}`)],
      ['set a connection secret', () => as('carol').put(`/v1/inflow/connections/${id().conn}/secret`).send({ secret: 's' })],
      ['test a connection', () => as('carol').post(`/v1/inflow/connections/${id().conn}/test`).send({})],
      ['start OAuth', () => as('carol').get(`/v1/inflow/oauth/google/start?connectionId=${id().conn}`)],
      ['create a sync', () => as('carol').post(`/v1/tables/${instalments.id}/inflow/syncs`).send({ connectionId: id().conn, name: 'Z', stream: 'file', params: {}, filters: null, trigger: 'manual', scheduleCron: null, mapping: [], upsertKeyColumnId: null, mode: 'full', cursorField: null, onDelete: 'keep', enabled: true })],
      ['change a sync', () => as('carol').patch(`/v1/inflow/syncs/${id().sync}`).send({ name: 'Z' })],
      ['delete a sync', () => as('carol').delete(`/v1/inflow/syncs/${id().sync}`)],
      ['rotate the webhook secret', () => as('carol').post(`/v1/inflow/syncs/${id().sync}/webhook-secret`).send({})],
      ['Run now', () => as('carol').post(`/v1/inflow/syncs/${id().sync}/run`).send({})],
      ['cancel a run', () => as('carol').post(`/v1/inflow/runs/${realRun}/cancel`).send({})],
      ['approve a run', () => as('carol').post(`/v1/inflow/runs/${realRun}/approve`).send({})],
      ['infer a schema', () => as('carol').post('/v1/inflow/infer-schema').send({ connectionId: id().conn, csvPath: 'x' })],
      ['preview with overrides', () => as('carol').post(`/v1/inflow/syncs/${id().sync}/preview`).send({ csvPath: 'x', overrides: { mapping: [] } })],
    ])('%s: 403', async (_name, call) => {
      expect((await call()).status).toBe(403);
    });
  });

  describe('the REST sync', () => {
    test('upload URL, import and runs are refused as for any non-CSV sync', async () => {
      expect((await as('carol').post('/v1/inflow/csv/upload-url').send({ syncId: restSync.id, name: 'a.csv', size: 10 })).status).toBe(404);
      expect((await as('carol').post(`/v1/inflow/syncs/${restSync.id}/csv`).send({ path: `${ws}/${restSync.id}/a.csv` })).status).toBe(404);
      expect((await as('carol').get(`/v1/inflow/syncs/${restSync.id}/runs`)).status).toBe(404);
      expect((await as('carol').get(`/v1/inflow/runs/${restRun}`)).status).toBe(404);
      expect((await as('carol').post(`/v1/inflow/syncs/${restSync.id}/preview`).send({ csvPath: `${ws}/${restSync.id}/a.csv` })).status).toBe(404);
    });
  });

  describe('table rights are checked once, at the start', () => {
    const refusal = async (reason: string, sync: InflowSync = csvSync): Promise<void> => {
      const r = await as('carol').post('/v1/inflow/csv/upload-url').send({ syncId: sync.id, name: 'a.csv', size: 10 });
      expect(r.status).toBe(403);
      const body = r.body as { details?: unknown; error?: { details?: unknown } };
      expect(body.error?.details ?? body.details).toMatchObject({ reason });
    };
    test('no rights granted on the table: still 403 (the missing create and edit are named)', async () => {
      await grants([]);
      await refusal('table_write');
    });
    test('view only: table_write', async () => {
      await grants(['view']);
      await refusal('table_write');
    });
    test('edit scoped to her own rows: row_scope', async () => {
      await grants(['view', 'create', 'edit'], { edit: { '==': [{ var: 'row.ext_id' }, 'a'] } });
      await refusal('row_scope');
    });
    test('amount read-only for her: column_access', async () => {
      await setColumnLevel(ws, instalments.id, 'amount', 'importer', 'read');
      try {
        await refusal('column_access');
      } finally {
        await adminSql(`delete from public.column_access where table_id = $1`, [instalments.id]);
      }
    });
    test('a full sync that marks missing rows needs delete: missing_rows_policy', async () => {
      const marking = await makeSync(instalments.id, csvConn.id, { name: 'Marking', stream: 'file', mapping: mapping(), upsertKeyColumnId: icol.ext_id!, onDelete: 'mark' }, { by: 'bob' });
      await refusal('missing_rows_policy', marking);
    });
  });

  describe('the right and the table rights are two separate gates', () => {
    const six = (): Array<[string, () => Promise<{ status: number; body: unknown }>]> => [
      ['upload URL', () => as('dave').post('/v1/inflow/csv/upload-url').send({ syncId: csvSync.id, name: 'a.csv', size: 10 })],
      ['CSV import', () => as('dave').post(`/v1/inflow/syncs/${csvSync.id}/csv`).send({ path: `${ws}/${csvSync.id}/a.csv` })],
      ['preview', () => as('dave').post(`/v1/inflow/syncs/${csvSync.id}/preview`).send({ csvPath: `${ws}/${csvSync.id}/a.csv` })],
      ['sync list', () => as('dave').get(`/v1/tables/${instalments.id}/inflow/syncs`)],
      ['run list', () => as('dave').get(`/v1/inflow/syncs/${csvSync.id}/runs`)],
      ['run read', () => as('dave').get(`/v1/inflow/runs/${realRun}`)],
    ];
    test.each(six())('edit on the table but no run_inflow_import: %s is 403 missing_permission', async (_name, call) => {
      await grantsTo('editor', ['view', 'create', 'edit']);
      const r = await call();
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'missing_permission' });
    });

    test('a view_inflow_runs holder without the import right is refused the upload and the import', async () => {
      const up = await as('frank').post('/v1/inflow/csv/upload-url').send({ syncId: csvSync.id, name: 'a.csv', size: 10 });
      expect([up.status, up.body]).toMatchObject([403, { code: 'missing_permission' }]);
      const imp = await as('frank').post(`/v1/inflow/syncs/${csvSync.id}/csv`).send({ path: `${ws}/${csvSync.id}/a.csv` });
      expect([imp.status, imp.body]).toMatchObject([403, { code: 'missing_permission' }]);
    });

    test('the import route answers to the same table rules as the upload URL', async () => {
      const refused = async (reason: string): Promise<void> => {
        const r = await as('carol').post(`/v1/inflow/syncs/${csvSync.id}/csv`).send({ path: `${ws}/${csvSync.id}/a.csv` });
        const body = r.body as { details?: unknown; error?: { details?: unknown } };
        expect(r.status).toBe(403);
        expect(body.error?.details ?? body.details).toMatchObject({ reason });
      };
      await grants(['view']);
      await refused('table_write');
      await grants(['view', 'create', 'edit'], { edit: { '==': [{ var: 'row.ext_id' }, 'a'] } });
      await refused('row_scope');
    });

    test('a preview without a file is 403 for the import-only right', async () => {
      expect((await as('carol').post(`/v1/inflow/syncs/${csvSync.id}/preview`).send({})).status).toBe(403);
    });

    test('the right with view only on the table: 403 table_write', async () => {
      await grants(['view']);
      const r = await as('carol').post('/v1/inflow/csv/upload-url').send({ syncId: csvSync.id, name: 'a.csv', size: 10 });
      const body = r.body as { details?: unknown; error?: { details?: unknown } };
      expect(r.status).toBe(403);
      expect(body.error?.details ?? body.details).toMatchObject({ reason: 'table_write' });
    });

    test('an owner of another workspace gets 404 on the upload, import and run routes', async () => {
      const other = (await makeWorkspace('erin')).id;
      expect(other).not.toBe(ws);
      const as404 = [
        await as('erin').post('/v1/inflow/csv/upload-url').send({ syncId: csvSync.id, name: 'a.csv', size: 10 }),
        await as('erin').post(`/v1/inflow/syncs/${csvSync.id}/csv`).send({ path: `${ws}/${csvSync.id}/a.csv` }),
        await as('erin').get(`/v1/inflow/syncs/${csvSync.id}/runs`),
        await as('erin').get(`/v1/inflow/runs/${realRun}`),
      ];
      expect(as404.map((r) => r.status)).toEqual([404, 404, 404, 404]);
    });
  });
});
