// The refusal of a write that a block check stops uses the access the READ path uses: the table-level access lowered by the state lock of the
// row's stored state (ACCESS-BLOCKEDBYCHECKS-STATE-LOCK). A check that reads a column a state hides from the writer gets the generic
// answer, never its own text and the column it points at.
// Fixture: items (secret, remark) with the state `review` hiding `secret`; the check "a secret needs a remark" reads `secret` and names `remark`.
import type { RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf } from '../support/physical';

const MESSAGE = 'A row with a secret needs a remark';
const GENERIC = 'This row does not pass a check on this table';

describe('[rules] [access] a block check and the access lowered by a state lock', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let items: { id: string; columns: { id: string; key: string }[] };
  let wfId: string;

  const newRow = async (stage: string): Promise<RowDTO> => {
    const created = (await as('alice').post(`/v1/tables/${items.id}/rows`).send({ values: { secret: 5, remark: 'x' } })).body as RowDTO;
    const rel = await relOf(adminSql, items.id);
    const stageCol = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'stage'`, [items.id]))[0]!.id;
    await adminSql(`update ${rel} set "${await columnPhysicalOf(adminSql, stageCol)}" = $1 where id = $2`, [stage, created.id]);
    const r = await as('alice').get(`/v1/tables/${items.id}/rows/${created.id}`);
    return (r.body as { row: RowDTO }).row;
  };
  // clears the remark: the check (a secret needs a remark) fails
  const clear = (user: 'alice' | 'carol', row: RowDTO) => as(user).patch(`/v1/tables/${items.id}/rows/${row.id}`).send({ values: { remark: null }, expectedVersion: row.version });

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await setRoleKeys(ws, 'carol', ['clerk']);
    items = await makeTable(ws, 'alice', 'bbc_lock', [colReq('number', { key: 'secret' }), colReq('text', { key: 'remark' })]);
    const check = {
      key: 'secret_needs_remark',
      label: 'A secret needs a remark',
      expression: { or: [{ '!': [{ var: 'secret' }] }, { '!': [{ '!': [{ var: 'remark' }] }] }] },
      inputs: { secret: { column: 'secret' }, remark: { column: 'remark' } },
      severity: 'block',
      message: MESSAGE,
      columns: ['remark'],
    };
    await as('alice').patch(`/v1/tables/${items.id}`).send({ checks: [check] }).expect(200);
    const wf = await makeWorkflow(ws, 'alice', {
      key: 'bbc_lock_wf',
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
    wfId = wf.workflowId;
    await setGrant(ws, items.id, 'clerk', ['view', 'create', 'edit']);
    const secretId = items.columns.find((c) => c.key === 'secret')!.id;
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'review', $3, 'hidden')`, [ws, wfId, secretId]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('[core] a row in the state that hides the column the check reads: the writer gets the generic refusal, not the text of the check', async () => {
    const row = await newRow('review');
    const r = await clear('carol', row);
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { _value: GENERIC } } });
    expect(JSON.stringify(r.body)).not.toContain(MESSAGE);
    expect((r.body as { details: { errors: Record<string, string> } }).details.errors).not.toHaveProperty('remark');
  });

  test('[core] a row in a state that hides nothing: the writer keeps the specific message under the column the check names', async () => {
    const row = await newRow('start');
    const r = await clear('carol', row);
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { remark: MESSAGE } } });
  });

  test('[core] a manager is not lowered by the lock: the specific message on the row in the hiding state', async () => {
    const row = await newRow('review');
    const r = await clear('alice', row);
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { remark: MESSAGE } } });
  });

  test('[core] an insert is unchanged: no stored state, so no lock, and the writer who sees the columns gets the specific message', async () => {
    const r = await as('carol').post(`/v1/tables/${items.id}/rows`).send({ values: { secret: 5 } });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { remark: MESSAGE } } });
  });
});
