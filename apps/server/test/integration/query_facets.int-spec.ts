import { encodeFilters, LIMITS, type FacetResult, type FacetValue, type FilterClause, type RowDTO, type TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import type { TenantContext } from '../../src/common/request-context';
import { AccessService } from '../../src/modules/access/access.service';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { relOf } from '../support/physical';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, setColumnLevel } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';
import { SEED, type SeedUser } from '../support/tokens';

// track-b-query.md Task 9 (cascading facets) and Task 10 (group counts). ROW_ACCESS is the FakeRowAccess delegating
// to K's real AccessService, as in query_access: "hidden/out of scope for carol" is an override layered on top.

const fake = new FakeRowAccess();
let t: TestApp;
let fx: QueryFixture;
let meta: TableMeta;

beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  fx = await makeQueryFixture();
  await seedQueryRows(fx);
  meta = await t.app.get(DbService).withTenant(ctx('alice'), (tx) => t.app.get(TableCatalog).load(tx, fx.itemsId));
}, 60_000);

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

beforeEach(() => fake.reset());

const ctx = (user: SeedUser): TenantContext => ({
  workspaceId: fx.ws,
  actor: { kind: 'user', userId: SEED.users[user], roles: user === 'alice' ? ['owner'] : ['member'], attributes: {} },
  requestId: 'req-query-facets',
});

type Kind = 'facets' | 'group-counts';
interface FacetCall { filters?: FilterClause[]; search?: string; q?: string; limit?: string | number; viewAs?: string; tz?: string; user?: SeedUser }

