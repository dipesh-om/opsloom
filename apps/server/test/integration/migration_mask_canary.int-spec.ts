import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel } from '../support/factories';
import { as, http } from '../support/http';

// CE-A3 carry-forward B: the migration routes are reachable by an API key (`@ApiKeyScope('migration:write')`), so a masked
// column must never leave them (listed in api-key-routes-canary.spec.ts). The import may WRITE the real value into a masked
// column (masking is an access rule, the database holds the real value); nothing the key gets back, and nothing written to
// the audit trail, carries it, and the key cannot read the table.

jest.setTimeout(60_000);

const SECRET = '+14155550173';
let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[security] [access] [migration] a masked column never leaves the migration-key routes', () => {
  test('write and close responses, errors, audit and side-effect rows never carry the masked value; the key cannot read it', async () => {
    const ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const tbl = await makeTable(ws, 'alice', `mc_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' }), colReq('phone', { key: 'mobile' })]);
    await setColumnLevel(ws, tbl.id, 'mobile', 'member', 'masked');
    const base = `/v1/workspaces/${ws}/migration`;

    expect((await as('alice').post(`${base}/window`).send({ hours: 2 })).status).toBe(201);
    const minted = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
    expect(minted.status).toBe(201);
    const auth = { authorization: `Bearer ${(minted.body as { key: string }).key}` };

    const opened = await http().post(`${base}/batches`).set(auth).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId: tbl.id, source: 'legacy' });
    expect(opened.status).toBe(201);
    const batchId = (opened.body as { id: string }).id;

    const rowId = uuidv7();
    const wrote = await http().post(`${base}/batches/${batchId}/rows`).set(auth).send({ rows: [{ id: rowId, values: { name: 'n', mobile: SECRET } }] });
    expect(wrote.status).toBe(200);
    const bad = await http().post(`${base}/batches/${batchId}/rows`).set(auth).send({ rows: [{ id: uuidv7(), values: { name: 'n', mobile: `${SECRET}-not-a-phone`, nope: SECRET } }] });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    const closed = await http().post(`${base}/batches/${batchId}/close`).set(auth);
    expect(closed.status).toBe(200);

    const everything = JSON.stringify([opened.body, wrote.body, bad.body, closed.body]);
    expect(everything).not.toContain('4155550173');

    const audit = await adminSql<{ data: unknown }>(`select data from public.audit_log where workspace_id = $1`, [ws]);
    expect(JSON.stringify(audit)).not.toContain('4155550173');
    const side = await adminSql<{ p: string }>(`select payload::text p from public.jobs where workspace_id = $1`, [ws]);
    expect(side.map((r) => r.p).join('\n')).not.toContain('4155550173');
    const notes = await adminSql<{ t: string }>(`select coalesce(title, '') || coalesce(body, '') t from public.notifications where workspace_id = $1`, [ws]);
    expect(notes.map((r) => r.t).join('\n')).not.toContain('4155550173');

    // the key cannot read the table or the row at all
    for (const url of [`/v1/tables/${tbl.id}/rows`, `/v1/tables/${tbl.id}/rows/${rowId}`]) {
      const r = await http().get(url).set(auth);
      expect([401, 403]).toContain(r.status);
      expect(JSON.stringify(r.body)).not.toContain('4155550173');
    }
    // and a member who sees the column masked does not get the value through the normal read either
    const seen = await as('bob').get(`/v1/tables/${tbl.id}/rows/${rowId}`);
    expect(JSON.stringify(seen.body)).not.toContain('4155550173');
  });
});
