import { ErrorEnvelopeSchema, UserTableStateSchema, ViewDTOSchema } from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[query] saved view contracts', () => {
  let t: TestApp;
  let tableId: string;
  beforeAll(async () => {
    t = await createTestApp();
    const ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    tableId = (await makeTable(ws, 'alice', 'contract_views', [colReq('text', { key: 'name', label: 'Name' }), colReq('number', { key: 'amount', label: 'Amount' })])).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST, GET, PATCH and DELETE of views match ViewDTO / 204', async () => {
    const req = { name: 'V', scope: 'shared', isDefault: true, filters: [{ column: 'name', op: 'contains', value: 'a' }], sort: { column: 'name', dir: 'asc' }, search: null, columns: [{ key: 'name', position: 0, width: 200 }], groupBy: 'name' };
    const created = await as('alice').post(`/v1/tables/${tableId}/views`).send(req);
    expect(created.status).toBe(201);
    const v = ViewDTOSchema.parse(created.body);
    expect(v).toMatchObject({ scope: 'shared', ownerId: null, isDefault: true, groupBy: 'name' });

    const list = await as('carol').get(`/v1/tables/${tableId}/views`);
    expect(list.status).toBe(200);
    expect(z.array(ViewDTOSchema).parse(list.body).map((x) => x.id)).toEqual([v.id]);

    const patched = await as('alice').patch(`/v1/views/${v.id}`).send({ ...req, name: 'Renamed' });
    expect(patched.status).toBe(200);
    expect(ViewDTOSchema.parse(patched.body).name).toBe('Renamed');

    const deleted = await as('alice').delete(`/v1/views/${v.id}`);
    expect(deleted.status).toBe(204);
    expect(deleted.text).toBe('');
  });

  test('a view with sorts round-trips as ViewDTO', async () => {
    const sorts = [{ column: 'name', dir: 'asc' }, { column: 'amount', dir: 'desc' }];
    const req = { name: 'Sorted', scope: 'personal', filters: [], sorts, search: null, columns: [] };
    const created = await as('alice').post(`/v1/tables/${tableId}/views`).send(req);
    expect(created.status).toBe(201);
    expect(ViewDTOSchema.parse(created.body)).toMatchObject({ sort: sorts[0], sorts });
  });

  test('view errors match ErrorEnvelope', async () => {
    const ok = { name: 'V', scope: 'personal', filters: [], sort: null, search: null, columns: [] };
    for (const r of [
      await as('alice').post(`/v1/tables/${tableId}/views`).send({ ...ok, name: '' }),
      await as('alice').post(`/v1/tables/${tableId}/views`).send({ ...ok, filters: [{ column: 'nope', op: 'is_empty' }] }),
      await as('carol').post(`/v1/tables/${tableId}/views`).send({ ...ok, scope: 'shared' }),
      await as('carol').patch('/v1/views/00000000-0000-7000-8000-000000000000').send(ok),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });

  test('GET user-state is null then UserTableState; PUT returns UserTableState; errors match ErrorEnvelope', async () => {
    expect((await as('carol').get(`/v1/tables/${tableId}/user-state`)).body).toBeNull();
    const req = { filters: [{ column: 'name', op: 'contains', value: 'a' }], sort: { column: 'name', dir: 'desc' }, search: 'abc', columns: [{ key: 'name', position: 0, hidden: false }], groupBy: null, viewId: null };
    const put = await as('carol').put(`/v1/tables/${tableId}/user-state`).send(req);
    expect(put.status).toBe(200);
    const s = UserTableStateSchema.parse(put.body);
    expect(s.tableId).toBe(tableId);
    const got = await as('carol').get(`/v1/tables/${tableId}/user-state`);
    expect(UserTableStateSchema.parse(got.body)).toEqual(s);
    for (const r of [
      await as('carol').put(`/v1/tables/${tableId}/user-state`).send({ ...req, filters: [{ column: 'nope', op: 'is_empty' }] }),
      await as('carol').put(`/v1/tables/${tableId}/user-state`).send({ ...req, viewId: '00000000-0000-7000-8000-000000000000' }),
      await as('carol').put(`/v1/tables/${tableId}/user-state`).send({ filters: 1 }),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });
});
