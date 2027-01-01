// CE-A3 A3.2c: outbound automation reads real values because it must send them, so the SAVER must be able to read what it
// copies. A designer whose level on a column is masked cannot map it into a fan-out payload or filter on it (as for hidden).
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';

describe('[security] [access] masked column and fan-out invokers (saver must read what is copied)', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let wf: string;
  let table: string;
  const fan = (user: 'alice' | 'carol', extra: Record<string, unknown> = {}, mapping: Record<string, unknown> = { order_id: '$.payload.rowId' }) =>
    as(user).post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: table, keyTemplate: '{{rowId}}', ...extra } }, inputMapping: mapping });

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await grantPermissionRole(ws, 'carol', 'designer', ['design_workflows']);
    ({ workflowId: wf } = await makeWorkflow(ws, 'alice', {
      key: 'settle',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    }));
    table = (await makeTable(ws, 'alice', 'accounts', [colReq('text', { key: 'code' }), colReq('text', { key: 'phone' })])).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the premise: the designer maps a readable column', async () => {
    expect((await fan('carol', {}, { order_id: '$.payload.row.phone' })).status).toBe(201);
  });

  test('masked: mapping the column into the payload, or filtering on it, is refused for the designer; the owner still can', async () => {
    await setColumnLevel(ws, table, 'phone', 'member', 'masked');
    const mapped = await fan('carol', {}, { order_id: '$.payload.row.phone' });
    expect(mapped.status).toBe(422);
    expect(JSON.stringify(mapped.body)).toMatch(/cannot read column 'phone'/);
    expect((await fan('carol', { filters: [{ column: 'phone', op: 'eq', value: 'x' }] })).status).toBe(422);
    expect((await fan('carol', {}, { order_id: '$.payload.row.code' })).status).toBe(201); // an unmasked column is fine
    expect((await fan('alice', {}, { order_id: '$.payload.row.phone' })).status).toBe(201);
  });
});
