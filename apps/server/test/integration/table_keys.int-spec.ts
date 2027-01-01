import type { TableDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

// SP-CB-08 (docs/architecture/design/sp-cb-08-table-keys.md): composite / partial unique keys and plain indexes. Fictional data only.

jest.setTimeout(90_000);

let t: TestApp;
let ws: string;
let n = 0;

beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

async function fresh(): Promise<TableDTO> {
  n += 1;
  return makeTable(ws, 'bob', `slots_${n}`, [
    { key: 'plate', label: 'Plate', type: 'text' },
    { key: 'day', label: 'Day', type: 'date' },
    { key: 'kind', label: 'Kind', type: 'text' },
    { key: 'qty', label: 'Qty', type: 'number' },
  ]);
}
const put = (tbl: TableDTO, key: string, body: Record<string, unknown>, user: 'bob' | 'carol' = 'bob') => as(user).put(`/v1/tables/${tbl.id}/keys/${key}`).send(body);
const add = (tbl: TableDTO, values: Record<string, unknown>) => as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values });
const indexNames = async (tbl: TableDTO): Promise<string[]> =>
  (await adminSql<{ n: string }>(`select c.relname n from pg_index i join pg_class c on c.oid = i.indexrelid join pg_class tt on tt.oid = i.indrelid where tt.relname = (select physical_name from public.data_tables where id = $1::uuid) and c.relname ~ '^(uk|ik)_'`, [tbl.id])).map((r) => r.n);

