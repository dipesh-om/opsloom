import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { relOf } from '../support/physical';
import { createTestApp, type TestApp } from '../support/app';

// A create scope that names a column VALUE: a role may create a row with one value of a column and is refused another (403 row_scope,
// nothing added), and an admin is not bound by it. rows_access_hooks.int-spec.ts:108 refuses every create (`false`); this is the case in
// between. It stands behind the Sample Ops access journey (e2e/tests/access/roles.e2e.ts), which has no table with such a scope.
// The grant is the real one (PUT /access/<role> with a compiled create scope), not a fake access layer. Tagged `[rows]` like its neighbours.

jest.setTimeout(60_000);

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

describe('[rows] create scope over a column value', () => {
  test('a create with the allowed value is accepted, one with another value is refused 403 row_scope and adds nothing; an admin is not bound by it', async () => {
    const ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    const tbl = await makeTable(
      ws,
      'bob',
      'entries',
      [
        colReq('single_select', { key: 'kind', options: { choices: [{ value: 'routine', label: 'Routine' }, { value: 'special', label: 'Special' }] } }),
        colReq('text', { key: 'name' }),
      ],
      { memberActions: null },
    );
    const put = await as('bob')
      .put(`/v1/tables/${tbl.id}/access/member`)
      .send({ actions: ['view', 'create'], scopes: { create: { '==': [{ var: 'row.kind' }, 'routine'] } } });
    expect(put.status).toBe(200);
    // the member may write both columns (a create is column-checked before the row scope)
    const cols = await as('bob')
      .put(`/v1/tables/${tbl.id}/column-access`)
      .send(tbl.columns.map((c) => ({ columnId: c.id, roleKey: 'member', level: 'edit' })));
    expect(cols.status).toBe(200);
    const count = async (): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*)::int n from ${await relOf(adminSql, tbl.id)}`))[0]!.n);

    const before = await count();
    const refused = await as('carol').post(`/v1/tables/${tbl.id}/rows`).send({ values: { kind: 'special', name: 'S' } });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('row_scope');
    expect(await count()).toBe(before);

    const accepted = await as('carol').post(`/v1/tables/${tbl.id}/rows`).send({ values: { kind: 'routine', name: 'R' } });
    expect(accepted.status).toBe(201);
    expect(await count()).toBe(before + 1);

    // an admin is not bound by the member role's create scope
    const admin = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { kind: 'special', name: 'A' } });
    expect(admin.status).toBe(201);
    expect(await count()).toBe(before + 2);
  });
});
