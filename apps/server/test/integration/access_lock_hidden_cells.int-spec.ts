// A `hidden` state lock reaches the cells that are not plain values (spec 2026-11-20-state-lock-hidden-reads, D11, SLH-C3):
// a calculated column over a calculated column over the locked one (Review Focus 5) and the held cell of a locked file column.
// Fixture: items (secret number, c1 = secret, c2 = c1, docs file) with the state `review` hiding `secret` and `docs`; one row in `start`, one in `review`.
import { RuleDetailDTOSchema, type RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf } from '../support/physical';
import { SEED } from '../support/tokens';
import type { Actor } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { RowFileCells } from '../../src/modules/integrations/row-file-cells';

const SECRET = 7741;
const FILE = [{ path: 'ws/table/row/secret.txt', name: 'secret.txt', size: 5, mime: 'text/plain' }];

describe('[security] [access] a hidden state lock reaches calculated columns and file cells', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let items: { id: string; columns: { id: string; key: string }[] };
  let openId: string;
  let lockedId: string;
  const col = (key: string) => items.columns.find((c) => c.key === key)!.id;

  const read = async (user: 'alice' | 'carol', id: string): Promise<Record<string, unknown>> => {
    const r = await as(user).get(`/v1/tables/${items.id}/rows/${id}`);
    expect(r.status).toBe(200);
    return (r.body as { row: RowDTO }).row.values;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await setRoleKeys(ws, 'carol', ['clerk']);
    // a published rule that returns its input: the calculated columns are `same_val` over the column before them
    const created = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'same_val', name: 'same_val', kind: 'expression' });
    const ruleId = RuleDetailDTOSchema.parse(created.body).rule.id;
    await as('alice')
      .put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`)
      .send({ inputs: { val: { type: 'number', required: true } }, params: {}, body: { var: 'val' }, output: { type: 'number' }, tests: [{ name: 's', input: { val: 3 }, expect: 3 }] })
      .expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' }).expect(201);

    items = await makeTable(ws, 'alice', 'slh_cells', [colReq('number', { key: 'secret' }), colReq('number', { key: 'c1' }), colReq('number', { key: 'c2' }), colReq('file', { key: 'docs' })]);
    const calc = (column: string) => ({ calc: { rule: 'same_val', pin: null, inputs: { val: { column } }, asOf: null } });
    await as('alice').patch(`/v1/columns/${col('c1')}`).send(calc('secret')).expect(200);
    await as('alice').patch(`/v1/columns/${col('c2')}`).send(calc('c1')).expect(200);
    const wf = await makeWorkflow(ws, 'alice', {
      key: 'slh_cells_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
      ],
      binding: { tableId: items.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    await setGrant(ws, items.id, 'clerk', ['view']);
    for (const k of ['secret', 'docs']) await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'review', $3, 'hidden')`, [ws, wf.workflowId, col(k)]);
    const mk = async (): Promise<string> => ((await as('alice').post(`/v1/tables/${items.id}/rows`).send({ values: { secret: SECRET } })).body as RowDTO).id;
    [openId, lockedId] = [await mk(), await mk()];
    const rel = await relOf(adminSql, items.id);
    const stage = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'stage'`, [items.id]))[0]!.id;
    await adminSql(`update ${rel} set "${await columnPhysicalOf(adminSql, stage)}" = 'review' where id = $1`, [lockedId]);
    for (const id of [openId, lockedId]) await adminSql(`update ${rel} set "${await columnPhysicalOf(adminSql, col('docs'))}" = $1::jsonb where id = $2`, [JSON.stringify(FILE), id]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('calculated columns: a calc over a calc over the locked column is dropped with it on the row in the hiding state, kept elsewhere, and is no predicate for a member', async () => {
    const open = await read('carol', openId);
    expect(Object.keys(open)).toEqual(expect.arrayContaining(['secret', 'c1', 'c2']));
    const locked = await read('carol', lockedId);
    for (const k of ['secret', 'c1', 'c2']) expect(locked).not.toHaveProperty(k);
    expect(JSON.stringify(locked)).not.toContain(String(SECRET));
    const manager = await read('alice', lockedId);
    expect(Object.keys(manager)).toEqual(expect.arrayContaining(['secret', 'c1', 'c2']));
    // the oracle rule reaches the calc at depth two, whatever the state of the rows
    const sorted = await as('carol').get(`/v1/tables/${items.id}/rows`).query({ sort: 'c2:asc' });
    expect(sorted.status).toBe(422);
    expect(sorted.body.code).toBe('hidden_column');
    expect(sorted.body.details).toMatchObject({ reason: 'state_lock' });
  });

  test('file cells: the held cell of a locked file column is not served to a member, and is to a manager and to the engine', async () => {
    const actor = (over: Partial<Actor>): Actor => ({ kind: 'user', userId: null, roles: [], attributes: {}, ...over });
    const member = actor({ userId: SEED.users.carol, roles: ['clerk'] });
    const manager = actor({ userId: SEED.users.alice, roles: ['owner'] });
    const held = (a: Actor, rowId: string) =>
      t.app
        .get(DbService)
        .withTenant({ workspaceId: ws, actor: a, requestId: 'lock-hidden-held' }, (tx) => t.app.get(RowFileCells).heldCell(tx, a, ws, { tableId: items.id, rowId }, col('docs')));
    expect(await held(member, openId)).toEqual({ value: FILE });
    expect(await held(member, lockedId)).toBeNull();
    expect(await held(manager, lockedId)).toEqual({ value: FILE });
    expect(await held(actor({ kind: 'workflow', userId: null }), lockedId)).toEqual({ value: FILE });
  });
});
