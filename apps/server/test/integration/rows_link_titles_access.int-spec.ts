// Two target tables sharing a row uuid; the reader may view one but not the other
// (no table grant / row scope excludes it / title column hidden). Five readers: list, detail, export, writer result, field history.
import type { LinkRef } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

type Row = { id: string; version: number; values: Record<string, LinkRef | string | null> };

describe('[rows] [security] link titles: shared uuid, one target viewable, one not', () => {
  let t: TestApp;
  let ws: string;
  let srcId: string;
  let srcRow: string;
  let vaCol: string;
  let vbCol: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member', frank: 'member' })).id;
    const other = (await makeWorkspace('alice', {})).id;
    const a = await makeAccessTable(ws, 'rv_a', { name: 'text' });
    const b = await makeAccessTable(ws, 'rv_b', { name: 'text' }, { moduleId: a.table.moduleId });
    const src = await makeAccessTable(ws, 'rv_src', { va: { link: 'a' }, vb: { link: 'b' }, note: 'text' }, { moduleId: a.table.moduleId, linkTargets: new Map([['a', a], ['b', b]]) });
    const c = await makeAccessTable(other, 'rv_c', { name: 'text' });
    for (const [w, tb] of [[ws, a], [ws, b], [other, c]] as const) await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [w, tb.columnsByKey.get('name')!.id, tb.table.id]);
    for (const r of ['both', 'aonly', 'bonly', 'bscoped', 'bnotitle']) await addRole(ws, r, []);
    await setRoleKeys(ws, 'bob', ['both']);
    await setRoleKeys(ws, 'carol', ['aonly']);
    await setRoleKeys(ws, 'dave', ['bonly']);
    await setRoleKeys(ws, 'erin', ['aonly', 'bscoped']);
    await setRoleKeys(ws, 'frank', ['aonly', 'bnotitle']);
    for (const r of ['both', 'aonly', 'bonly', 'bscoped', 'bnotitle']) await setGrant(ws, src.table.id, r, ['view', 'edit', 'export'], {});
    for (const r of ['both', 'aonly']) await setGrant(ws, a.table.id, r, ['view'], {});
    for (const r of ['both', 'bonly', 'bnotitle']) await setGrant(ws, b.table.id, r, ['view'], {});
    await setGrant(ws, b.table.id, 'bscoped', ['view'], { view: { '==': [{ var: 'row.name' }, 'nobody'] } });
    await setColumnLevel(ws, b.table.id, 'name', 'bnotitle', 'hidden');

    const [u] = await insertAccessRows(a, [{ createdBy: SEED.users.alice, values: { name: 'Title in A' } }]);
    await insertAccessRows(b, [{ id: u, createdBy: SEED.users.alice, values: { name: 'Title in B' } }]);
    await insertAccessRows(c, [{ id: u, createdBy: SEED.users.alice, values: { name: 'Title in WS2' } }]);
    [srcRow] = await insertAccessRows(src, [{ createdBy: SEED.users.alice, values: {} }]);
    srcId = src.table.id;
    vaCol = src.columnsByKey.get('va')!.id;
    vbCol = src.columnsByKey.get('vb')!.id;
    // the change goes through the writer so field history records it (null -> u on both link columns)
    const cur = (await as('bob').get(`/v1/tables/${srcId}/rows/${srcRow}`)).body.row as Row;
    const p = await as('bob').patch(`/v1/tables/${srcId}/rows/${srcRow}`).send({ values: { va: u, vb: u }, expectedVersion: cur.version });
    expect(p.status).toBe(200);
    // access tables carry no wb_row_after trigger: record the same change in row_history directly (the reader path is what is under test)
    await adminSql(`insert into public.row_history (workspace_id, table_id, row_id, changes, origin, actor_id) values ($1, $2, $3, $4::jsonb, 'api', $5)`, [
      ws, srcId, srcRow, JSON.stringify([{ column: 'va', old: null, new: u }, { column: 'vb', old: null, new: u }]), SEED.users.bob,
    ]);
  }, 120_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  // expected [va title, vb title] per user; null = no title
  const cases: [SeedUser, string | null, string | null][] = [
    ['bob', 'Title in A', 'Title in B'],
    ['carol', 'Title in A', null], // no grant on B
    ['dave', null, 'Title in B'], // no grant on A (A column is read first)
    ['erin', 'Title in A', null], // B row outside the view scope
    ['frank', 'Title in A', null], // B title column hidden
  ];
  const titles = (v: Record<string, unknown>) => [(v.va as LinkRef).title, (v.vb as LinkRef).title];

  test.each(cases)('list: %s', async (user, ta, tb) => {
    const r = await as(user).get(`/v1/tables/${srcId}/rows`);
    expect(r.status).toBe(200);
    const row = (r.body.rows as Row[]).find((x) => x.id === srcRow)!;
    expect(titles(row.values)).toEqual([ta, tb]);
    expect(JSON.stringify(r.body)).not.toContain('WS2');
  });

  test.each(cases)('detail: %s', async (user, ta, tb) => {
    const r = await as(user).get(`/v1/tables/${srcId}/rows/${srcRow}`);
    expect(r.status).toBe(200);
    expect(titles(r.body.row.values)).toEqual([ta, tb]);
    expect(JSON.stringify(r.body)).not.toContain('WS2');
  });

  test.each(cases)('export csv: %s', async (user, ta, tb) => {
    const r = await as(user).get(`/v1/tables/${srcId}/export`).buffer(true).parse((res, cb) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (s += d));
      res.on('end', () => cb(null, s));
    });
    expect(r.status).toBe(200);
    const text = r.body as string;
    expect(text).not.toContain('WS2');
    if (ta) expect(text).toContain(ta);
    else expect(text).not.toContain('Title in A');
    if (tb) expect(text).toContain(tb);
    else expect(text).not.toContain('Title in B');
  });

  test.each(cases)('writer result (PATCH note): %s', async (user, ta, tb) => {
    const cur = (await as(user).get(`/v1/tables/${srcId}/rows/${srcRow}`)).body.row as Row;
    const r = await as(user).patch(`/v1/tables/${srcId}/rows/${srcRow}`).send({ values: { note: `by ${user}` }, expectedVersion: cur.version });
    expect(r.status).toBe(200);
    const row = (r.body.row ?? r.body) as Row;
    expect(titles(row.values)).toEqual([ta, tb]);
  });

  test.each(cases)('field history: %s', async (user, ta, tb) => {
    for (const [col, want] of [[vaCol, ta], [vbCol, tb]] as const) {
      const r = await as(user).get(`/v1/tables/${srcId}/rows/${srcRow}/related?kind=field_history&key=${col}&history=all`);
      expect(r.status).toBe(200);
      expect(r.body.groups[0].latest).toMatchObject({ type: 'change', fromTitle: null, toTitle: want });
      expect(JSON.stringify(r.body)).not.toContain('WS2');
    }
    const listed = await as(user).get(`/v1/tables/${srcId}/rows/${srcRow}/related?kind=field_history`);
    expect(listed.status).toBe(200);
    const by = (k: string) => (listed.body.groups as { group: { key: string }; latest: { toTitle: string | null } }[]).find((g) => g.group.key === k)?.latest.toTitle;
    expect([by(vaCol), by(vbCol)]).toEqual([ta, tb]);
  });
});