const urlOf = (kind: Kind, key: string) => `/v1/tables/${fx.itemsId}/${kind}/${fx.columns[key]!.id}`;
const call = (kind: Kind, key: string, p: FacetCall = {}) => {
  const { filters, user = 'alice', limit, ...rest } = p;
  return as(user)
    .get(urlOf(kind, key))
    .query({ ...(filters ? { filters: encodeFilters(filters) } : {}), ...(limit !== undefined ? { limit: String(limit) } : {}), ...rest });
};
async function get(kind: Kind, key: string, p: FacetCall = {}): Promise<FacetResult> {
  const r = await call(kind, key, p);
  if (r.status !== 200) throw new Error(`${kind} ${key}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as FacetResult;
}
const facet = (key: string, p: FacetCall = {}) => get('facets', key, p);
const groups = (key: string, p: FacetCall = {}) => get('group-counts', key, p);
const summary = (r: FacetResult) => r.values.map((x) => [x.value, x.count]);

const rowsUrl = () => `/v1/tables/${fx.itemsId}/rows`;
const names = async (filters: FilterClause[]): Promise<string[]> => {
  const r = await as('alice').get(rowsUrl()).query({ filters: encodeFilters(filters) });
  expect(r.status).toBe(200);
  return (r.body.rows as RowDTO[]).map((x) => String(x.values.name));
};
const ownerIs = (userId: string) => ({ sql: `"r"."${meta.columnsByKey.get('owner')!.physicalName}" = $1`, params: [userId] });
const profileName = async (user: SeedUser): Promise<string> =>
  (await adminSql<{ n: string }>(`select coalesce(nullif(full_name, ''), email) as n from public.profiles where id = $1`, [SEED.users[user]]))[0]!.n;
const resetTuning = () => t.app.get(QueryService).withTuning({ statementTimeoutMs: LIMITS.statementTimeoutMs, forceSlowList: false });

describe('[query] facets', () => {
  test('values with counts, ordered by count desc then value, (Empty) included', async () => {
    expect((await facet('stage')).values).toEqual([
      { value: 'a', label: 'Alpha', count: 2 },
      { value: 'b', label: 'Beta', count: 1 },
      { value: 'c', label: 'Gamma', count: 1 },
      { value: null, label: '(Empty)', count: 1 },
    ]);
    expect((await facet('stage')).partial).toBe(false);
  });

  test("cascading: other filters apply, the column's own filter does not", async () => {
    const f: FilterClause[] = [{ column: 'approval', op: 'in', value: ['review'] }, { column: 'stage', op: 'in', value: ['b'] }];
    expect((await facet('stage', { filters: f })).values.map((x) => x.value)).toEqual(['b', 'c']); // own stage filter ignored
    expect((await facet('owner', { filters: f })).values).toEqual([expect.objectContaining({ value: SEED.users.dave, count: 1 })]); // both apply
  });

  test('search (row search) and q (value search) narrow values', async () => {
    expect((await facet('owner', { search: 'apple' })).values.map((x) => x.value)).toEqual([SEED.users.carol]);
    expect((await facet('vendor', { q: 'bet' })).values.map((x) => x.label)).toEqual(['V2 Beta']);
    expect((await facet('stage', { q: 'amm' })).values).toEqual([{ value: 'c', label: 'Gamma', count: 1 }]); // matches the option label
    expect((await facet('name', { q: 'APP' })).values.map((x) => x.value).sort()).toEqual(['Apple pie', 'apple']);
    expect((await facet('owner', { q: 'zzz-no-such-person' })).values).toEqual([]);
  });

  test('member facet labels are the profile name (else email)', async () => {
    const owner = (await facet('owner')).values;
    expect(owner.find((x) => x.value === SEED.users.carol)).toEqual({ value: SEED.users.carol, label: await profileName('carol'), count: 2 });
    expect(owner.find((x) => x.value === null)).toEqual({ value: null, label: '(Empty)', count: 1 });
  });

  test('[security] member facet: a user who is not a member of THIS workspace gets no name (label is the uuid), and q cannot find them', async () => {
    // bob shares the seed acme workspace with alice (so profiles RLS shows alice his row) but is not in fx.ws
    const owner = meta.columnsByKey.get('owner')!.physicalName;
    const bobName = await profileName('bob');
    await adminSql(`update ${await relOf(adminSql, fx.itemsId)} set "${owner}" = $1 where id = $2`, [SEED.users.bob, fx.rowIds['apple']]);
    try {
      const r = await facet('owner');
      expect(r.values.find((x) => x.value === SEED.users.bob)).toEqual({ value: SEED.users.bob, label: SEED.users.bob, count: 1 });
      expect(JSON.stringify(r)).not.toContain(bobName);
      expect((await facet('owner', { q: bobName })).values).toEqual([]);
      expect((await facet('owner', { q: await profileName('carol') })).values.map((x) => x.value)).toEqual([SEED.users.carol]); // positive control
    } finally {
      await adminSql(`update ${await relOf(adminSql, fx.itemsId)} set "${owner}" = $1 where id = $2`, [SEED.users.carol, fx.rowIds['apple']]);
    }
  });

  test('link facet shows the linked row title', async () => {
    const r = await facet('vendor');
    expect(r.values[0]).toEqual({ value: fx.vendorRows.V1, label: 'V1 Acme', count: 2 });
    expect(r.values.map((x) => x.label)).toEqual(['V1 Acme', 'V2 Beta', 'V3 Gamma', '(Empty)']);
  });

  test('checkbox facet: true/false values labelled Yes/No, (Empty) for null', async () => {
    expect((await facet('done')).values).toEqual([
      { value: false, label: 'No', count: 2 },
      { value: true, label: 'Yes', count: 2 },
      { value: null, label: '(Empty)', count: 1 },
    ]);
  });

  test('status facet uses the option label; created_by is a member facet', async () => {
    expect(summary(await facet('approval'))).toEqual([['review', 2], ['done', 1], ['draft', 1], [null, 1]]);
    // the system created_by column is facetable through its own column id
    const cb = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'created_by'`, [fx.itemsId]))[0];
    if (cb) {
      const r = await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${cb.id}`);
      expect(r.status).toBe(200);
    }
  });

  test('multi_select facets count each tag', async () => {
    expect((await facet('tags')).values).toEqual([
      { value: 'x', label: 'x', count: 2 },
      { value: 'y', label: 'y', count: 2 },
      { value: null, label: '(Empty)', count: 2 },
      { value: 'z', label: 'z', count: 1 },
    ]);
  });

  test('(Empty) value filters back to the same rows: in [null] for a text column', async () => {
    for (const key of ['notes', 'name']) {
      const empty = (await facet(key)).values.find((x) => x.value === null)!;
      expect(empty.label).toBe('(Empty)');
      expect((await names([{ column: key, op: 'in', value: [null] }])).length).toBe(empty.count);
      expect(empty.count).toBeGreaterThan(0);
    }
    // '' and null fold into one bucket: notes has null (grape) and '' (the blank row)
    expect((await facet('notes')).values.find((x) => x.value === null)!.count).toBe(2);
  });

  test("(Empty) value filters back to the same rows: has_any [null] for a multi_select ('{}' and null fold)", async () => {
    const empty = (await facet('tags')).values.find((x) => x.value === null)!;
    expect(empty.count).toBe(2);
    expect((await names([{ column: 'tags', op: 'has_any', value: [null] }])).sort()).toEqual(['', 'banana']);
  });

  test('(Empty) value filters back to the same rows: in [null] for single_select, status, member and link', async () => {
    for (const key of ['stage', 'approval', 'owner', 'vendor']) {
      const empty = (await facet(key)).values.find((x) => x.value === null)!;
      expect([key, empty.label]).toEqual([key, '(Empty)']);
      const rows = await names([{ column: key, op: 'in', value: [null] }]);
      expect([key, rows]).toEqual([key, ['banana']]);
      expect([key, rows.length]).toEqual([key, empty.count]);
    }
  });

  test("relative-date filters use the workspace time zone by default (facets and group counts): 01:00 IST is already 'today' in Kolkata", async () => {
    // 2026-09-26T19:30Z is 01:00 on the 27th in Asia/Kolkata and still the 26th in UTC (query_filters uses the same instant)
    const svc = t.app.get(QueryService);
    svc.withTuning({ clock: () => new Date('2026-09-26T19:30:00Z') });
    await adminSql(`update public.workspaces set settings = settings || '{"timezone": "Asia/Kolkata"}'::jsonb where id = $1`, [fx.ws]);
    try {
      const filters: FilterClause[] = [{ column: 'at', op: 'eq', value: { relative: 'today' } }];
      for (const kind of ['facets', 'group-counts'] as const) {
        expect([kind, (await get(kind, 'name', { filters })).values.map((x) => x.value).sort()]).toEqual([kind, ['apple', 'grape']]);
        expect([kind, (await get(kind, 'name', { filters, tz: 'UTC' })).values.map((x) => x.value)]).toEqual([kind, ['apple']]);
      }
    } finally {
      await adminSql(`update public.workspaces set settings = settings - 'timezone' where id = $1`, [fx.ws]);
      svc.withTuning({ clock: () => new Date() });
    }
  });

  test('limit caps values (default 200, max 1000)', async () => {
    expect((await facet('name', { limit: 2 })).values).toHaveLength(2);
    for (const limit of ['1001', '0']) {
      const r = await call('facets', 'name', { limit });
      expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    }
    expect((await call('facets', 'name', { limit: 1000 })).status).toBe(200);
  });

  test('timeout returns partial with no values', async () => {
    t.app.get(QueryService).withTuning({ statementTimeoutMs: 1, forceSlowList: true });
    try {
      expect(await facet('name')).toEqual({ values: [], partial: true });
    } finally {
      resetTuning();
    }
    expect((await facet('name')).partial).toBe(false);
  });

  test('facet on number → invalid_filter; on a hidden column → hidden_column; unknown column id → 404', async () => {
    const num = await call('facets', 'amount');
    expect([num.status, num.body.code]).toEqual([422, 'invalid_filter']);
    const file = await call('facets', 'doc');
    expect([file.status, file.body.code]).toEqual([422, 'invalid_filter']);
    fake.grant('carol', fx.itemsId, { columns: { ...(await fake.effectiveAccess(ctx('carol'), fx.itemsId)).columns, notes: 'hidden' } });
    const hidden = await call('facets', 'notes', { user: 'carol' });
    expect([hidden.status, hidden.body.code]).toEqual([422, 'hidden_column']);
    const filt = await call('facets', 'stage', { user: 'carol', filters: [{ column: 'notes', op: 'is_empty' }] });
    expect([filt.status, filt.body.code]).toEqual([422, 'hidden_column']);
    expect((await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${SEED.users.alice}`)).status).toBe(404);
    expect((await as('alice').get(`/v1/tables/${fx.itemsId}/facets/not-a-uuid`)).status).toBe(404);
  });

  test('archived rows are not counted', async () => {
    await adminSql(`update ${await relOf(adminSql, fx.itemsId)} set archived_at = now() where id = $1`, [fx.rowIds['apple']]);
    try {
      expect(summary(await facet('stage'))).toEqual([['a', 1], ['b', 1], ['c', 1], [null, 1]]);
    } finally {
      await adminSql(`update ${await relOf(adminSql, fx.itemsId)} set archived_at = null where id = $1`, [fx.rowIds['apple']]);
    }
  });

  test('[access] row predicate applies to facet counts', async () => {
    fake.grant('carol', fx.itemsId, { rowPredicate: { view: ownerIs(SEED.users.carol) } });
    expect((await facet('stage', { user: 'carol' })).values).toEqual([{ value: 'a', label: 'Alpha', count: 2 }]);
    // no count of out-of-scope rows: dave's rows, the empty owner and the other tags/vendors are all absent
    expect(summary(await facet('owner', { user: 'carol' }))).toEqual([[SEED.users.carol, 2]]);
    expect(summary(await facet('tags', { user: 'carol' }))).toEqual([['x', 2], ['y', 1], ['z', 1]]);
    expect((await facet('vendor', { user: 'carol' })).values.map((x) => x.value)).toEqual([fx.vendorRows.V1]);
    expect(summary(await facet('stage', { user: 'dave' })).length).toBe(4); // dave keeps the unscoped view
  });

  test('[access] a scope predicate on a hidden column still scopes the counts and the value search', async () => {
    const base = await fake.effectiveAccess(ctx('carol'), fx.itemsId);
    fake.grant('carol', fx.itemsId, {
      columns: { ...base.columns, notes: 'hidden' },
      rowPredicate: { view: { sql: `"r"."${meta.columnsByKey.get('notes')!.physicalName}" = $1`, params: ['red fruit'] } },
    });
    expect(summary(await facet('stage', { user: 'carol' }))).toEqual([['a', 1]]);
    expect((await facet('name', { user: 'carol', search: 'grape' })).values).toEqual([]);
  });

  test('[access] search does not match a hidden column in facets', async () => {
    fake.grant('carol', fx.itemsId, { columns: { ...(await fake.effectiveAccess(ctx('carol'), fx.itemsId)).columns, notes: 'hidden' } });
    expect((await facet('stage', { user: 'carol', search: 'dessert' })).values).toEqual([]); // only in notes
    expect((await facet('stage', { user: 'alice', search: 'dessert' })).values).toEqual([{ value: 'a', label: 'Alpha', count: 1 }]);
  });

  test('[access] link facet: a target title hidden for the reader gives an empty label, the uuid value and count are kept', async () => {
    fake.grant('carol', fx.vendorsId, { columns: { name: 'hidden' } });
    const r = await facet('vendor', { user: 'carol' });
    expect(r.values[0]).toEqual({ value: fx.vendorRows.V1, label: '', count: 2 });
    expect(r.values.filter((x) => x.value !== null).every((x) => x.label === '')).toBe(true);
    expect(JSON.stringify(r)).not.toContain('Acme');
    // the value search cannot probe a title the reader cannot see
    expect((await facet('vendor', { user: 'carol', q: 'acme' })).values).toEqual([]);
    expect((await facet('vendor', { user: 'dave' })).values[0]).toEqual({ value: fx.vendorRows.V1, label: 'V1 Acme', count: 2 });
  });

  test('[access] link facet: a target row outside the reader scope gets an empty label', async () => {
    fake.grant('carol', fx.vendorsId, { rowPredicate: { view: { sql: `"r"."id" = $1`, params: [fx.vendorRows.V1] } } });
    const r = await facet('vendor', { user: 'carol' });
    expect(r.values.find((x) => x.value === fx.vendorRows.V1)!.label).toBe('V1 Acme');
    expect(r.values.find((x) => x.value === fx.vendorRows.V2)).toEqual({ value: fx.vendorRows.V2, label: '', count: 1 });
    expect((await facet('vendor', { user: 'carol', q: 'beta' })).values).toEqual([]); // V2 is out of scope: not searchable
  });

  test('[access] no view action → 404 not_found on facets and on group counts', async () => {
    fake.grant('dave', fx.itemsId, { actions: [] });
    for (const kind of ['facets', 'group-counts'] as const) {
      const r = await call(kind, 'stage', { user: 'dave' });
      expect(r.status).toBe(404);
      expect(r.body).toMatchObject({ code: 'not_found' });
      expect(JSON.stringify(r.body)).not.toContain('t:view');
    }
  });

  test('[access] viewAs needs manage_access; unknown role → 422 unknown_role; the subject access applies', async () => {
    expect((await call('facets', 'stage', { user: 'carol', viewAs: 'role:member' })).status).toBe(403);
    const ghost = await call('facets', 'stage', { viewAs: 'role:ghost' });
    expect([ghost.status, ghost.body.code]).toEqual([422, 'unknown_role']);
    expect((await call('facets', 'stage', { viewAs: 'role:member' })).status).toBe(200);
    expect((await call('facets', 'stage', { viewAs: `user:${SEED.users.zed}` })).status).toBe(404);
    expect((await call('facets', 'stage', { viewAs: 'nonsense' })).status).toBe(422);

    await setColumnLevel(fx.ws, fx.itemsId, 'notes', 'member', 'hidden');
    try {
      const asMember = await call('facets', 'notes', { viewAs: 'role:member' });
      expect([asMember.status, asMember.body.code]).toEqual([422, 'hidden_column']);
      expect((await call('facets', 'notes')).status).toBe(200);
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [fx.ws, fx.itemsId]);
    }
  });

  test('[access] viewAs resolves the link target for the same subject', async () => {
    await setColumnLevel(fx.ws, fx.vendorsId, 'name', 'member', 'hidden');
    try {
      const asMember = await facet('vendor', { viewAs: 'role:member' });
      expect(asMember.values[0]).toEqual({ value: fx.vendorRows.V1, label: '', count: 2 });
      expect((await facet('vendor')).values[0]!.label).toBe('V1 Acme');
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [fx.ws, fx.vendorsId]);
    }
  });

  test('QueryService.facets (direct callers, e.g. L) takes a column key and answers not_found without t:view', async () => {
    const svc = t.app.get(QueryService);
    expect((await svc.facets(ctx('alice'), meta, 'stage', { filters: [], tz: 'UTC' })).values).toHaveLength(4);
    fake.grant('dave', fx.itemsId, { actions: [] });
    await expect(svc.facets(ctx('dave'), meta, 'stage', { filters: [] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.facets(ctx('alice'), meta, 'amount', { filters: [] })).rejects.toMatchObject({ code: 'invalid_filter' });
    await expect(svc.facets(ctx('alice'), meta, 'nope', { filters: [] })).rejects.toMatchObject({ code: 'unknown_column' });
    await expect(svc.facets(ctx('carol'), meta, 'stage', { filters: [] }, { viewAs: { roleKey: 'member' } })).rejects.toMatchObject({ code: 'missing_permission' });
  });

  test('a table of another workspace → 404 (positive control: the owner gets 200 on the same path)', async () => {
    expect((await as('alice').get(urlOf('facets', 'stage'))).status).toBe(200);
    expect((await as('zed').get(urlOf('facets', 'stage'))).status).toBe(404);
  });
});

