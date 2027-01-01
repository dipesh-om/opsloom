import { RESERVED_SQL_WORDS } from '@wb/types';
import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[tables] reserved keys', () => {
  let t: TestApp;
  let wsId: string;
  let moduleId: string;
  let tableId: string;

  beforeAll(async () => {
    t = await createTestApp();
    const ws = await makeWorkspace('alice');
    wsId = ws.id;
    const mod = await as('alice').post(`/v1/workspaces/${wsId}/modules`).send({ key: 'rk_mod', name: 'RK' });
    moduleId = mod.body.id;
    const tbl = await as('alice').post(`/v1/modules/${moduleId}/tables`).send({ key: 'rk_ok', name: 'RK ok' });
    expect(tbl.status).toBe(201);
    tableId = tbl.body.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t.close();
  });

  test('the live server reserved/type-func words are a subset of RESERVED_SQL_WORDS', async () => {
    const rows = await adminSql<{ word: string }>(`select word from pg_get_keywords() where catcode in ('R','T')`);
    const missing = rows.map((r) => r.word).filter((w) => !RESERVED_SQL_WORDS.includes(w));
    expect(missing).toEqual([]);
  });

  test('POST a table with a SQL word key is 422', async () => {
    const r = await as('alice').post(`/v1/modules/${moduleId}/tables`).send({ key: 'order', name: 'Order' });
    expect(r.status).toBe(422);
    expect((r.body.error?.message ?? r.body.message)).toMatch(/order is reserved/);
  });

  test('POST a column with a fixed key is 422', async () => {
    const r = await as('alice').post(`/v1/tables/${tableId}/columns`).send({ key: 'version', name: 'V', type: 'text' });
    expect(r.status).toBe(422);
  });

  test('createTable called directly (pipe bypassed) rejects a generated prefix', async () => {
    const svc = t.app.get(TablesService);
    const ctx = {
      workspaceId: wsId,
      actor: { kind: 'user' as const, userId: SEED.users.alice, roles: ['owner'], attributes: {} },
      requestId: 'test-reserved-keys',
    };
    await expect(svc.createTable(ctx, moduleId, { key: 's_x', name: 'S' })).rejects.toMatchObject({ code: 'validation_failed' });
  });
});
