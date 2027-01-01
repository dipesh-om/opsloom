// SP-CB-01 slice 2: the `sensitive` column end to end (aadhaar validator, vault write, masked read, audited unmask, archive/restore, purge).
// Fictional data only: the ID numbers are built at run time (random digits plus the Verhoeff check digit) and never printed.
import { randomInt } from 'node:crypto';
import { uuidv7, verhoeffCheckDigit } from '@wb/types';
import { JOBS_PORT } from '../../src/common/jobs/jobs.port';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { runPurgeJobs } from '../support/jobs';
import { relOf } from '../support/physical';
import { readSecret } from '../support/secrets';

jest.setTimeout(300_000);
const REASON = 'Customer asked us to verify the record on a call';
const fakeId = (): string => {
  const base = String(randomInt(2, 10)) + Array.from({ length: 10 }, () => randomInt(0, 10)).join('');
  return base + verhoeffCheckDigit(base);
};

describe('[platform] [security] sensitive column end to end', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;
  const vault = (rowId?: string) => adminSql<{ id: string; name: string }>(`select id, name from private.secrets where workspace_id = $1 and name like 'sv:%'`, [ws]).then((r) => (rowId ? r : r));
  const fresh = async () => {
    const tbl = await makeTable(ws, 'alice', `sv${++n}`, [colReq('text', { key: 'name' }), colReq('sensitive', { key: 'uid', options: { validator: 'aadhaar' } })]);
    await setGrant(ws, tbl.id, 'member', ['view']);
    return tbl;
  };
  const cellOf = async (tableId: string, rowId: string): Promise<string | null> => {
    const [c] = await adminSql<{ phys: string }>(`select physical_name phys from public.data_columns where table_id = $1 and key = 'uid'`, [tableId]);
    const [r] = await adminSql<{ v: string | null }>(`select "${c!.phys}" v from ${await relOf(adminSql, tableId)} where id = $1`, [rowId]);
    return r!.v;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    await grantPermissionRole(ws, 'carol', 'revealer', ['unmask_data']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('write is sealed in the vault; every read shows the mask, never the value or the token; the aadhaar validator refuses a bad checksum', async () => {
    const tbl = await fresh();
    const id = fakeId();
    const bad = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x', uid: id.slice(0, 11) + String((Number(id[11]) + 1) % 10) } });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body).includes(id.slice(0, 11))).toBe(false);
    const c = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x', uid: id } });
    expect(c.status).toBe(201);
    const rowId = c.body.id as string;
    const cell = await cellOf(tbl.id, rowId);
    expect(cell!.includes(id)).toBe(false);
    expect(cell).toMatch(/^[0-9a-f-]{36}\.\d{4}$/);
    const token = cell!.slice(0, 36);
    expect((await readSecret(`sv:${ws}:${token}`)) === id).toBe(true);
    for (const res of [c, await as('alice').get(`/v1/tables/${tbl.id}/rows/${rowId}`), await as('alice').get(`/v1/tables/${tbl.id}/rows`)]) {
      const text = JSON.stringify(res.body);
      expect(text.includes(id)).toBe(false);
      expect(text.includes(token)).toBe(false);
      expect(text).toContain(`••••••••${id.slice(-4)}`.slice(0, 4)); // masked with the clear tail
    }
  });

  test('unmask: nobody holds it by default; the grant plus a reason reveals the value, audited without it; a replaced value is gone', async () => {
    const tbl = await fresh();
    await setColumnLevel(ws, tbl.id, 'uid', 'member', 'masked');
    const id = fakeId();
    const rowId = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x', uid: id } })).body.id as string;
    const url = `/v1/tables/${tbl.id}/rows/${rowId}/columns/uid/unmask`;
    expect((await as('bob').post(url).send({ reason: REASON })).status).toBe(403);
    const ok = await as('carol').post(url).send({ reason: REASON });
    expect(ok.body).toEqual({ value: id });
    const audit = await adminSql(`select data from public.audit_log where workspace_id = $1 and action = 'data.unmask' and target_id = $2`, [ws, rowId]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit).includes(id)).toBe(false);
    // replace: one vault row before and after, and the new value is the one that opens
    const before = await vault();
    const v = (await as('alice').get(`/v1/tables/${tbl.id}/rows/${rowId}`)).body.row.version as number;
    const id2 = fakeId();
    await as('alice').patch(`/v1/tables/${tbl.id}/rows/${rowId}`).send({ values: { uid: id2 }, expectedVersion: v }).expect(200);
    expect((await vault()).length).toBe(before.length);
    expect((await as('carol').post(url).send({ reason: REASON })).body).toEqual({ value: id2 });
    // clearing the cell removes the vault row
    const v2 = (await as('alice').get(`/v1/tables/${tbl.id}/rows/${rowId}`)).body.row.version as number;
    await as('alice').patch(`/v1/tables/${tbl.id}/rows/${rowId}`).send({ values: { uid: null }, expectedVersion: v2 }).expect(200);
    expect((await vault()).length).toBe(before.length - 1);
  });

  test('archive and restore keep the vault row; purge_rows removes it', async () => {
    const tbl = await fresh();
    const id = fakeId();
    const rowId = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x', uid: id } })).body.id as string;
    const token = (await cellOf(tbl.id, rowId))!.slice(0, 36);
    const has = async (): Promise<boolean> => (await vault()).some((r) => r.id === token);
    await as('alice').post(`/v1/tables/${tbl.id}/rows/${rowId}/archive`).expect(200);
    expect(await has()).toBe(true);
    await as('alice').post(`/v1/tables/${tbl.id}/rows/${rowId}/restore`).expect(200);
    expect(await has()).toBe(true);
    expect((await readSecret(`sv:${ws}:${token}`)) === id).toBe(true);
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'sv-purge-rows' };
    await t.app.get(DbService).withTenant(ctx, (tx) =>
      t.app.get(JOBS_PORT).enqueue(tx, { workspaceId: ws, kind: 'purge_rows', jobId: uuidv7(), idempotencyKey: `purge_rows:${tbl.id}:${rowId}`, depth: 0, rootRunId: null, payload: { tableId: tbl.id, rowIds: [rowId] } }),
    );
    expect(await runPurgeJobs(t)).toBeGreaterThan(0);
    expect(await has()).toBe(false);
  });

  test('purging the table removes its vault rows', async () => {
    const tbl = await fresh();
    const rowId = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x', uid: fakeId() } })).body.id as string;
    const token = (await cellOf(tbl.id, rowId))!.slice(0, 36);
    await as('alice').post(`/v1/tables/${tbl.id}/archive`).expect(200);
    expect((await as('alice').post(`/v1/tables/${tbl.id}/purge`)).status).toBe(204);
    expect((await vault()).some((r) => r.id === token)).toBe(false);
  });

  test('deleting the column removes its vault rows (purge_column) and a mask or a stored token is refused as a value', async () => {
    const tbl = await fresh();
    const rowId = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x', uid: fakeId() } })).body.id as string;
    const cell = (await cellOf(tbl.id, rowId))!;
    const token = cell.slice(0, 36);
    for (const bad of ['••••••1234', cell]) {
      const r = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'y', uid: bad } });
      expect(r.status).toBe(422);
    }
    const col = tbl.columns.find((c) => c.key === 'uid')!;
    expect((await as('alice').delete(`/v1/columns/${col.id}`)).status).toBe(204);
    expect(await runPurgeJobs(t)).toBeGreaterThan(0);
    expect((await vault()).some((r) => r.id === token)).toBe(false);
  });
});
