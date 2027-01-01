// SP-CB-01 slice 4 review: a sync into a sensitive column is a no-op when nothing changed, and the preview never returns the value.
import { randomInt } from 'node:crypto';
import { uuidv7, type InflowConnection, type InflowRun, type SignedUploadDTO, type SyncPreviewDTO, type TableDTO, verhoeffCheckDigit } from '@wb/types';
import { SecretsAdminService } from '../../src/common/secrets/secrets-admin.service';
import type { Actor } from '../../src/common/request-context';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TablesService } from '../../src/modules/tables/tables.service';
import { SEED } from '../support/tokens';
import { DbService } from '../../src/db/db.service';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { uploadWithToken } from '../support/storage';

jest.setTimeout(300_000);
const fakeId = (): string => {
  const base = String(randomInt(2, 10)) + Array.from({ length: 10 }, () => randomInt(0, 10)).join('');
  return base + verhoeffCheckDigit(base);
};

describe('[inflow] [security] sync into a sensitive column', () => {
  let t: TestApp;
  let ws: string;
  let table: TableDTO;
  let conn: InflowConnection;
  const ids = [fakeId(), fakeId(), fakeId()];
  const content = ['id,uid', ...ids.map((v, i) => `r${i + 1},${v}`)].join('\n') + '\n';

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    table = await makeTable(ws, 'alice', 'sens_sync', [colReq('text', { key: 'ext_id', unique: true }), colReq('sensitive', { key: 'uid', options: { validator: 'aadhaar' } })]);
    conn = await makeConnection(ws, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const col = (k: string): string => table.columns.find((c) => c.key === k)!.id;
  const mkSync = () =>
    makeSync(table.id, conn.id, { stream: 'file', mapping: [{ source: '$["id"]', columnId: col('ext_id') }, { source: '$["uid"]', columnId: col('uid') }], upsertKeyColumnId: col('ext_id') }, { by: 'bob' });
  const stateOf = async (tableId: string): Promise<{ h: string; v: number }[]> => {
    const meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, tableId, { workspaceId: ws }));
    return adminSql<{ h: string; v: number }>(`select _row_hash h, version v from ${meta.schema}.${meta.physicalName} order by id`);
  };
  const hashesOf = (): Promise<{ h: string; v: number }[]> => stateOf(table.id);
  const upload = async (syncId: string): Promise<string> => {
    const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId, name: 'p.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    return signed.path;
  };

  test('the same file imported twice: run 2 is all unchanged, with no new history, vault or upsert events', async () => {
    // a row-created subscriber makes the page publish its `rows.upserted`, so the count below can see a re-publish
    const wf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Sub')`, [ws, wf, `wf_${wf.slice(-8)}`]);
    await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, 'row_created', $4, true)`, [ws, uuidv7(), wf, table.id]);
    const s = await mkSync();
    const run = async (): Promise<InflowRun> => {
      const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path: await upload(s.id) }).expect(201);
      return runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true });
    };
    const first = await run();
    expect(first).toMatchObject({ rowsInserted: 3, rowsUpdated: 0, rowsFailed: 0 });
    const count = async () => ({
      history: (await adminSql<{ n: string }>(`select count(*)::text n from public.row_history where workspace_id = $1 and table_id = $2`, [ws, table.id]))[0]!.n,
      vault: (await adminSql<{ n: string }>(`select count(*)::text n from private.secrets where workspace_id = $1 and name like 'sv:%'`, [ws]))[0]!.n,
      upserted: (await adminSql<{ n: string }>(`select count(*)::text n from public.queue_outbox where queue = 'wb_events' and message->>'kind' = 'rows.upserted' and message::text like '%' || $1 || '%'`, [table.id]))[0]!.n,
    });
    const before = await count();
    // not vacuous: the first run left history, three vault rows and upsert events behind
    expect(Number(before.history)).toBeGreaterThanOrEqual(3);
    expect(Number(before.vault)).toBe(3);
    expect(Number(before.upserted)).toBeGreaterThanOrEqual(1);
    const second = await run();
    expect(second).toMatchObject({ rowsInserted: 0, rowsUpdated: 0, rowsUnchanged: 3, rowsFailed: 0 });
    expect(await count()).toEqual(before);

    // a DEK rotation changes the hash key: run 3 sees a different hash for every row but the values are the same, so nothing is rewritten
    // (the writer opens the stored token and drops an equal value); run 4 matches the re-claimed hash
    const hashBefore = await hashesOf();
    await t.app.get(SecretsAdminService, { strict: false }).rotateWorkspace(ws, 'req-sync-rotate');
    const third = await run();
    expect(third).toMatchObject({ rowsInserted: 0, rowsUpdated: 0, rowsUnchanged: 3, rowsFailed: 0 });
    const hashAfter = await hashesOf();
    expect(hashAfter.map((r) => r.h)).not.toEqual(hashBefore.map((r) => r.h)); // the hash was re-claimed under the new key
    expect(hashAfter.map((r) => r.v)).toEqual(hashBefore.map((r) => r.v)); // ... without a version bump
    const fourth = await run();
    expect(fourth).toMatchObject({ rowsUpdated: 0, rowsUnchanged: 3 });
    expect(await count()).toEqual(before);
  });

  test('after a DEK rotation a row whose status locks the sensitive column is unchanged: no failure, no version bump', async () => {
    const tbl = await makeTable(ws, 'alice', 'sens_locked', [colReq('text', { key: 'ext_id', unique: true }), colReq('sensitive', { key: 'uid', options: { validator: 'aadhaar' } })]);
    const uidId = tbl.columns.find((c) => c.key === 'uid')!.id;
    const extId = tbl.columns.find((c) => c.key === 'ext_id')!.id;
    const db = t.app.get(DbService);
    const ctx = { workspaceId: ws, actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'req-lock' };
    const wfId = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, wfId, `wf_${wfId.slice(-8)}`]);
    const status = await db.withDdl(ctx, tbl.id, (tx) => t.app.get(TablesService).addStatusColumn(tx, ctx, tbl.id, { key: 'state', label: 'State' }, wfId));
    await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [ws, uuidv7(), tbl.id, wfId, status.id]);
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'submitted', $3, 'read')`, [ws, wfId, uidId]);

    const s = await makeSync(tbl.id, conn.id, { stream: 'file', mapping: [{ source: '$["id"]', columnId: extId }, { source: '$["uid"]', columnId: uidId }], upsertKeyColumnId: extId }, { by: 'bob' });
    const run = async (): Promise<InflowRun> => {
      const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path: await upload(s.id) }).expect(201);
      return runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true });
    };
    expect(await run()).toMatchObject({ rowsInserted: 3, rowsFailed: 0 });
    // r1 moves to 'submitted', which locks `uid`
    const meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, tbl.id, { workspaceId: ws }));
    const r1 = (await adminSql<{ id: string }>(`select id from ${meta.schema}.${meta.physicalName} where "${meta.columnsByKey.get('ext_id')!.physicalName}" = 'r1'`))[0]!.id;
    const wfActor: Actor = { kind: 'workflow', userId: null, workflowId: wfId, roles: [], attributes: {} };
    await db.withTenant(ctx, (tx) => t.app.get(RowWriter).write(tx, meta, r1, { state: 'submitted' }, 'workflow', wfActor, { runId: uuidv7() }));
    const before = await stateOf(tbl.id);

    await t.app.get(SecretsAdminService, { strict: false }).rotateWorkspace(ws, 'req-lock-rotate');
    expect(await run()).toMatchObject({ rowsInserted: 0, rowsUpdated: 0, rowsUnchanged: 3, rowsFailed: 0 });
    const after = await stateOf(tbl.id);
    expect(after.map((r) => r.v)).toEqual(before.map((r) => r.v));
    expect(after.map((r) => r.h)).not.toEqual(before.map((r) => r.h));
  });

  test('a preview with a mapping or filters override is refused while the table has a sensitive column', async () => {
    const s = await mkSync();
    const path = await upload(s.id);
    const mapping = [{ source: '$["uid"]', columnId: col('ext_id') }];
    for (const overrides of [{ mapping }, { filters: { '==': [1, 1] } }]) {
      const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/preview`).send({ csvPath: path, overrides });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      for (const v of ids) expect(JSON.stringify(r.body)).not.toContain(v);
    }
  });

  test('a preview masks the sensitive value and redacts its source field', async () => {
    const s = await mkSync();
    const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/preview`).send({ csvPath: await upload(s.id) }).expect(201);
    const body = r.body as SyncPreviewDTO;
    for (const v of ids) expect(JSON.stringify(body)).not.toContain(v);
    expect(body.rows[0]!.values.uid).toBe('•');
    expect(body.rows[0]!.values.ext_id).toBe('r1');
  });

  test('a calculated column that (through a stale or hand-edited config) reads the sensitive column sees the mask in the preview', async () => {
    const tbl = await makeTable(ws, 'alice', 'sens_calc', [colReq('text', { key: 'ext_id', unique: true }), colReq('text', { key: 'src' }), colReq('sensitive', { key: 'uid', options: { validator: 'aadhaar' } })]);
    const id = (k: string): string => tbl.columns.find((c) => c.key === k)!.id;
    // a calculation over a sensitive column is refused when saved: build it over a text column, then repoint its input in the database
    const made = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'echo', label: 'Echo', type: 'text', calc: { expression: { var: 'val' }, pin: null, inputs: { val: { column: 'src' } }, asOf: null } });
    expect([made.status, made.status === 201 ? '' : JSON.stringify(made.body)]).toEqual([201, '']);
    const updated = await adminSql<{ id: string }>(`update public.data_columns set calc = jsonb_set(calc, '{inputs,val,column}', '"uid"') where id = $1 returning id`, [(made.body as { id: string }).id]);
    expect(updated).toHaveLength(1);
    const s = await makeSync(tbl.id, conn.id, { stream: 'file', mapping: [{ source: '$["id"]', columnId: id('ext_id') }, { source: '$["uid"]', columnId: id('uid') }], upsertKeyColumnId: id('ext_id') }, { by: 'bob' });
    const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/preview`).send({ csvPath: await upload(s.id) }).expect(201);
    const body = r.body as SyncPreviewDTO;
    for (const v of ids) expect(JSON.stringify(body)).not.toContain(v);
    expect(body.rows[0]!.calc!.echo).toBe('•');
  });
});
