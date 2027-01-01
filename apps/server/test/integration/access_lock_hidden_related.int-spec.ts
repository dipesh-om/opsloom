// The oracle rule (SLH-E2) on related rows: grouping the rows that point at this one by a column some state of the related table's workflow
// hides is a predicate, so a member gets 422 hidden_column with reason state_lock, whatever the state of the grouped rows; a manager groups.
import type { RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf } from '../support/physical';

jest.setTimeout(120_000);

const SECRET = 'RELATED-HIDDEN-5521';

describe('[security] [access] related rows: a column some state hides does not group', () => {
  let t: TestApp;
  let ws: string;
  let vendors: { id: string };
  let orders: { id: string; columns: { id: string; key: string }[] };
  let vendor: RowDTO;
  const orderIds: Record<string, string> = {};
  const col = (key: string) => orders.columns.find((c) => c.key === key)!.id;
  const related = (user: 'alice' | 'bob' | 'carol', q: string) => as(user).get(`/v1/tables/${vendors.id}/rows/${vendor.id}/related?${q}`);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    vendors = await makeTable(ws, 'bob', 'rel_slh_v', [colReq('text', { key: 'name' })]);
    orders = await makeTable(ws, 'bob', 'rel_slh_o', [colReq('text', { key: 'ref' }), colReq('text', { key: 'secret' }), colReq('text', { key: 'note' }), colReq('link', { key: 'vendor', linkTableId: vendors.id }), colReq('link', { key: 'buyer', linkTableId: vendors.id })]);
    const wf = await makeWorkflow(ws, 'bob', {
      key: 'rel_slh_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
      ],
      binding: { tableId: orders.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    for (const tb of [vendors, orders]) await setGrant(ws, tb.id, 'member', ['view']);
    await setColumnLevel(ws, vendors.id, 'name', 'member', 'read');
    for (const k of ['ref', 'secret', 'note', 'vendor', 'buyer', 'stage']) await setColumnLevel(ws, orders.id, k, 'member', 'read');
    for (const k of ['secret', 'buyer']) await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'review', $3, 'hidden')`, [ws, wf.workflowId, col(k)]);
    vendor = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'V' } })).body as RowDTO;
    // both rows start in `start`; the column is hidden by the state `review`, which no row is in: the rule holds whatever the row states
    for (const [ref, secret] of [['a', SECRET], ['b', 'other-value']]) {
      const r = await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref, secret, note: `n-${ref}`, vendor: vendor.id, buyer: vendor.id } });
      expect(r.status).toBe(201);
      orderIds[ref as string] = (r.body as RowDTO).id;
    }
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** Puts one order into the state `review`, the one that hides `secret` and `buyer`. */
  const toReview = async (ref: string): Promise<void> => {
    const stage = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'stage'`, [orders.id]))[0]!.id;
    await adminSql(`update ${await relOf(adminSql, orders.id)} set "${await columnPhysicalOf(adminSql, stage)}" = 'review' where id = $1`, [orderIds[ref]]);
  };
  const allRows = (body: { groups: { latest: { row: RowDTO } | null; history?: { row: RowDTO }[] }[] }): RowDTO[] => body.groups.flatMap((g) => [...(g.latest ? [g.latest.row] : []), ...(g.history ?? []).map((h) => h.row)]);

  test('rows pointing at this one (incoming): the one in the hiding state has no value for a member, the one in another state keeps it, a manager sees both', async () => {
    await toReview('a');
    const r = await related('carol', `kind=link&key=${col('vendor')}&history=all`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    const byRef = new Map(allRows(r.body).map((x) => [x.values.ref, x]));
    expect(byRef.get('a')!.values.secret).toBeUndefined();
    expect(byRef.get('b')!.values.secret).toBe('other-value');
    const manager = await related('bob', `kind=link&key=${col('vendor')}&history=all`);
    expect(JSON.stringify(manager.body)).toContain(SECRET);
  });

  test('the row this one points at (outgoing): a link column the row\'s own state hides gives a member no group, a manager keeps it, a row in another state keeps it', async () => {
    await toReview('a');
    const ofRow = (user: 'bob' | 'carol', ref: string) => as(user).get(`/v1/tables/${orders.id}/rows/${orderIds[ref]}/related?kind=link`);
    const keys = (b: { groups: { group: { key: string } }[] }) => b.groups.map((g) => g.group.key);
    const member = await ofRow('carol', 'a');
    expect(member.status).toBe(200);
    expect(keys(member.body)).toContain(`${col('vendor')}:out`);
    expect(keys(member.body)).not.toContain(`${col('buyer')}:out`);
    expect(keys((await ofRow('bob', 'a')).body)).toContain(`${col('buyer')}:out`);
    expect(keys((await ofRow('carol', 'b')).body)).toContain(`${col('buyer')}:out`);
  });

  test('a member grouping by it gets 422 hidden_column with the reason, and no value in the answer', async () => {
    const r = await related('carol', `kind=link&key=${col('vendor')}&groupBy=${col('secret')}`);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('hidden_column');
    expect(r.body.details).toMatchObject({ column: 'secret', reason: 'state_lock' });
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
  });

  test('a manager groups by it; a member grouping by an unrelated column is unaffected', async () => {
    const manager = await related('bob', `kind=link&key=${col('vendor')}&groupBy=${col('secret')}`);
    expect(manager.status).toBe(200);
    expect(manager.body.groups.length).toBeGreaterThanOrEqual(2);
    const member = await related('carol', `kind=link&key=${col('vendor')}&groupBy=${col('note')}`);
    expect(member.status).toBe(200);
    expect(member.body.groups.length).toBeGreaterThanOrEqual(2);
  });
});
