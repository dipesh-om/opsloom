// CE-A3 A3.2d: the CSV export renders a masked column as its mask, never the value (an export does not unmask).
import { encodeFilters, RuleDetailDTOSchema } from '@wb/types';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { expectNoSecretInCells, UUID_CELL } from '../support/csv-leak';
import { as } from '../support/http';

const SECRET = 'S3CR3T-9137';
const DIFF = {
  inputs: { lhs: { type: 'number', required: true }, rhs: { type: 'number', required: true } },
  params: {},
  body: { '-': [{ var: 'lhs' }, { var: 'rhs' }] },
  output: { type: 'number' },
  tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 2 }],
};

/** RFC 4180: rows of cells, quotes doubled inside quoted cells, CRLF or LF between rows. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') (row.push(cell), (cell = ''));
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) (row.push(cell), rows.push(row));
  return rows;
}

describe('[security] [access] masked column in the CSV export', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;

  // the export route is rate limited per user; each call here starts with a clean bucket
  const csv = async (user: 'alice' | 'carol', path = `/v1/tables/${tableId}/export`) => {
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
    return as(user)
      .get(path)
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, data));
      });
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const tbl = await makeTable(ws, 'alice', 'xp', [colReq('text', { key: 'name', label: 'NAME' }), colReq('text', { key: 'ssn', label: 'SSN' }), colReq('number', { key: 'salary', label: 'SALARY' }), colReq('text', { key: 'gone', label: 'GONE' })]);
    tableId = tbl.id;
    await setGrant(ws, tableId, 'member', ['view', 'export']);
    for (const name of ['one', 'two']) {
      expect((await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name, ssn: SECRET, salary: 123456, gone: 'HIDDEN-VALUE' } })).status).toBe(201);
    }
    await setColumnLevel(ws, tableId, 'ssn', 'member', 'masked');
    await setColumnLevel(ws, tableId, 'salary', 'member', 'masked');
    await setColumnLevel(ws, tableId, 'gone', 'member', 'hidden');
    await adminSql(`update public.data_columns set mask = '{"kind":"last","n":4}'::jsonb where table_id = $1 and key = 'ssn'`, [tableId]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a masked reader gets the mask in a column of its own, never the value; a hidden column is absent', async () => {
    const r = await csv('carol');
    expect(r.status).toBe(200);
    const text = r.body as string;
    const [head, ...lines] = parseCsv(text);
    expect(head).toEqual(['ID', 'NAME', 'SSN', 'SALARY']);
    expect(lines).toHaveLength(2);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('123456');
    expect(text).not.toContain('HIDDEN-VALUE');
  });

  test('the mask is the stored format applied to the value (last 4 of the ssn), and the number column is fully masked', async () => {
    const lines = parseCsv((await csv('carol')).body as string);
    const [, name, ssn, salary] = lines.find((l) => l.includes('one'))!;
    expect(name).toBe('one');
    expect(ssn).toMatch(/9137$/);
    expect(ssn).not.toContain('S3CR3T');
    expect(salary).not.toMatch(/\d/);
  });

  test('the owner exports the real values', async () => {
    const text = (await csv('alice')).body as string;
    expect(text).toContain(SECRET);
    expect(text).toContain('123456');
  });

  test('a row the reader cannot view is not exported (view scope still applies)', async () => {
    await setGrant(ws, tableId, 'member', ['view', 'export'], { view: { '==': [{ var: 'row.name' }, 'one'] } });
    const lines = parseCsv((await csv('carol')).body as string);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('one');
    await setGrant(ws, tableId, 'member', ['view', 'export']);
  });

  test('the audit entry carries counts only', async () => {
    await csv('carol');
    const rows = await adminSql<{ data: unknown }>(`select data from public.audit_log where workspace_id = $1 and action = 'export.table' order by id desc limit 1`, [ws]);
    expect(JSON.stringify(rows[0].data)).not.toContain(SECRET);
  });
  const body = async (user: 'alice' | 'carol', path?: string) => (await csv(user, path)).body as string;
  let n = 0;

  test('[security] a state lock that hides the masked column on a row prints an empty cell: neither the mask nor the value', async () => {
    let tbl = await makeAccessTable(ws, `xplock${++n}`, { name: 'text', stage: 'status', ssn: 'text' });
    await setGrant(ws, tbl.table.id, 'member', ['view', 'export']);
    const wf = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'approved'], transitions: [], bindTo: { tableId: tbl.table.id, statusColumnKey: 'stage' } });
    const { DbService } = await import('../../src/db/db.service');
    const { loadTableMeta } = await import('../../src/modules/access/interim/table-catalog');
    tbl = await t.app.get(DbService).withWorker(ws, 'reload-xp', (tx) => loadTableMeta(tx, tbl.table.id));
    await setColumnLevel(ws, tbl.table.id, 'ssn', 'member', 'masked');
    await insertAccessRows(tbl, [{ values: { name: 'locked', stage: 'approved', ssn: SECRET } }, { values: { name: 'open', stage: 'draft', ssn: SECRET } }]);
    const ssnId = tbl.columnsByKey.get('ssn')!.id;
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'approved', $3, 'hidden')`, [ws, wf.id, ssnId]);
    const text = await body('carol', `/v1/tables/${tbl.table.id}/export`);
    expect(text).not.toContain(SECRET);
    const [head, ...rows] = parseCsv(text);
    const at = head!.indexOf('ssn');
    expect(rows.find((r) => r.includes('locked'))![at]).toBe('');
    expect(rows.find((r) => r.includes('open'))![at]).toMatch(/9137$|^\W+/); // the open row still shows a mask
    expect(rows.find((r) => r.includes('open'))![at]).not.toBe('');
  });

  test('[security] filter, sort, search and a saved view on the masked column cannot probe the value through the export', async () => {
    const f = encodeFilters([{ column: 'ssn', op: 'eq', value: SECRET }]);
    const filtered = await csv('carol', `/v1/tables/${tableId}/export?filters=${encodeURIComponent(String(f))}`);
    expect(filtered.status).toBe(422);
    expect(JSON.stringify(filtered.body)).not.toContain(SECRET);
    expect((await csv('carol', `/v1/tables/${tableId}/export?sort=ssn:asc`)).status).toBe(422);
    const searched = await csv('carol', `/v1/tables/${tableId}/export?search=S3CR3T`);
    expect(searched.status).toBe(200);
    expect(parseCsv(searched.body as string).length).toBe(1); // header only: search does not match a masked column
    expect(searched.body as string).not.toContain(SECRET);
    const v = await as('alice').post(`/v1/tables/${tableId}/views`).send({ name: 'by ssn', scope: 'shared', filters: [{ column: 'ssn', op: 'eq', value: SECRET }], sort: null, search: null, columns: [] });
    expect(v.status).toBe(201);
    const viaView = await csv('carol', `/v1/tables/${tableId}/export?view=${v.body.id}`);
    expect(viaView.body && JSON.stringify(viaView.body)).not.toContain(SECRET);
    // the view's masked clause is dropped for this reader or the export is refused: never a match on the value alone
    if (viaView.status === 200) expect(parseCsv(viaView.body as string).length).toBe(3);
  });

  test('[security] a mask that starts with a formula trigger is prefixed with a quote', async () => {
    const tbl = await makeTable(ws, 'alice', `xpinj${++n}`, [colReq('text', { key: 'name', label: 'NAME' }), colReq('text', { key: 'ssn', label: 'SSN' })]);
    await setGrant(ws, tbl.id, 'member', ['view', 'export']);
    expect((await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'inj', ssn: '=SUM(1)+XYZ9' } })).status).toBe(201);
    await setColumnLevel(ws, tbl.id, 'ssn', 'member', 'masked');
    await adminSql(`update public.data_columns set mask = '{"kind":"first_last","a":2,"b":2}'::jsonb where table_id = $1 and key = 'ssn'`, [tbl.id]);
    const [, row] = parseCsv(await body('carol', `/v1/tables/${tbl.id}/export`));
    expect(row![2]!.startsWith(`'=S`)).toBe(true);
    expect(row![2]).not.toContain('SUM(1)');
    await adminSql(`update public.data_columns set mask = '{"kind":"first_last","a":2,"b":2}'::jsonb where table_id = $1 and key = 'ssn'`, [tbl.id]);
    // an at-sign start is guarded the same way
    await adminSql(`update public.data_columns set mask = '{"kind":"first_last","a":1,"b":1}'::jsonb where table_id = $1 and key = 'ssn'`, [tbl.id]);
    expect((await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'at', ssn: '@handle-9999' } })).status).toBe(201);
    const at = parseCsv(await body('carol', `/v1/tables/${tbl.id}/export`)).find((r) => r.includes('at'))!;
    expect(at[2]!.startsWith(`'@`)).toBe(true);
  });

  test('[security] a reader who also holds unmask_data still gets the mask in the export', async () => {
    await grantPermissionRole(ws, 'carol', 'revealer', ['unmask_data']);
    const text = await body('carol');
    expect(text).not.toContain(SECRET);
    const [head, ...rows] = parseCsv(text);
    expect(rows[0]![head!.indexOf('SSN')]).toMatch(/9137$/);
  });

  test('[security] a calculated column over the masked column is absent, and a link whose title is the masked column carries no title', async () => {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'diff_ab', name: 'diff_ab', kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(DIFF).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: '2020-01-01' }).expect(201);
    const people = await makeTable(ws, 'alice', `xppeople${++n}`, [colReq('text', { key: 'ssn', label: 'SSN' })]);
    const orders = await makeTable(ws, 'alice', `xporders${++n}`, [
      colReq('number', { key: 'price', label: 'PRICE' }),
      colReq('number', { key: 'cost', label: 'COST' }),
      colReq('number', { key: 'margin', label: 'MARGIN' }),
      colReq('link', { key: 'who', label: 'WHO', linkTableId: people.id }),
    ]);
    for (const tb of [people, orders]) await setGrant(ws, tb.id, 'member', ['view', 'export']);
    const titleCol = people.columns.find((x) => x.key === 'ssn')!.id;
    expect((await as('alice').patch(`/v1/tables/${people.id}`).send({ titleColumnId: titleCol })).status).toBe(200);
    const person = await as('alice').post(`/v1/tables/${people.id}/rows`).send({ values: { ssn: 'PERSON-SECRET-7788' } });
    expect(person.status).toBe(201);
    expect((await as('alice').post(`/v1/tables/${orders.id}/rows`).send({ values: { price: 1000, cost: 400, who: person.body.id } })).status).toBe(201);
    const margin = orders.columns.find((x) => x.key === 'margin')!.id;
    expect((await as('alice').patch(`/v1/columns/${margin}`).send({ calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
    // a row written after the calc exists, so margin holds a value (600) for the owner
    expect((await as('alice').post(`/v1/tables/${orders.id}/rows`).send({ values: { price: 1000, cost: 400, who: person.body.id } })).status).toBe(201);
    await setColumnLevel(ws, orders.id, 'cost', 'member', 'masked');
    await setColumnLevel(ws, people.id, 'ssn', 'member', 'masked');
    const text = await body('carol', `/v1/tables/${orders.id}/export`);
    const [head, ...rows] = parseCsv(text);
    expect(head).not.toContain('MARGIN'); // the calc over a masked input is hidden
    // 600 (margin) and 400 (cost) must be in NO cell: ID is pinned to the row code (and still scanned); WHO is the linked row's random UUID
    // (no title for this reader), pinned to a UUID and not scanned, because a random UUID can contain `600` by chance (the old whole-text
    // check failed on that); a non-UUID value in WHO fails. Every row must also be as wide as the header.
    expectNoSecretInCells([head!, ...rows], ['600', '400'], { pinned: { ID: /^XPO-\d{4}$/ }, generated: { WHO: UUID_CELL } });
    expect(text).not.toContain('PERSON-SECRET-7788');
    for (const r of rows) expect(r[head!.indexOf('WHO')] ?? '').not.toContain('PERSON');
    // control: the owner sees the calc and the real values
    const owner = await body('alice', `/v1/tables/${orders.id}/export`);
    const [ownerHead, ...ownerRows] = parseCsv(owner);
    expect(ownerRows).toHaveLength(2);
    for (const r of ownerRows) expect(r).toHaveLength(ownerHead!.length);
    for (const r of ownerRows) expect(Number(r[ownerHead!.indexOf('COST')])).toBe(400); // parsed cells, not a whole-text match a random UUID could satisfy
    expect(ownerRows.map((r) => Number(r[ownerHead!.indexOf('MARGIN')]))).toContain(600);
  });
});
