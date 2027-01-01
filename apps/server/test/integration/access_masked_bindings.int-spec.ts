// CE-A3 A3.2b: function bindings (row, lookup, query, schema) resolve as the acting user and treat a masked column as absent:
// no mask string is handed to a function (it would look like data), and a filter, sort or lookup on it is refused.
import { createTestApp, type TestApp } from '../support/app';
import { type BindingFixture, makeBindingFixture } from '../support/binding-fixture';
import { dropCreatedWorkspaces, setColumnLevel } from '../support/factories';
import { as } from '../support/http';

jest.setTimeout(120_000);

describe('[security] [access] masked column and function bindings', () => {
  let t: TestApp;
  let fx: BindingFixture;
  let ws: string;
  let prId: string;
  const bind = (body: Record<string, unknown>) => as('dave').post(`/v1/workspaces/${ws}/functions/bindings`).send(body);

  beforeAll(async () => {
    t = await createTestApp();
    fx = await makeBindingFixture();
    ws = fx.ws;
    prId = fx.purchaseRequests.id;
    await setColumnLevel(ws, prId, 'amount', 'analyst', 'masked'); // dave: analyst, the fixture hid it; now masked
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('row, query, one and schema bindings see the column absent, the rest of the row intact', async () => {
    const r = await bind({
      rowRef: { tableId: prId, rowId: fx.prIds.south1 },
      bindings: [
        { name: 'row', kind: 'row' },
        { name: 'all', kind: 'query', table: 'purchase_requests', limit: 100 },
        { name: 'schema', kind: 'schema', tables: ['purchase_requests'] },
      ],
    });
    expect(r.status).toBe(200);
    const v = r.body.values as { row: { values: Record<string, unknown> }; all: { values: Record<string, unknown> }[]; schema: { purchase_requests: { columns: { key: string }[] } } };
    expect('amount' in v.row.values).toBe(false);
    expect(v.row.values.region).toBe('south');
    expect(v.all.length).toBeGreaterThan(0);
    expect(v.all.every((x) => !('amount' in x.values))).toBe(true);
    expect(v.schema.purchase_requests.columns.map((c) => c.key)).not.toContain('amount');
  });

  test('a filter, sort or lookup on the masked column is refused', async () => {
    const filter = await bind({ bindings: [{ name: 'q', kind: 'query', table: 'purchase_requests', filters: [{ column: 'amount', op: 'gt', value: 100 }] }] });
    expect([filter.status, filter.body.code]).toEqual([422, 'hidden_column']);
    const sort = await bind({ bindings: [{ name: 'q', kind: 'query', table: 'purchase_requests', sort: { column: 'amount', dir: 'asc' } }] });
    expect([sort.status, sort.body.code]).toEqual([422, 'hidden_column']);
    const lookup = await bind({ bindings: [{ name: 'l', kind: 'lookup', table: 'purchase_requests', column: 'amount', expr: '500' }] });
    expect([lookup.status, lookup.body.code]).toEqual([422, 'hidden_column']);
  });

  test('a user who reads the column still sees it (the premise)', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/functions/bindings`).send({ rowRef: { tableId: prId, rowId: fx.prIds.south1 }, bindings: [{ name: 'row', kind: 'row' }] });
    expect(r.status).toBe(200);
    expect('amount' in r.body.values.row.values).toBe(true);
  });
});
