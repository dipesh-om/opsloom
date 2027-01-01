// A row id repeated across two tables must not give one table's title to a link into the other (list and detail).
import type { LinkRef } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[rows] [security] link titles: a row id repeated across two target tables keeps each table\'s own title', () => {
  let t: TestApp;
  let srcId: string;
  let srcRow: string;

  beforeAll(async () => {
    t = await createTestApp();
    const ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const a = await makeAccessTable(ws, 'lt_a', { name: 'text' });
    const b = await makeAccessTable(ws, 'lt_b', { name: 'text' }, { moduleId: a.table.moduleId });
    const src = await makeAccessTable(ws, 'lt_src', { va: { link: 'a' }, vb: { link: 'b' } }, { moduleId: a.table.moduleId, linkTargets: new Map([['a', a], ['b', b]]) });
    for (const tb of [a, b]) await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, tb.columnsByKey.get('name')!.id, tb.table.id]);
    for (const tb of [a, b, src]) await setGrant(ws, tb.table.id, 'member', ['view'], {});
    const [u] = await insertAccessRows(a, [{ createdBy: SEED.users.alice, values: { name: 'Title in A' } }]);
    await insertAccessRows(b, [{ id: u, createdBy: SEED.users.alice, values: { name: 'Title in B' } }]); // the same uuid in the other table
    [srcRow] = await insertAccessRows(src, [{ createdBy: SEED.users.alice, values: { va: u, vb: u } }]);
    srcId = src.table.id;
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('list: each link column shows the title of its own target table', async () => {
    const r = await as('bob').get(`/v1/tables/${srcId}/rows`);
    expect(r.status).toBe(200);
    const row = (r.body.rows as { id: string; values: Record<string, LinkRef> }[]).find((x) => x.id === srcRow)!;
    expect(row.values.va.title).toBe('Title in A');
    expect(row.values.vb.title).toBe('Title in B');
  });

  test('detail: the same', async () => {
    const r = await as('bob').get(`/v1/tables/${srcId}/rows/${srcRow}`);
    expect(r.status).toBe(200);
    const values = r.body.row.values as Record<string, LinkRef>;
    expect(values.va.title).toBe('Title in A');
    expect(values.vb.title).toBe('Title in B');
  });
});
