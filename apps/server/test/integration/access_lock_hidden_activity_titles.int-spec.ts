// Part C: the surfaces that name a row or show its past. A column some state hides, on a row IN that state, must be hidden from a member in
//  - the row's activity feed (the old AND the new value of an edit),
//  - a link TITLE to the row (the title column of the target is the hidden one) and the link facet's label,
//  - the titles of rows that link TO a row (row detail `linksIn`), the member's notification label, the related field history,
//  - the link facet's value search (`q=`): a hidden title must not be an oracle.
// A row in another state keeps its title; a manager sees everything.
import type { RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf } from '../support/physical';
import { SEED } from '../support/tokens';

jest.setTimeout(300_000);

const OLD = 'ACT-OLD-7741';
const NEW = 'ACT-NEW-7742';
const TITLE_IN_REVIEW = 'TITLESECRET-55';
const TITLE_OPEN = 'OPENTITLE-66';

describe('[security] [access] a hidden state lock reaches the activity feed, link titles and the link facet', () => {
  let t: TestApp;
  let ws: string;
  let vendors: { id: string; columns: { id: string; key: string }[] };
  let orders: { id: string; columns: { id: string; key: string }[] };
  const vendorIds: Record<string, string> = {};
  let orderId: string;
  const orderIds: Record<string, string> = {};

  const setStage = async (tableId: string, rowId: string, state: string): Promise<void> => {
    const stage = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'stage'`, [tableId]))[0]!.id;
    await adminSql(`update ${await relOf(adminSql, tableId)} set "${await columnPhysicalOf(adminSql, stage)}" = $2 where id = $1`, [rowId, state]);
  };
  const toReview = (vendor: string): Promise<void> => setStage(vendors.id, vendorIds[vendor]!, 'review');
  const titleColumn = (tableId: string, key: string) => adminSql(`update public.data_tables set title_column_id = (select id from public.data_columns where table_id = $1 and key = $2) where id = $1`, [tableId, key]);
  const lockHidden = async (workflowId: string, tableCols: { id: string; key: string }[], keys: string[]): Promise<void> => {
    const put = await as('bob').put(`/v1/workflows/${workflowId}/state-locks`).send(keys.map((k) => ({ stateKey: 'review', columnId: tableCols.find((c) => c.key === k)!.id, level: 'hidden' })));
    expect(put.status).toBe(200);
  };
  const flowOf = (tableId: string, key: string) =>
    makeWorkflow(ws, 'bob', {
      key,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'review', name: 'Review', kind: 'normal' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
    });

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    vendors = await makeTable(ws, 'bob', 'act_slh_v', [colReq('text', { key: 'name' }), colReq('text', { key: 'secret' })]);
    orders = await makeTable(ws, 'bob', 'act_slh_o', [colReq('text', { key: 'ref' }), colReq('link', { key: 'vendor', linkTableId: vendors.id })]);
    await titleColumn(vendors.id, 'name');
    await titleColumn(orders.id, 'ref');
    const wf = await flowOf(vendors.id, 'act_slh_wf');
    const wfO = await flowOf(orders.id, 'act_slh_wf_o');
    for (const tb of [vendors, orders]) await setGrant(ws, tb.id, 'member', ['view']);
    for (const k of ['name', 'secret', 'stage']) await setColumnLevel(ws, vendors.id, k, 'member', 'read');
    for (const k of ['ref', 'vendor', 'stage']) await setColumnLevel(ws, orders.id, k, 'member', 'read');
    await lockHidden(wf.workflowId, vendors.columns, ['name', 'secret']);
    await lockHidden(wfO.workflowId, orders.columns, ['ref']);
    for (const [key, name] of [['locked', TITLE_IN_REVIEW], ['open', TITLE_OPEN]] as const) {
      const v = await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name, secret: OLD } });
      expect(v.status).toBe(201);
      vendorIds[key] = (v.body as RowDTO).id;
    }
    // the manager edits the secret while the row is in `start` (readable then), so the feed holds OLD and NEW
    const row = (await as('bob').get(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}`)).body.row as RowDTO;
    expect((await as('bob').patch(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}`).send({ values: { secret: NEW }, expectedVersion: row.version })).status).toBe(200);
    const o = await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref: 'o1', vendor: vendorIds.locked } });
    expect(o.status).toBe(201);
    orderId = (o.body as RowDTO).id;
    for (const [ref, vendor] of [['o2', 'open'], ['o3', 'open']] as const) {
      const r = await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref, vendor: vendorIds[vendor] } });
      expect(r.status).toBe(201);
      orderIds[ref] = (r.body as RowDTO).id;
    }
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const titleOf = async (user: 'bob' | 'carol', ref: string): Promise<unknown> => {
    const rows = (await as(user).get(`/v1/tables/${orders.id}/rows`)).body.rows as RowDTO[];
    return (rows.find((r) => r.values.ref === ref)!.values.vendor as { title: string | null } | null)?.title;
  };
  const facet = (user: 'bob' | 'carol', q?: string) => as(user).get(`/v1/tables/${orders.id}/facets/${orders.columns.find((c) => c.key === 'vendor')!.id}${q === undefined ? '' : `?q=${q}`}`);

  test('before the row enters the hiding state a member reads its title, and its secret edit', async () => {
    expect(await titleOf('carol', 'o1')).toBe(TITLE_IN_REVIEW);
    expect(JSON.stringify((await as('carol').get(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}/activity`)).body)).toContain(NEW);
  });

  // the wb#751 oracle rule: a column hidden in ANY state is unusable as a predicate, so the member's search over the title matches nothing in any state
  // (also for a row in a state that does not hide it): safer than a per-row answer, which would still tell a member which rows are in the hiding state
  test('the facet search over a title hidden in some state finds nothing for a member, even for a row in an unlocked state; the manager finds it', async () => {
    const probe = await facet('carol', 'OPENTITLE');
    expect(JSON.stringify(probe.body)).not.toContain(TITLE_OPEN);
    expect(((probe.body as { values?: unknown[] }).values ?? []).length === 0 || probe.status === 422).toBe(true);
    expect(JSON.stringify((await facet('bob', 'OPENTITLE')).body)).toContain(TITLE_OPEN);
  });

  test('in the hiding state: the activity feed has neither the old nor the new value for a member, and the manager still has them', async () => {
    await toReview('locked');
    const feed = await as('carol').get(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}/activity`);
    expect(feed.status).toBe(200);
    expect(JSON.stringify(feed.body)).not.toContain(OLD);
    expect(JSON.stringify(feed.body)).not.toContain(NEW);
    expect(JSON.stringify((await as('bob').get(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}/activity`)).body)).toContain(NEW);
  });

  test('a link to the row shows no title to a member (the other row keeps its title) and the manager sees both', async () => {
    expect(await titleOf('carol', 'o1')).toBeFalsy();
    expect(await titleOf('carol', 'o2')).toBe(TITLE_OPEN);
    expect(await titleOf('bob', 'o1')).toBe(TITLE_IN_REVIEW);
  });

  test('the link facet: no label for the row in the hiding state, and a search for its title finds nothing (no oracle); the manager still finds it', async () => {
    expect(JSON.stringify((await facet('carol')).body)).not.toContain(TITLE_IN_REVIEW);
    const probe = await facet('carol', 'TITLESECRET');
    expect(JSON.stringify(probe.body)).not.toContain(TITLE_IN_REVIEW);
    expect(((probe.body as { values?: unknown[] }).values ?? []).length === 0 || probe.status === 422).toBe(true);
    expect(JSON.stringify((await facet('bob', 'TITLESECRET')).body)).toContain(TITLE_IN_REVIEW);
    expect(orderId).toBeTruthy();
  });

  // the surfaces below follow the same rule: the row's own state hides the value from a member; before it a member sees it; the manager always does
  const related = (user: 'bob' | 'carol') => as(user).get(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}/related?kind=field_history`);
  const notes = async (user: 'bob' | 'carol') => JSON.stringify((await as(user).get(`/v1/workspaces/${ws}/notifications`)).body);
  const linksIn = async (user: 'bob' | 'carol') => JSON.stringify((await as(user).get(`/v1/tables/${vendors.id}/rows/${vendorIds.open}`)).body.linksIn);

  test('incoming-link titles: a row that links here and is in the hiding state shows no title to a member; one in another state keeps it', async () => {
    expect(await linksIn('carol')).toContain('"o3"');
    await setStage(orders.id, orderIds.o3!, 'review');
    const member = await linksIn('carol');
    expect(member).toContain('"o2"');
    expect(member).not.toContain('"o3"');
    expect(await linksIn('bob')).toContain('"o3"');
  });

  test('collab label: an assignment notification names the row by title only while the member may see it', async () => {
    expect((await as('bob').put(`/v1/tables/${vendors.id}/rows/${vendorIds.open}/assignees`).send({ userIds: [SEED.users.carol] })).status).toBe(200);
    expect(await notes('carol')).toContain(TITLE_OPEN);
    expect((await as('bob').put(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}/assignees`).send({ userIds: [SEED.users.carol] })).status).toBe(200);
    expect(await notes('carol')).not.toContain(TITLE_IN_REVIEW);
  });

  test('mention label: a mention on a row in the hiding state names no title to the member, while the title is shown for an open row', async () => {
    const mention = (row: string, body: string) => as('bob').post(`/v1/tables/${vendors.id}/rows/${row}/comments`).send({ kind: 'comment', body, mentions: [SEED.users.carol] });
    expect((await mention(vendorIds.open, 'mention-open')).status).toBe(201);
    expect((await mention(vendorIds.locked, 'mention-locked')).status).toBe(201);
    const mine = await notes('carol');
    expect(mine).toContain('mention-open');
    expect(mine).toContain('mention-locked');
    expect(mine).not.toContain(TITLE_IN_REVIEW);
  });

  test('follower label: an edit of a followed row in the hiding state names no title to the follower', async () => {
    expect((await as('carol').put(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}/follow`)).status).toBe(204);
    const current = (await as('bob').get(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}`)).body.row as RowDTO;
    expect((await as('bob').patch(`/v1/tables/${vendors.id}/rows/${vendorIds.locked}`).send({ values: { secret: 'FOLLOW-NEW-1' }, expectedVersion: current.version })).status).toBe(200);
    const mine = await notes('carol');
    expect(mine).not.toContain(TITLE_IN_REVIEW);
    expect(mine).not.toContain('FOLLOW-NEW-1');
  });

  test('related field history: the hidden column has no history for a member (neither value), the manager has it', async () => {
    const member = await related('carol');
    expect(member.status).toBe(200);
    expect(JSON.stringify(member.body)).not.toContain(OLD);
    expect(JSON.stringify(member.body)).not.toContain(NEW);
    expect(JSON.stringify((await related('bob')).body)).toContain(NEW);
  });
});