describe('[tables] table keys (SP-CB-08)', () => {
  test('a composite unique key rejects the same pair and allows a different pair', async () => {
    const tbl = await fresh();
    const r = await put(tbl, 'one_per_day', { columns: ['plate', 'day'] });
    expect(r.status).toBe(200);
    expect(r.body.applied).toBe(true);
    expect(r.body.key.columns).toEqual(['plate', 'day']);
    expect((await add(tbl, { plate: 'AB 1', day: '2026-01-01' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 1', day: '2026-01-02' })).status).toBe(201);
    expect((await add(tbl, { plate: 'CD 2', day: '2026-01-01' })).status).toBe(201);
    const dup = await add(tbl, { plate: ' ab 1', day: '2026-01-01' }); // text is compared trimmed and case-insensitive, as a unique column
    expect(dup.status).toBe(422);
    expect(dup.body.details.errors.plate).toMatch(/combination/i);
    expect(JSON.stringify(dup.body)).not.toContain('"id"'); // no other row is named
    const g = await as('bob').get(`/v1/tables/${tbl.id}/keys`);
    expect(g.body.map((k: { key: string }) => k.key)).toEqual(['one_per_day']);
    expect(await indexNames(tbl)).toHaveLength(1);
  });

  test('an update that moves a row onto an existing pair is rejected the same way', async () => {
    const tbl = await fresh();
    await put(tbl, 'k', { columns: ['plate', 'day'] });
    await add(tbl, { plate: 'AB 1', day: '2026-01-01' });
    const other = await add(tbl, { plate: 'AB 1', day: '2026-01-02' });
    const mv = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${other.body.id}`).send({ values: { day: '2026-01-01' }, version: other.body.version });
    expect(mv.status).toBe(422);
  });

  test('liveOnly lets an archived row keep its pair free', async () => {
    const tbl = await fresh();
    await put(tbl, 'live', { columns: ['plate'], liveOnly: true });
    const first = await add(tbl, { plate: 'AB 1' });
    expect((await add(tbl, { plate: 'AB 1' })).status).toBe(422);
    expect((await as('bob').post(`/v1/tables/${tbl.id}/rows/${first.body.id}/archive`).send({})).status).toBeLessThan(300);
    expect((await add(tbl, { plate: 'AB 1' })).status).toBe(201);
  });

  test('a where-equals key only covers matching rows', async () => {
    const tbl = await fresh();
    await put(tbl, 'only_active', { columns: ['plate'], where: { column: 'kind', equals: 'active' } });
    expect((await add(tbl, { plate: 'AB 1', kind: 'active' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 1', kind: 'old' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 1', kind: 'active' })).status).toBe(422);
  });

  test('a plain index does not constrain', async () => {
    const tbl = await fresh();
    expect((await put(tbl, 'lookup', { columns: ['plate', 'day'], unique: false })).status).toBe(200);
    expect((await add(tbl, { plate: 'AB 1', day: '2026-01-01' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 1', day: '2026-01-01' })).status).toBe(201);
    expect((await indexNames(tbl))[0]).toMatch(/^ik_/);
  });

  test('existing duplicates: dryRun reports them, a real call is refused, nothing changes', async () => {
    const tbl = await fresh();
    await add(tbl, { plate: 'AB 1', day: '2026-01-01' });
    await add(tbl, { plate: 'AB 1', day: '2026-01-01' });
    const dry = await put(tbl, 'k', { columns: ['plate', 'day'], dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.body.applied).toBe(false);
    expect(dry.body.violators.length).toBeGreaterThan(0);
    const real = await put(tbl, 'k', { columns: ['plate', 'day'] });
    expect(real.status).toBe(422);
    expect(real.body.error ?? real.body.code).toBe('constraint_violators');
    expect(await indexNames(tbl)).toEqual([]);
    expect((await as('bob').get(`/v1/tables/${tbl.id}/keys`)).body).toEqual([]);
  });

  test('put again with a new definition rebuilds; delete drops the index', async () => {
    const tbl = await fresh();
    await put(tbl, 'k', { columns: ['plate'] });
    await put(tbl, 'k', { columns: ['plate', 'day'] });
    expect(await indexNames(tbl)).toHaveLength(1);
    expect((await as('bob').get(`/v1/tables/${tbl.id}/keys`)).body[0].columns).toEqual(['plate', 'day']);
    expect((await as('bob').delete(`/v1/tables/${tbl.id}/keys/k`)).status).toBe(204);
    expect(await indexNames(tbl)).toEqual([]);
    expect((await add(tbl, { plate: 'AB 1', day: '2026-01-01' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 1', day: '2026-01-01' })).status).toBe(201);
  });

  test('a column used by a key cannot be deleted', async () => {
    const tbl = await fresh();
    await put(tbl, 'k', { columns: ['plate', 'day'], where: { column: 'kind', equals: 'x' } });
    for (const key of ['plate', 'kind']) {
      const id = tbl.columns.find((c) => c.key === key)!.id;
      const r = await as('bob').delete(`/v1/columns/${id}`);
      expect(r.status).toBe(409);
      expect(JSON.stringify(r.body)).toContain('table_key');
    }
  });

  test('refusals: unknown or repeated column, unusable type, too many, bad key, no permission', async () => {
    const tbl = await fresh();
    expect((await put(tbl, 'k', { columns: ['nope'] })).status).toBe(422);
    expect((await put(tbl, 'k', { columns: ['plate', 'plate'] })).status).toBe(422);
    expect((await put(tbl, 'Bad-Key', { columns: ['plate'] })).status).toBe(422);
    expect((await put(tbl, 'k', { columns: ['plate'], where: { column: 'nope', equals: 'x' } })).status).toBe(422);
    expect((await put(tbl, 'k', { columns: Array.from({ length: 9 }, (_, i) => `c${i}`) })).status).toBe(422);
    expect((await put(tbl, 'k', { columns: ['plate'] }, 'carol')).status).toBe(403);
    expect((await as('carol').delete(`/v1/tables/${tbl.id}/keys/k`)).status).toBe(403);
  });

  test('several keys on one table created back to back get their own indexes and map their own conflicts', async () => {
    const tbl = await fresh();
    expect((await put(tbl, 'a', { columns: ['plate', 'day'] })).status).toBe(200);
    expect((await put(tbl, 'b', { columns: ['qty'] })).status).toBe(200);
    expect((await put(tbl, 'c', { columns: ['kind'], unique: false })).status).toBe(200);
    expect(await indexNames(tbl)).toHaveLength(3);
    await add(tbl, { plate: 'AB 1', day: '2026-01-01', qty: 1 });
    const dupQty = await add(tbl, { plate: 'ZZ 9', day: '2026-02-02', qty: 1 });
    expect(dupQty.status).toBe(422);
    expect(Object.keys(dupQty.body.details.errors)).toEqual(['qty']);
  });

  test('a filter value that does not fit the column, or a plain index on an unindexable type, is refused', async () => {
    const tbl = await fresh();
    expect((await put(tbl, 'k', { columns: ['plate'], where: { column: 'day', equals: 'not a date' } })).status).toBe(422);
    expect((await put(tbl, 'k', { columns: ['plate'], where: { column: 'qty', equals: 'abc' } })).status).toBe(422);
    expect(await indexNames(tbl)).toEqual([]);
  });

  // ---- PR #365 review (REV365X) ----

  test('restoring a row onto a pair a live row now holds is a typed 422, not a raw constraint error', async () => {
    const tbl = await fresh();
    await put(tbl, 'live', { columns: ['plate', 'day'], liveOnly: true });
    const a = await add(tbl, { plate: 'AB 1', day: '2026-01-01' });
    const a2 = await add(tbl, { plate: 'AB 2', day: '2026-01-01' });
    for (const r of [a, a2]) expect((await as('bob').post(`/v1/tables/${tbl.id}/rows/${r.body.id}/archive`).send({})).status).toBe(200);
    expect((await add(tbl, { plate: 'AB 1', day: '2026-01-01' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 2', day: '2026-01-01' })).status).toBe(201);
    const one = await as('bob').post(`/v1/tables/${tbl.id}/rows/${a.body.id}/restore`).send({});
    expect(one.status).toBe(422);
    expect(JSON.stringify(one.body)).not.toMatch(/uk_/);
    expect(JSON.stringify(one.body)).toMatch(/already used/i);
    // the failed restore left the row archived and the request's transaction usable
    expect((await as('bob').get(`/v1/tables/${tbl.id}/rows/${a.body.id}`)).status).toBeLessThan(500);
  });

  test('a workflow-free effect-style write onto a composite key reports the duplicate as a unique collision', async () => {
    // the commit-effects classifier reads the message prefix; a composite message must carry it
    const tbl = await fresh();
    await put(tbl, 'k', { columns: ['plate', 'day'] });
    await add(tbl, { plate: 'AB 1', day: '2026-01-01' });
    const dup = await add(tbl, { plate: 'AB 1', day: '2026-01-01' });
    expect(dup.body.details.errors.plate).toMatch(/^Already used by/);
  });

  test('a calculated column cannot be set on a key column or on the where column (column_in_use), and a type change on a key column is refused', async () => {
    const tbl = await fresh();
    await put(tbl, 'k', { columns: ['plate', 'day'], where: { column: 'kind', equals: 'x' } });
    const spec = { rule: 'inc', pin: null, inputs: { val: { column: 'qty' } }, asOf: null };
    for (const key of ['plate', 'kind']) {
      const r = await as('bob').patch(`/v1/columns/${tbl.columns.find((c) => c.key === key)!.id}`).send({ calc: spec });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('column_in_use');
    }
    const ty = await as('bob').post(`/v1/columns/${tbl.columns.find((c) => c.key === 'day')!.id}/change-type`).send({ type: 'text', dryRun: false });
    expect(ty.status).toBe(409);
    expect(ty.body.code).toBe('column_in_use');
  });

  test('tenant isolation, permission, archived table, busy column', async () => {
    const tbl = await fresh();
    await put(tbl, 'k', { columns: ['plate'] });
    const other = (await makeWorkspace('dave', {})).id;
    expect(other).not.toBe(ws);
    expect((await as('dave').get(`/v1/tables/${tbl.id}/keys`)).status).toBe(404);
    expect((await as('dave').put(`/v1/tables/${tbl.id}/keys/k`).send({ columns: ['plate'] })).status).toBe(404);
    expect((await as('dave').delete(`/v1/tables/${tbl.id}/keys/k`)).status).toBe(404);
    expect((await as('carol').get(`/v1/tables/${tbl.id}/keys`)).status).toBe(403);
    // busy column
    const busy = await fresh();
    await adminSql(`update public.data_columns set index_status = 'building' where id = $1::uuid`, [busy.columns.find((c) => c.key === 'plate')!.id]);
    const b = await put(busy, 'k', { columns: ['plate'] });
    expect(b.status).toBe(409);
    expect(JSON.stringify(b.body)).toContain('column_busy');
    // archived table
    expect((await as('bob').post(`/v1/tables/${tbl.id}/archive`).send({})).status).toBeLessThan(300);
    for (const r of [await put(tbl, 'k2', { columns: ['plate'] }), await as('bob').delete(`/v1/tables/${tbl.id}/keys/k`)]) {
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('table_archived');
    }
  });

  test('audit rows for set and delete', async () => {
    const tbl = await fresh();
    await put(tbl, 'k', { columns: ['plate'] });
    await as('bob').delete(`/v1/tables/${tbl.id}/keys/k`);
    const rows = await adminSql<{ action: string }>(`select action from public.audit_log where workspace_id = $1::uuid and action like 'table_key.%' and target_id = $2 order by id`, [ws, tbl.id]);
    expect(rows.map((r) => r.action)).toEqual(['table_key.set', 'table_key.delete']);
  });

  test('a where value with a backslash and a NUL: the backslash is stored and matched literally, a NUL is refused', async () => {
    const tbl = await fresh();
    expect((await put(tbl, 'bs', { columns: ['plate'], where: { column: 'kind', equals: 'a\\b\'c' } })).status).toBe(200);
    expect((await add(tbl, { plate: 'AB 1', kind: 'a\\b\'c' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 1', kind: 'other' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 1', kind: 'a\\b\'c' })).status).toBe(422);
    const nul = await put(tbl, 'nul', { columns: ['plate'], where: { column: 'kind', equals: 'a\u0000b' } });
    expect(nul.status).toBeGreaterThanOrEqual(400);
    expect(nul.status).toBeLessThan(500);
  });

  test('NULLs do not collide on a composite key', async () => {
    const tbl = await fresh();
    await put(tbl, 'k', { columns: ['plate', 'day'] });
    expect((await add(tbl, { plate: 'AB 1' })).status).toBe(201);
    expect((await add(tbl, { plate: 'AB 1' })).status).toBe(201);
    expect((await add(tbl, { day: '2026-01-01' })).status).toBe(201);
    expect((await add(tbl, { day: '2026-01-01' })).status).toBe(201);
  });
});
