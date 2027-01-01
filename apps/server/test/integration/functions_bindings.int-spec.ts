// Track L Task 7 (docs/reference/features/functions.md). A dedicated file (not
// functions.int-spec.ts, Task 6's file) to avoid clashing with concurrent edits there (common.md).
//
// Stand-in swap: every scenario runs on REAL tables, rows, roles, attributes and access (`makeBindingFixture`,
// `test/support/binding-fixture.ts`): A's `TableCatalog`/`RowsService`, B's `QueryService` and K's `AccessService`
// decide what each user sees. carol reads everything, dave has `amount` hidden, erin is scoped to region 'south' by her
// attribute, frank has no access to either table.
import type { Binding } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { BindingResolver } from '../../src/modules/functions/binding-resolver';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeRowsBulk, makeTable, makeWorkspace, makeWorkflowFixture, setColumnLevel, setGrant, toTableMeta, trackWorkspace } from '../support/factories';
import { addStatusColumnForTest } from '../support/query-fixture';
import { type BindingFixture, makeBindingFixture } from '../support/binding-fixture';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

describe('[functions] binding resolution (real tables, rows and access)', () => {
  let t: TestApp;
  let fx: BindingFixture;
  let ws: string;
  let prId: string;

  const erin: Actor = { kind: 'user', userId: SEED.users.erin, roles: ['member', 'regional'], attributes: { region: 'south' } };
  const dave: Actor = { kind: 'user', userId: SEED.users.dave, roles: ['member', 'analyst'], attributes: {} };

  beforeAll(async () => {
    t = await createTestApp();
    fx = await makeBindingFixture();
    ws = fx.ws;
    prId = fx.purchaseRequests.id;
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const bind = (user: 'alice' | 'carol' | 'dave' | 'erin' | 'frank', body: Record<string, unknown>) =>
    as(user).post(`/v1/workspaces/${ws}/functions/bindings`).send(body);

  test('row, lookup and query resolve as the acting user (row scopes apply)', async () => {
    const r = await bind('erin', {
      rowRef: { tableId: prId, rowId: fx.prIds.south1 },
      bindings: [
        { name: 'row', kind: 'row' },
        { name: 'vendor', kind: 'lookup', table: 'vendors', column: 'id', expr: '{{row.values.vendor}}' },
        { name: 'open', kind: 'query', table: 'purchase_requests', filters: [{ column: 'approval', op: 'in', value: ['review'] }], limit: 100 },
      ],
    });
    expect(r.status).toBe(200);
    const v = r.body.values as { row: { id: string; displayId: string; version: number }; vendor: { values: { name: string } }; open: { id: string; values: { region: string } }[] };
    expect(v.row.id).toBe(fx.prIds.south1);
    expect(v.row.displayId).toEqual(expect.any(String));
    expect(v.vendor.values.name).toBe('Acme Metals');
    expect(v.open.map((x) => x.id).sort()).toEqual([fx.prIds.south1, fx.prIds.south2].sort()); // erin is region-scoped: north1 never leaks in
    expect(v.open.every((x) => x.values.region === 'south')).toBe(true);
  });

  test('the same query gives every user their own rows', async () => {
    const q = { bindings: [{ name: 'all', kind: 'query', table: 'purchase_requests', limit: 100 }] };
    const counts: Record<string, number> = {};
    for (const user of ['alice', 'carol', 'dave', 'erin'] as const) {
      const r = await bind(user, q);
      expect(r.status).toBe(200);
      counts[user] = (r.body.values.all as unknown[]).length;
    }
    expect(counts).toEqual({ alice: 5, carol: 5, dave: 5, erin: 3 });
  });

  test('link cells are ids, and lookups match by name, link id and list column', async () => {
    const row = await bind('carol', { rowRef: { tableId: prId, rowId: fx.prIds.south1 }, bindings: [{ name: 'row', kind: 'row' }] });
    expect((row.body.values.row as { values: { vendor: unknown } }).values.vendor).toBe(fx.vendorIds.south1);

    const r = await bind('carol', {
      bindings: [
        { name: 'byName', kind: 'lookup', table: 'vendors', column: 'name', expr: 'North Supplies' },
        { name: 'byLink', kind: 'lookup', table: 'purchase_requests', column: 'vendor', expr: fx.vendorIds.south2 },
        { name: 'byTag', kind: 'lookup', table: 'purchase_requests', column: 'tags', expr: 'b' },
        { name: 'missing', kind: 'lookup', table: 'vendors', column: 'name', expr: 'nobody' },
        { name: 'byIdGone', kind: 'lookup', table: 'vendors', column: 'id', expr: '00000000-0000-4000-8000-000000000000' },
        { name: 'byIdNoTemplateValue', kind: 'lookup', table: 'vendors', column: 'id', expr: '{{row.id}}' },
      ],
    });
    expect(r.status).toBe(200);
    const v = r.body.values as Record<string, { id: string; values: Record<string, unknown> } | null>;
    expect(v.byName?.id).toBe(fx.vendorIds.north1);
    expect(v.byLink?.id).toBe(fx.prIds.south2);
    expect(v.byTag?.id).toBe(fx.prIds.south2);
    expect(v.missing).toBeNull();
    expect(v.byIdGone).toBeNull();
    expect(v.byIdNoTemplateValue).toBeNull();
  });

  test('a lookup by id of a row the actor cannot read is null, not an error', async () => {
    const r = await bind('erin', { bindings: [{ name: 'v', kind: 'lookup', table: 'vendors', column: 'id', expr: fx.vendorIds.north1 }] });
    expect(r.status).toBe(200);
    expect(r.body.values.v).toBeNull();
  });

  test('hidden columns are absent from row, query and schema bindings', async () => {
    const r = await bind('dave', {
      rowRef: { tableId: prId, rowId: fx.prIds.south1 },
      bindings: [
        { name: 'row', kind: 'row' },
        { name: 'all', kind: 'query', table: 'purchase_requests', limit: 100 },
        { name: 'one', kind: 'lookup', table: 'purchase_requests', column: 'region', expr: 'north' },
        { name: 'schema', kind: 'schema', tables: ['purchase_requests'] },
      ],
    });
    expect(r.status).toBe(200);
    const v = r.body.values as {
      row: { values: Record<string, unknown> };
      all: { values: Record<string, unknown> }[];
      one: { values: Record<string, unknown> };
      schema: Record<string, { columns: { key: string }[] }>;
    };
    expect('amount' in v.row.values).toBe(false);
    expect(v.row.values.region).toBe('south');
    expect(v.all).toHaveLength(5);
    expect(v.all.every((x) => !('amount' in x.values))).toBe(true);
    expect('amount' in v.one.values).toBe(false);
    const columnKeys = v.schema.purchase_requests.columns.map((c) => c.key);
    expect(columnKeys).not.toContain('amount');
    expect(columnKeys).toEqual(expect.arrayContaining(['region', 'approval', 'vendor', 'tags', 'status']));
    // system columns are not row values
    expect(columnKeys).not.toContain('row_no');

    // the owner sees it
    const a = await bind('alice', { bindings: [{ name: 'schema', kind: 'schema', tables: ['purchase_requests'] }] });
    expect((a.body.values.schema.purchase_requests.columns as { key: string }[]).map((c) => c.key)).toContain('amount');
  });

  test('a binding filtering, looking up or sorting on a hidden column is refused (422 hidden_column)', async () => {
    const filter = await bind('dave', { bindings: [{ name: 'q', kind: 'query', table: 'purchase_requests', filters: [{ column: 'amount', op: 'gt', value: 100 }] }] });
    expect(filter.status).toBe(422);
    expect(filter.body.code).toBe('hidden_column');

    const sort = await bind('dave', { bindings: [{ name: 'q', kind: 'query', table: 'purchase_requests', sort: { column: 'amount', dir: 'asc' } }] });
    expect(sort.status).toBe(422);
    expect(sort.body.code).toBe('hidden_column');

    const lookup = await bind('dave', { bindings: [{ name: 'l', kind: 'lookup', table: 'purchase_requests', column: 'amount', expr: '500' }] });
    expect(lookup.status).toBe(422);
    expect(lookup.body.code).toBe('hidden_column');

    // a visible column sorts and filters fine, for the same user
    const ok = await bind('dave', { bindings: [{ name: 'q', kind: 'query', table: 'purchase_requests', filters: [{ column: 'region', op: 'eq', value: 'south' }], sort: { column: 'region', dir: 'asc' } }] });
    expect(ok.status).toBe(200);
    expect(ok.body.values.q).toHaveLength(3);
  });

  test('an unreadable rowRef is 404 not_found; a table the actor cannot view answers like a missing one', async () => {
    const scoped = await bind('erin', { rowRef: { tableId: prId, rowId: fx.prIds.north1 }, bindings: [{ name: 'row', kind: 'row' }] });
    expect(scoped.status).toBe(404);
    expect(scoped.body.code).toBe('not_found');

    const noView = await bind('frank', { rowRef: { tableId: prId, rowId: fx.prIds.south1 }, bindings: [{ name: 'row', kind: 'row' }] });
    expect(noView.status).toBe(404);
    expect(noView.body.code).toBe('not_found');

    const noViewSchema = await bind('frank', { bindings: [{ name: 's', kind: 'schema', tables: ['purchase_requests'] }] });
    expect(noViewSchema.status).toBe(404);
    expect(noViewSchema.body.code).toBe('not_found');

    const unknownTable = await bind('alice', { bindings: [{ name: 'q', kind: 'query', table: 'no_such_table' }] });
    expect(unknownTable.status).toBe(404);

    // query and lookup (by column or by id) of a table frank cannot view answer exactly like an unknown key
    for (const binding of [
      { name: 'q', kind: 'query', table: 'purchase_requests' },
      { name: 'l', kind: 'lookup', table: 'vendors', column: 'name', expr: 'Acme Metals' },
      { name: 'i', kind: 'lookup', table: 'vendors', column: 'id', expr: fx.vendorIds.south1 },
    ]) {
      const r = await bind('frank', { bindings: [binding] });
      expect([binding.name, r.status, r.body.code]).toEqual([binding.name, 404, 'not_found']);
    }
  });

  test('an archived row is not_found for a row binding, while lookup by id answers null (human decision, PR #22)', async () => {
    const created = await as('alice').post(`/v1/tables/${prId}/rows`).send({ values: { region: 'south', approval: 'review', amount: 1, vendor: fx.vendorIds.south1 } });
    expect(created.status).toBe(201);
    const rowId = created.body.id as string;
    const live = await bind('carol', { rowRef: { tableId: prId, rowId }, bindings: [{ name: 'row', kind: 'row' }] });
    expect(live.status).toBe(200);
    expect((await as('alice').post(`/v1/tables/${prId}/rows/${rowId}/archive`)).status).toBeLessThan(300);

    const viaBindings = await bind('carol', { rowRef: { tableId: prId, rowId }, bindings: [{ name: 'row', kind: 'row' }] });
    expect([viaBindings.status, viaBindings.body.code]).toEqual([404, 'not_found']);
    const noBindings = await bind('carol', { rowRef: { tableId: prId, rowId }, bindings: [] });
    expect([noBindings.status, noBindings.body.code]).toEqual([404, 'not_found']);

    const lookup = await bind('carol', { bindings: [{ name: 'v', kind: 'lookup', table: 'purchase_requests', column: 'id', expr: rowId }] });
    expect(lookup.status).toBe(200);
    expect(lookup.body.values.v).toBeNull();
  });

  test('the schema binding shows linkTable only to roles that can view the linked table', async () => {
    // analyst (dave) loses view on `vendors` alone; carol (viewer) keeps it. Both still view purchase_requests.
    await setGrant(ws, fx.vendors.id, 'analyst', []);
    try {
      const schema = { bindings: [{ name: 's', kind: 'schema', tables: ['purchase_requests'] }] };
      type S = { s: { purchase_requests: { columns: { key: string; linkTable: string | null }[] } } };
      const link = (r: { body: { values: unknown } }) => (r.body.values as S).s.purchase_requests.columns.find((c) => c.key === 'vendor')?.linkTable;
      const dave = await bind('dave', schema);
      expect(dave.status).toBe(200);
      expect(link(dave)).toBeNull();
      const carol = await bind('carol', schema);
      expect(link(carol)).toBe('vendors');
      expect(link(await bind('alice', schema))).toBe('vendors');
    } finally {
      await setGrant(ws, fx.vendors.id, 'analyst', ['view']);
    }
  });

  test('more than 10 query bindings -> binding_limit before any query', async () => {
    const bindings = Array.from({ length: 11 }, (_, i) => ({ name: `b${i}`, kind: 'lookup' as const, table: 'vendors', column: 'id' }));
    const r = await bind('alice', { bindings });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('binding_limit');
  });

  describe('row budget over real rows', () => {
    let bigKey: string;
    beforeAll(async () => {
      const big = await makeTable(ws, 'alice', 'big_bindings', [colReq('number', { key: 'n' })]);
      bigKey = big.key;
      await makeRowsBulk(await toTableMeta(big), 6000);
    });

    test('5,000 rows is the total across bindings', async () => {
      const r = await bind('alice', {
        bindings: [
          { name: 'a', kind: 'query', table: bigKey, limit: 3000 },
          { name: 'b', kind: 'query', table: bigKey, limit: 3000 },
        ],
      });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('binding_limit');
      // the row budget, not the 2 s deadline (same code): the check must be what refused it
      expect(r.body.message).toBe('Query bindings can return at most 5000 rows in total');
    });

    test('a single binding pages through the real cursor (500 per page) and returns distinct rows', async () => {
      const r = await bind('alice', { bindings: [{ name: 'a', kind: 'query', table: bigKey, limit: 1200 }] });
      expect(r.status).toBe(200);
      const rows = r.body.values.a as { id: string }[];
      expect(rows).toHaveLength(1200);
      expect(new Set(rows.map((x) => x.id)).size).toBe(1200);
    });

    test('an omitted query limit on small tables does not trip the budget (actual rows are counted)', async () => {
      const r = await bind('alice', {
        bindings: [
          { name: 'a', kind: 'query', table: 'vendors' },
          { name: 'b', kind: 'query', table: 'vendors' },
        ],
      });
      expect(r.status).toBe(200);
      expect(r.body.values.a).toHaveLength(3);
      expect(r.body.values.b).toHaveLength(3);
    });

    test('exactly 5,000 rows across two bindings is within budget', async () => {
      const r = await bind('alice', {
        bindings: [
          { name: 'a', kind: 'query', table: bigKey, limit: 2500 },
          { name: 'b', kind: 'query', table: bigKey, limit: 2500 },
        ],
      });
      expect(r.status).toBe(200);
      expect((r.body.values.a as unknown[]).length + (r.body.values.b as unknown[]).length).toBe(5000);
    });
  });

  test('read_as workflow reads the listed tables fully and nothing else', async () => {
    const resolver = t.app.get(BindingResolver);
    const ctx: TenantContext = { workspaceId: ws, actor: erin, requestId: 'req-readas' };
    const q = (table: string): Binding => ({ name: table, kind: 'query', table, limit: 100 });
    const values = await resolver.resolve(ctx, [q('purchase_requests'), q('vendors')], { readAs: 'workflow', readAsTables: [prId] });
    expect((values.purchase_requests as unknown[]).length).toBe(5); // full access to every purchase_requests row
    expect((values.vendors as unknown[]).length).toBe(2); // vendors is not in readAsTables: erin's normal region scope applies

    // without readAs, the same call is the plain acting-user read
    const plain = await resolver.resolve(ctx, [q('purchase_requests')], { readAs: 'actor', readAsTables: [prId] });
    expect((plain.purchase_requests as unknown[]).length).toBe(3);

    // read_as workflow also lifts a column hidden from the user (dave), on the listed table only
    const dctx: TenantContext = { workspaceId: ws, actor: dave, requestId: 'req-readas-dave' };
    const asWorkflow = await resolver.resolve(dctx, [{ name: 'pr', kind: 'query', table: 'purchase_requests', limit: 1 }], { readAs: 'workflow', readAsTables: [prId] });
    expect('amount' in (asWorkflow.pr as { values: Record<string, unknown> }[])[0].values).toBe(true);

    // and the row of a `row` binding follows the same gating
    const northRow = await resolver.resolve(ctx, [{ name: 'row', kind: 'row' }], {
      row: { tableId: prId, rowId: fx.prIds.north1 },
      readAs: 'workflow',
      readAsTables: [prId],
    });
    expect((northRow.row as { id: string }).id).toBe(fx.prIds.north1);
    await expect(resolver.resolve(ctx, [{ name: 'row', kind: 'row' }], { row: { tableId: prId, rowId: fx.prIds.north1 } })).rejects.toMatchObject({ code: 'not_found' });
  });

  test('start checks: readAsOwnBindings reads exactly the tables the function binds as the workflow, nothing else', async () => {
    const resolver = t.app.get(BindingResolver);
    const ctx: TenantContext = { workspaceId: ws, actor: erin, requestId: 'req-own-bindings' };
    const q = (table: string): Binding => ({ name: table, kind: 'query', table, limit: 100 });
    const own = { readAs: 'workflow' as const, readAsOwnBindings: true };
    // the bound table is lifted: purchase_requests in full (the actor alone sees 3)
    const one = await resolver.resolve(ctx, [q('purchase_requests')], own);
    expect((one.purchase_requests as unknown[]).length).toBe(5);
    // without the flag (every other caller) it is the plain acting-user read, even with readAs workflow
    expect(((await resolver.resolve(ctx, [q('purchase_requests')], { readAs: 'workflow' })).purchase_requests as unknown[]).length).toBe(3);
    expect(((await resolver.resolve(ctx, [q('purchase_requests')], { readAs: 'actor', readAsOwnBindings: true })).purchase_requests as unknown[]).length).toBe(3);
    // the run's row (not a binding of the function's tables) stays actor-read
    await expect(resolver.resolve(ctx, [{ name: 'row', kind: 'row' }], { ...own, row: { tableId: prId, rowId: fx.prIds.north1 } })).rejects.toMatchObject({ code: 'not_found' });
    // tenant isolation: a table key of another workspace is not found, whatever is bound
    const other = (await makeWorkspace('alice')).id;
    await makeTable(other, 'alice', 'elsewhere', [colReq('text', { key: 'code' })]);
    await expect(resolver.resolve(ctx, [q('elsewhere')], own)).rejects.toMatchObject({ code: 'not_found' });
  });

  test('the HTTP endpoint ignores read_as and run/calls kinds', async () => {
    const extraField = await bind('alice', { bindings: [], readAs: 'workflow' });
    expect(extraField.status).toBe(422);
    expect(extraField.body.code).toBe('validation_failed');

    const runKind = await bind('alice', { bindings: [{ name: 'r', kind: 'run' }] });
    expect(runKind.status).toBe(422);
    expect(runKind.body.code).toBe('validation_failed');

    const callsKind = await bind('alice', { bindings: [{ name: 'c', kind: 'calls' }] });
    expect(callsKind.status).toBe(422);
    expect(callsKind.body.code).toBe('validation_failed');
  });

  test('schema binding lists status columns with the bound workflow states, and links by table key', async () => {
    const r = await bind('alice', { bindings: [{ name: 's', kind: 'schema', tables: ['purchase_requests'] }] });
    expect(r.status).toBe(200);
    const schema = r.body.values.s.purchase_requests as { columns: { key: string; type: string; linkTable: string | null }[]; statuses: Record<string, unknown> };
    expect(schema.statuses.status).toEqual({
      workflowKey: fx.workflowKey,
      states: [
        { key: 'draft', name: 'draft', kind: 'initial' },
        { key: 'approved', name: 'approved', kind: 'normal' },
      ],
    });
    expect(schema.columns.find((c) => c.key === 'vendor')).toMatchObject({ type: 'link', linkTable: 'vendors' });
    expect(schema.columns.find((c) => c.key === 'status')?.type).toBe('status');
  });

  test('a status column bound to a never-published workflow lists no states (draft states are not a reader\'s)', async () => {
    const table = await makeTable(ws, 'alice', 'draft_status_tbl', [colReq('text', { key: 'name' })]);
    await addStatusColumnForTest(table.id, 'stage', ['secret_draft_state']);
    const wf = await makeWorkflowFixture(ws, { status: 'draft', transitions: [], states: ['secret_draft_state'], bindTo: { tableId: table.id, statusColumnKey: 'stage' } });
    const [{ key: wfKey }] = await adminSql<{ key: string }>(`select key from public.workflows where id = $1`, [wf.id]);
    const r = await bind('alice', { bindings: [{ name: 's', kind: 'schema', tables: ['draft_status_tbl'] }] });
    expect(r.status).toBe(200);
    expect(r.body.values.s.draft_status_tbl.statuses).toEqual({ stage: { workflowKey: wfKey, states: [] } });
  });

  test('a status column hidden from the actor drops out of the schema binding statuses too', async () => {
    const hidden = await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'status'`, [prId]);
    await adminSql(
      `insert into public.column_access (workspace_id, table_id, column_id, role_key, level) values ($1, $2, $3, 'analyst', 'hidden')`,
      [ws, prId, hidden[0].id],
    );
    try {
      const r = await bind('dave', { bindings: [{ name: 's', kind: 'schema', tables: ['purchase_requests'] }] });
      expect(r.status).toBe(200);
      expect(r.body.values.s.purchase_requests.statuses).toEqual({});
      expect((r.body.values.s.purchase_requests.columns as { key: string }[]).map((c) => c.key)).not.toContain('status');
    } finally {
      await adminSql(`delete from public.column_access where column_id = $1 and role_key = 'analyst'`, [hidden[0].id]);
    }
  });

  test('a column restricted for another role only is hidden from that role in every binding kind and visible to the rest', async () => {
    // `tags` gets an explicit level for `viewer` (carol) alone. carol's map now hides it; dave (analyst) and alice keep it.
    await setColumnLevel(ws, prId, 'tags', 'viewer', 'hidden');
    try {
      const body = (extra: Record<string, unknown> = {}) => ({
        ...extra,
        bindings: [
          { name: 'row', kind: 'row' },
          { name: 'all', kind: 'query', table: 'purchase_requests', limit: 100 },
          { name: 'one', kind: 'lookup', table: 'purchase_requests', column: 'region', expr: 'south' },
          { name: 'schema', kind: 'schema', tables: ['purchase_requests'] },
        ],
      });
      type Out = {
        row: { values: Record<string, unknown> };
        all: { values: Record<string, unknown> }[];
        one: { values: Record<string, unknown> };
        schema: { purchase_requests: { columns: { key: string }[] } };
      };
      const rowRef = { rowRef: { tableId: prId, rowId: fx.prIds.south1 } };

      const carol = await bind('carol', body(rowRef));
      expect(carol.status).toBe(200);
      const c = carol.body.values as Out;
      expect('tags' in c.row.values).toBe(false);
      expect(c.all.every((x) => !('tags' in x.values))).toBe(true);
      expect('tags' in c.one.values).toBe(false);
      expect(c.schema.purchase_requests.columns.map((x) => x.key)).not.toContain('tags');
      expect(c.row.values.region).toBe('south'); // the rest of the row is untouched

      const filter = await bind('carol', { bindings: [{ name: 'q', kind: 'query', table: 'purchase_requests', filters: [{ column: 'tags', op: 'has_any', value: ['a'] }] }] });
      expect([filter.status, filter.body.code]).toEqual([422, 'hidden_column']);
      const lookup = await bind('carol', { bindings: [{ name: 'l', kind: 'lookup', table: 'purchase_requests', column: 'tags', expr: 'a' }] });
      expect([lookup.status, lookup.body.code]).toEqual([422, 'hidden_column']);

      for (const user of ['dave', 'alice'] as const) {
        const r = await bind(user, body(rowRef));
        expect(r.status).toBe(200);
        const v = r.body.values as Out;
        expect(v.row.values.tags).toEqual(['a']);
        expect(v.schema.purchase_requests.columns.map((x) => x.key)).toContain('tags');
      }
    } finally {
      await adminSql(`delete from public.column_access where table_id = $1 and role_key = 'viewer'`, [prId]);
    }
  });

  test('the table key resolves in the request workspace only', async () => {
    // `vendors` exists in this workspace; a request scoped to another workspace of the same user cannot read it.
    const other = await as('alice').post('/v1/workspaces').send({ name: `Other ${Date.now()}` });
    expect(other.status).toBe(201);
    await trackWorkspace(other.body.id);
    const r = await as('alice')
      .post(`/v1/workspaces/${other.body.id}/functions/bindings`)
      .send({ bindings: [{ name: 'q', kind: 'query', table: 'vendors' }] });
    expect(r.status).toBe(404);
  });
});