describe('[query] group counts', () => {
  test("includes the column's own filter and orders by option position", async () =>
    expect(summary(await groups('stage', { filters: [{ column: 'stage', op: 'in', value: ['b', 'a'] }] }))).toEqual([['a', 2], ['b', 1]]));

  test('orders by option position (not alphabetical, not by count); (Empty) last', async () => {
    expect((await groups('stage')).values).toEqual([
      { value: 'a', label: 'Alpha', count: 2 },
      { value: 'b', label: 'Beta', count: 1 },
      { value: 'c', label: 'Gamma', count: 1 },
      { value: null, label: '(Empty)', count: 1 },
    ]);
    expect(summary(await groups('approval'))).toEqual([['draft', 1], ['review', 2], ['done', 1], [null, 1]]); // done < draft alphabetically
  });

  test('other columns order by value ascending, nulls last, whatever the counts', async () => {
    expect(summary(await groups('name')).map((x) => x[0])).toEqual(['apple', 'Apple pie', 'banana', 'grape', null]); // '' folds into (Empty), last; the DB collation orders apple before Apple pie
    expect(summary(await groups('done'))).toEqual([[false, 2], [true, 2], [null, 1]]);
    expect(summary(await groups('tags')).map((x) => x[0])).toEqual(['x', 'y', 'z', null]);
  });

  test('counts sum to the list total for the same filters', async () => {
    const f: FilterClause[] = [{ column: 'amount', op: 'gte', value: 10 }];
    const total = (await as('alice').get(rowsUrl()).query({ filters: encodeFilters(f) })).body.total;
    expect(total).toBe(4);
    for (const key of ['owner', 'stage', 'vendor', 'approval']) {
      expect((await groups(key, { filters: f })).values.reduce((s, x) => s + x.count, 0)).toBe(total);
    }
  });

  test('every filter applies (facets ignore the own filter, groups do not) and search/q still narrow', async () => {
    const f: FilterClause[] = [{ column: 'stage', op: 'in', value: ['b'] }];
    expect(summary(await facet('stage', { filters: f })).length).toBe(4);
    expect(summary(await groups('stage', { filters: f }))).toEqual([['b', 1]]);
    expect(summary(await groups('owner', { search: 'apple' }))).toEqual([[SEED.users.carol, 2]]);
    expect((await groups('vendor', { q: 'bet' })).values.map((x) => x.label)).toEqual(['V2 Beta']);
    expect((await groups('name', { limit: 2 })).values).toHaveLength(2);
  });

  test('[access] row predicate, hidden column, viewAs and link labels apply as in facets', async () => {
    fake.grant('carol', fx.itemsId, { rowPredicate: { view: ownerIs(SEED.users.carol) } });
    expect(summary(await groups('owner', { user: 'carol' }))).toEqual([[SEED.users.carol, 2]]);
    fake.reset();
    fake.grant('carol', fx.vendorsId, { columns: { name: 'hidden' } });
    expect((await groups('vendor', { user: 'carol' })).values[0]).toEqual({ value: fx.vendorRows.V1, label: '', count: 2 });
    fake.reset();
    fake.grant('carol', fx.itemsId, { columns: { ...(await fake.effectiveAccess(ctx('carol'), fx.itemsId)).columns, notes: 'hidden' } });
    const hidden = await call('group-counts', 'notes', { user: 'carol' });
    expect([hidden.status, hidden.body.code]).toEqual([422, 'hidden_column']);
    const num = await call('group-counts', 'amount');
    expect([num.status, num.body.code]).toEqual([422, 'invalid_filter']);
    expect((await call('group-counts', 'stage', { user: 'carol', viewAs: 'role:member' })).status).toBe(403);
    const ghost = await call('group-counts', 'stage', { viewAs: 'role:ghost' });
    expect([ghost.status, ghost.body.code]).toEqual([422, 'unknown_role']);
    expect((await call('group-counts', 'stage', { viewAs: 'role:member' })).status).toBe(200);
  });

  test('timeout returns partial; QueryService.groupCounts takes a column key', async () => {
    t.app.get(QueryService).withTuning({ statementTimeoutMs: 1, forceSlowList: true });
    try {
      expect(await groups('name')).toEqual({ values: [], partial: true });
    } finally {
      resetTuning();
    }
    const r = await t.app.get(QueryService).groupCounts(ctx('alice'), meta, 'stage', { filters: [{ column: 'stage', op: 'in', value: ['c'] }], tz: 'UTC' });
    expect(summary(r)).toEqual([['c', 1]]);
  });

  test('a table of another workspace → 404 (positive control: the owner gets 200 on the same path)', async () => {
    expect((await as('alice').get(urlOf('group-counts', 'stage'))).status).toBe(200);
    expect((await as('zed').get(urlOf('group-counts', 'stage'))).status).toBe(404);
  });
});
