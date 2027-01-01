import { encodeFilters, LIMITS, type AccessLevel, type ListRowsQuery, type RowDTO, type TableMeta, type ViewDTO } from '@wb/types';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { relOf } from '../support/physical';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { searchWhere } from '../../src/modules/rows/query/search';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { FakeRowAccess } from '../support/fake-access';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';
import { SEED, type SeedUser } from '../support/tokens';

// track-b-query.md Task 7 (search respects column permissions) and, appended by Task 8, the access predicates and
// column permissions of the rows endpoint. ROW_ACCESS is the FakeRowAccess delegating to K's real AccessService, so
// carol/dave get real K access and "hidden for carol" is a column override layered on top (as in views_state).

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
  requestId: 'req-query-access',
});

/** `user` sees the given items columns as hidden (every other column keeps the delegate's level). */
async function hide(user: SeedUser, ...keys: string[]): Promise<void> {
  const base = await fake.effectiveAccess(ctx(user), fx.itemsId);
  fake.grant(user, fx.itemsId, { columns: { ...base.columns, ...Object.fromEntries(keys.map((k) => [k, 'hidden' as const])) } });
}

const listAs = (user: SeedUser, q: Partial<ListRowsQuery> = {}) => t.app.get(QueryService).list(ctx(user), meta, { filters: [], tz: 'UTC', ...q });
const names = async (user: SeedUser, search: string, q: Partial<ListRowsQuery> = {}) =>
  (await listAs(user, { search, ...q })).rows.map((r) => String(r.values.name));

const SEARCHABLE = ['name', 'notes', 'email', 'site', 'phone', 'stage', 'tags'];

describe('[access] search respects column permissions', () => {
  test('search does not match text of a hidden column', async () => {
    expect(await names('carol', 'dessert')).toEqual(['Apple pie']); // baseline: notes visible
    await hide('carol', 'notes');
    expect(await names('carol', 'dessert')).toEqual([]); // 'dessert' only in notes
    expect(await names('carol', 'apple')).toEqual(['Apple pie', 'apple']);
  });

  test('a hidden long_text is not searchable, but other visible columns of the same row still are', async () => {
    await hide('carol', 'notes');
    expect(await names('carol', 'red')).toEqual([]); // 'red fruit' is apple's notes
    expect(await names('carol', 'example.com')).toEqual(['grape', 'apple']); // emails stay searchable
    expect(await names('carol', 'x z')).toEqual(['Apple pie']); // multi_select elements stay searchable
  });

  test('a hidden multi_select is not searchable (its joined elements never match)', async () => {
    expect(await names('carol', 'x z')).toEqual(['Apple pie']); // baseline: tags visible
    await hide('carol', 'tags');
    expect(await names('carol', 'x z')).toEqual([]);
    expect(await names('carol', 'dessert')).toEqual(['Apple pie']); // notes still visible
  });

  test('the hidden column stays searchable for a reader who sees it', async () => {
    await hide('carol', 'notes');
    expect(await names('dave', 'dessert')).toEqual(['Apple pie']);
    expect(await names('alice', 'dessert')).toEqual(['Apple pie']);
  });

  test('total and paging honour the hidden column too', async () => {
    await hide('carol', 'notes');
    expect(await listAs('carol', { search: 'dessert' })).toMatchObject({ rows: [], total: 0 });
    const r = await listAs('carol', { search: 'apple', limit: 1 });
    expect(r.total).toBe(2);
    expect(r.nextCursor).not.toBeNull();
    const second = await listAs('carol', { search: 'apple', limit: 1, after: r.nextCursor! });
    expect([...r.rows, ...second.rows].map((x) => x.values.name)).toEqual(['Apple pie', 'apple']);
  });

  test('search combined with filters still respects the hidden column', async () => {
    await hide('carol', 'notes');
    expect(await names('carol', 'dessert', { filters: [{ column: 'amount', op: 'eq', value: 30 }] })).toEqual([]);
    expect(await names('carol', 'apple', { filters: [{ column: 'amount', op: 'eq', value: 30 }] })).toEqual(['Apple pie']);
  });

  test('every searchable column hidden → the search matches nothing', async () => {
    await hide('carol', ...SEARCHABLE);
    expect(await names('carol', 'apple')).toEqual([]);
    expect(await listAs('carol', { search: 'apple' })).toMatchObject({ rows: [], total: 0 });
  });

  test('a hidden column that is not searchable (owner) does not change how search runs', async () => {
    await hide('carol', 'owner', 'price');
    expect(await names('carol', 'dessert')).toEqual(['Apple pie']);
  });

  describe('compiled SQL', () => {
    const db = new Kysely<unknown>({
      dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
    });
    const allVisible = (): Record<string, AccessLevel> => Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, 'edit' as AccessLevel]));
    const phys = (key: string) => meta.columnsByKey.get(key)!.physicalName;
    const compile = (columns: Record<string, AccessLevel>, term = '50%_off') => sql`select 1 from t r where ${searchWhere(meta, term, columns)}`.compile(db);

    test('no searchable column hidden → search_text, one parameter, escaped', () => {
      const c = compile(allVisible());
      expect(c.sql).toContain('r.search_text ilike');
      expect(c.sql).not.toContain(phys('name'));
      expect(c.parameters).toEqual(['%50\\%\\_off%']);
      expect(c.sql).toContain("escape '\\'");
    });

    test('a hidden non-searchable column (owner, amount) still uses search_text', () => {
      expect(compile({ ...allVisible(), owner: 'hidden', amount: 'hidden' }).sql).toContain('search_text');
    });

    test('a hidden searchable column → OR of ilike over the visible searchable columns, never search_text', () => {
      const c = compile({ ...allVisible(), notes: 'hidden' });
      expect(c.sql).not.toContain('search_text');
      expect(c.sql).not.toContain(phys('notes'));
      for (const k of SEARCHABLE.filter((k) => k !== 'notes' && k !== 'tags')) expect(c.sql).toContain(`"r"."${phys(k)}" ilike`);
      expect(c.sql).toContain(`array_to_string("r"."${phys('tags')}", ' ') ilike`);
      expect(c.sql.match(/ ilike /g)).toHaveLength(SEARCHABLE.length - 1);
      expect(c.sql).toContain(' or ');
      expect(c.parameters).toHaveLength(SEARCHABLE.length - 1);
    });

    test('a hidden single_select or multi_select is left out of the OR', () => {
      const c = compile({ ...allVisible(), stage: 'hidden', tags: 'hidden' });
      expect(c.sql).not.toContain('search_text');
      expect(c.sql).not.toContain(phys('stage'));
      expect(c.sql).not.toContain(phys('tags'));
      expect(c.parameters).toHaveLength(SEARCHABLE.length - 2);
    });

    test('a key missing from the access map counts as hidden (fail closed)', () => {
      const { notes: _omit, ...rest } = allVisible();
      const c = compile(rest);
      expect(c.sql).not.toContain('search_text');
      expect(c.sql).not.toContain(phys('notes'));
      expect(compile({}).sql).toBe('select 1 from t r where false'); // an empty map sees nothing
    });

    test('all searchable columns hidden → false', () => {
      const cols = { ...allVisible(), ...Object.fromEntries(SEARCHABLE.map((k) => [k, 'hidden' as AccessLevel])) };
      const c = compile(cols);
      expect(c.sql).toBe('select 1 from t r where false');
      expect(c.parameters).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Task 8: GET /v1/tables/:id/rows with the effective access applied. The plan's `access.setPredicate/setColumns/
// setActions` are FakeRowAccess overrides (`fake.grant`) layered over K's real AccessService.

const physOf = (key: string): string => meta.columnsByKey.get(key)!.physicalName;
const rowsUrl = () => `/v1/tables/${fx.itemsId}/rows`;
const v = (x: RowDTO): string => String(x.values.name);
/** A row-scope predicate over the items table (generated table aliased "r"). */
const ownerIs = (userId: string) => ({ sql: `"r"."${physOf('owner')}" = $1`, params: [userId] });

describe('[access] list applies effective access', () => {
  test('row predicate for view is ANDed into the list and the total', async () => {
    fake.grant('carol', fx.itemsId, { ...(await fake.effectiveAccess(ctx('carol'), fx.itemsId)), rowPredicate: { view: ownerIs(SEED.users.carol) } });
    const r = await as('carol').get(rowsUrl());
    expect(r.status).toBe(200);
    expect(r.body.rows.map(v).sort()).toEqual(['Apple pie', 'apple']);
    expect(r.body.total).toBe(2);
  });

  test('hidden columns are absent from values', async () => {
    await hide('carol', 'notes');
    const r = await as('carol').get(rowsUrl());
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBeGreaterThan(0);
    expect(r.body.rows.every((x: RowDTO) => !('notes' in x.values) && 'name' in x.values)).toBe(true);
  });

  test('filtering or sorting on a hidden column → 422 hidden_column', async () => {
    await hide('carol', 'notes');
    const f = await as('carol').get(rowsUrl()).query({ filters: encodeFilters([{ column: 'notes', op: 'is_empty' }]) });
    expect([f.status, f.body.code]).toEqual([422, 'hidden_column']);
    const s = await as('carol').get(rowsUrl()).query({ sort: 'notes:asc' });
    expect([s.status, s.body.code]).toEqual([422, 'hidden_column']);
  });

  test('no view action → 404 not_found (an unviewable table in the caller\'s own workspace does not exist for them)', async () => {
    fake.grant('dave', fx.itemsId, { actions: [] });
    const r = await as('dave').get(rowsUrl());
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ code: 'not_found' });
    expect(JSON.stringify(r.body)).not.toContain('t:view');
  });

  test('archived rows are excluded from the list and the total', async () => {
    await adminSql(`update ${await relOf(adminSql, fx.itemsId)} set archived_at = now() where id = $1`, [fx.rowIds['apple']]);
    try {
      const r = await as('alice').get(rowsUrl());
      expect(r.body.rows.map(v)).not.toContain('apple');
      expect(r.body.total).toBe(4);
    } finally {
      await adminSql(`update ${await relOf(adminSql, fx.itemsId)} set archived_at = null where id = $1`, [fx.rowIds['apple']]);
    }
  });

  test('viewAs=role:<key> needs manage_access and lists rows as that role; unknown role → 422 unknown_role', async () => {
    expect((await as('carol').get(rowsUrl()).query({ viewAs: 'role:member' })).status).toBe(403);
    const ghost = await as('alice').get(rowsUrl()).query({ viewAs: 'role:ghost' });
    expect([ghost.status, ghost.body.code]).toEqual([422, 'unknown_role']);
    expect((await as('alice').get(rowsUrl()).query({ viewAs: 'role:member' })).status).toBe(200);

    await setColumnLevel(fx.ws, fx.itemsId, 'notes', 'member', 'hidden');
    try {
      const asMember = await as('alice').get(rowsUrl()).query({ viewAs: 'role:member' });
      expect(asMember.body.rows.every((x: RowDTO) => !('notes' in x.values))).toBe(true);
      const plain = await as('alice').get(rowsUrl());
      expect(plain.body.rows.some((x: RowDTO) => 'notes' in x.values)).toBe(true);
      // a hidden column is a hidden column for the subject: filtering on it is refused
      const f = await as('alice').get(rowsUrl()).query({ viewAs: 'role:member', filters: encodeFilters([{ column: 'notes', op: 'is_empty' }]) });
      expect(f.body.code).toBe('hidden_column');
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [fx.ws, fx.itemsId]);
    }
  });

  test('viewAs=user:<uuid> works for a member; a non-member is 404; a malformed value is 422', async () => {
    const ok = await as('alice').get(rowsUrl()).query({ viewAs: `user:${SEED.users.dave}` });
    expect(ok.status).toBe(200);
    expect(ok.body.rows.length).toBe(5);
    expect((await as('alice').get(rowsUrl()).query({ viewAs: `user:${SEED.users.zed}` })).status).toBe(404);
    expect((await as('carol').get(rowsUrl()).query({ viewAs: `user:${SEED.users.dave}` })).status).toBe(403);
    expect((await as('alice').get(rowsUrl()).query({ viewAs: 'nonsense' })).status).toBe(422);
  });

  test('viewAs is read-only: nothing is written to the audit log', async () => {
    const count = async () => Number((await adminSql<{ n: string }>(`select count(*)::text n from public.audit_log where workspace_id = $1`, [fx.ws]))[0]!.n);
    const before = await count();
    await as('alice').get(rowsUrl()).query({ viewAs: 'role:member' });
    expect(await count()).toBe(before);
  });

  test('row scope + hidden column + search + keyset paging together', async () => {
    const base = await fake.effectiveAccess(ctx('carol'), fx.itemsId);
    fake.grant('carol', fx.itemsId, { columns: { ...base.columns, notes: 'hidden' }, rowPredicate: { view: ownerIs(SEED.users.carol) } });
    const p1 = await as('carol').get(rowsUrl()).query({ search: 'apple', limit: 1 });
    expect(p1.body.rows.map(v)).toEqual(['Apple pie']);
    expect(p1.body.total).toBe(2);
    expect(p1.body.nextCursor).not.toBeNull();
    const p2 = await as('carol').get(rowsUrl()).query({ search: 'apple', limit: 1, after: p1.body.nextCursor });
    expect(p2.body.rows.map(v)).toEqual(['apple']);
    expect(p2.body.nextCursor).toBeNull();
    // 'dessert' is only in the hidden notes column; 'grape' is outside the scope
    expect((await as('carol').get(rowsUrl()).query({ search: 'dessert' })).body.rows).toEqual([]);
    expect((await as('carol').get(rowsUrl()).query({ search: 'grape' })).body.rows).toEqual([]);
  });

  test('the estimated total is computed from the scoped query (never the table size)', async () => {
    await adminSql(`analyze ${await relOf(adminSql, fx.itemsId)}`); // reltuples = 5, so the unscoped estimate would be 5
    fake.grant('carol', fx.itemsId, { rowPredicate: { view: { sql: `"r"."id" = $1`, params: [fx.rowIds['apple']] } } });
    t.app.get(QueryService).withTuning({ exactCountMax: 0 }); // every estimate above 0 is returned as the estimate
    try {
      const r = await as('carol').get(rowsUrl());
      expect(r.body.rows.map(v)).toEqual(['apple']);
      expect(r.body.totalIsEstimate).toBe(true);
      expect(r.body.total).toBe(1);
    } finally {
      t.app.get(QueryService).withTuning({ exactCountMax: LIMITS.exactCountMax });
    }
  });

  test('QueryService.list (direct callers, e.g. L) answers not_found without t:view and takes a limit above 500', async () => {
    fake.grant('dave', fx.itemsId, { actions: [] });
    await expect(listAs('dave')).rejects.toMatchObject({ code: 'not_found' });
    expect((await listAs('alice', { limit: 1000 })).rows).toHaveLength(5);
    await expect(t.app.get(QueryService).list(ctx('carol'), meta, { filters: [], tz: 'UTC' }, { viewAs: { roleKey: 'member' } })).rejects.toMatchObject({ code: 'missing_permission' });
  });

  test('viewAs resolves link targets for the same subject: a title hidden for the role is null', async () => {
    await setColumnLevel(fx.ws, fx.vendorsId, 'name', 'member', 'hidden');
    try {
      const asMember = await as('alice').get(rowsUrl()).query({ viewAs: 'role:member' });
      expect(asMember.body.rows.find((x: RowDTO) => x.values.name === 'apple').values.vendor).toEqual({ id: fx.vendorRows.V1, title: null });
      const plain = await as('alice').get(rowsUrl());
      expect(plain.body.rows.find((x: RowDTO) => x.values.name === 'apple').values.vendor).toEqual({ id: fx.vendorRows.V1, title: 'V1 Acme' });
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [fx.ws, fx.vendorsId]);
    }
  });

  test('a scope predicate on a column the reader cannot see still filters and leaks nothing', async () => {
    const base = await fake.effectiveAccess(ctx('carol'), fx.itemsId);
    fake.grant('carol', fx.itemsId, {
      columns: { ...base.columns, notes: 'hidden' },
      rowPredicate: { view: { sql: `"r"."${physOf('notes')}" = $1`, params: ['red fruit'] } },
    });
    const r = await as('carol').get(rowsUrl());
    expect(r.body.rows.map(v)).toEqual(['apple']);
    expect(r.body.total).toBe(1);
    expect(JSON.stringify(r.body)).not.toContain('red fruit');
    expect('notes' in r.body.rows[0].values).toBe(false);
  });

  test('?view=<id> applies the saved view; a clause on a column hidden since is stripped', async () => {
    const saved = await as('carol')
      .post(`/v1/tables/${fx.itemsId}/views`)
      .send({ name: 'Desserts', scope: 'personal', filters: [{ column: 'name', op: 'contains', value: 'app' }, { column: 'notes', op: 'contains', value: 'dessert' }], sort: null, search: null, columns: [] });
    expect(saved.status).toBe(201);
    const id = (saved.body as ViewDTO).id;
    const full = await as('carol').get(rowsUrl()).query({ view: id });
    expect(full.body.rows.map(v)).toEqual(['Apple pie']);
    await hide('carol', 'notes');
    const stripped = await as('carol').get(rowsUrl()).query({ view: id });
    expect(stripped.status).toBe(200);
    expect(stripped.body.rows.map(v)).toEqual(['Apple pie', 'apple']);
    expect((await as('dave').get(rowsUrl()).query({ view: id })).status).toBe(404); // someone else's personal view
  });

  test('?view=<id> whose stored clause no longer fits its column (e.g. after a type change) is 422 invalid_filter, not a 500', async () => {
    // a stored clause the save-time validation would refuse today: `contains` on a number, a text value on a number
    for (const clause of [{ column: 'amount', op: 'contains', value: 'x' }, { column: 'amount', op: 'eq', value: 'abc' }]) {
      const [row] = await adminSql<{ id: string }>(
        `insert into public.table_views (workspace_id, table_id, name, scope, owner_id, filters) values ($1, $2, 'Stale type', 'shared', null, $3::jsonb) returning id`,
        [fx.ws, fx.itemsId, JSON.stringify([clause])],
      );
      try {
        for (const path of [rowsUrl(), `/v1/tables/${fx.itemsId}/export`]) {
          const r = await as('alice').get(path).query({ view: row!.id });
          expect([path, clause.op, r.status, r.body.code]).toEqual([path, clause.op, 422, 'invalid_filter']);
        }
        // explicit filters replace the view's, so the same view still lists
        expect((await as('alice').get(rowsUrl()).query({ view: row!.id, filters: encodeFilters([{ column: 'name', op: 'eq', value: 'apple' }]) })).status).toBe(200);
      } finally {
        await adminSql(`delete from public.table_views where id = $1`, [row!.id]);
      }
    }
  });

  test('a table of another workspace → 404; limit above 500 or 0 → 422 validation_failed', async () => {
    expect((await as('zed').get(rowsUrl())).status).toBe(404);
    for (const limit of ['501', '0']) {
      const r = await as('alice').get(rowsUrl()).query({ limit });
      expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    }
    expect((await as('alice').get(rowsUrl()).query({ limit: '500' })).status).toBe(200);
  });

  test("the workspace's settings.timezone is the default tz; an explicit tz wins", async () => {
    const set = (tz: string) => adminSql(`update public.workspaces set settings = settings || $2::jsonb where id = $1`, [fx.ws, JSON.stringify({ timezone: tz })]);
    // 2026-09-26T19:30Z is the 27th in Kolkata and the 26th in UTC: 'today' is apple and grape in Kolkata, only apple in UTC
    const svc = t.app.get(QueryService);
    svc.withTuning({ clock: () => new Date('2026-09-26T19:30:00Z') });
    const filters = encodeFilters([{ column: 'at', op: 'eq', value: { relative: 'today' } }]);
    const today = async (query: Record<string, string>) => {
      const r = await as('alice').get(rowsUrl()).query({ filters, ...query });
      expect(r.status).toBe(200);
      return (r.body.rows as RowDTO[]).map((x) => x.values.name);
    };
    try {
      await set('Asia/Kolkata');
      expect((await today({})).sort()).toEqual(['apple', 'grape']); // the workspace zone is the default
      expect(await today({ tz: 'UTC' })).toEqual(['apple']); // an explicit tz wins
      await set('Not/AZone');
      expect((await today({ tz: 'Asia/Kolkata' })).sort()).toEqual(['apple', 'grape']); // ... also over an invalid workspace zone
    } finally {
      await adminSql(`update public.workspaces set settings = settings - 'timezone' where id = $1`, [fx.ws]);
      svc.withTuning({ clock: () => new Date() });
    }
  });
});

describe('[query] time zone and limit hardening', () => {
  const setTz = (tz: string) => adminSql(`update public.workspaces set settings = settings || $2::jsonb where id = $1`, [fx.ws, JSON.stringify({ timezone: tz })]);
  const restoreTz = () => adminSql(`update public.workspaces set settings = settings - 'timezone' where id = $1`, [fx.ws]);

  test('an invalid workspace settings.timezone falls back to UTC for list, facets and export (200, UTC semantics); an invalid ?tz= is still 422', async () => {
    // 2026-09-26T19:30Z is 01:00 on the 27th in Kolkata but still the 26th in UTC: 'today' is only apple's `at` in UTC
    const svc = t.app.get(QueryService);
    svc.withTuning({ clock: () => new Date('2026-09-26T19:30:00Z') });
    const filters = encodeFilters([{ column: 'at', op: 'eq', value: { relative: 'today' } }]);
    try {
      await setTz('Not/AZone');
      const list = await as('alice').get(rowsUrl()).query({ filters });
      expect(list.status).toBe(200);
      expect((list.body.rows as RowDTO[]).map((r) => r.values.name)).toEqual(['apple']);
      for (const path of [`/v1/tables/${fx.itemsId}/export`]) {
        const r = await as('alice').get(path).query({ filters });
        expect([path, r.status]).toEqual([path, 200]);
      }
      const facet = await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${fx.columns.name!.id}`).query({ filters });
      expect([facet.status, (facet.body.values as { value: string }[]).map((v) => v.value)]).toEqual([200, ['apple']]);
      // a direct list() with no q.tz takes the same fallback
      expect((await listAs('alice', { filters: [{ column: 'at', op: 'eq', value: { relative: 'today' } }] })).rows.map((r) => r.values.name)).toEqual(['apple']);
      // an explicit bad zone is the caller's error
      const bad = await as('alice').get(rowsUrl()).query({ tz: 'Not/AZone' });
      expect([bad.status, bad.body.code]).toEqual([422, 'validation_failed']);
    } finally {
      await restoreTz();
      svc.withTuning({ clock: () => new Date() });
    }
  });

  test('a direct list() with an invalid q.tz is validation_failed (not an Intl RangeError)', async () => {
    await expect(listAs('alice', { tz: 'Not/AZone' })).rejects.toMatchObject({ code: 'validation_failed', details: { issues: [{ path: ['tz'] }] } });
  });

  test('a direct list() validates limit: non-integer, zero, negative and absurd values are validation_failed; 5000 (L) works', async () => {
    for (const limit of [0, -1, 1.5, Number.NaN, 100_001, 1e12]) {
      await expect(listAs('alice', { limit })).rejects.toMatchObject({ code: 'validation_failed', details: { issues: [{ path: ['limit'] }] } });
    }
    expect((await listAs('alice', { limit: 5000 })).rows.length).toBeGreaterThan(0);
    const svc = t.app.get(QueryService);
    await expect(svc.facets(ctx('alice'), meta, 'name', { filters: [], tz: 'UTC', limit: -3 })).rejects.toMatchObject({ code: 'validation_failed' });
  });
});

describe('[query] row read shape', () => {
  const listBody = async (user: SeedUser = 'alice') => (await as(user).get(rowsUrl())).body as { rows: RowDTO[] };
  const byName = (rows: RowDTO[], name: string) => rows.find((r) => r.values.name === name)!;

  test('link values are LinkRef with the target title; member is a user id; multi_select an array', async () => {
    const { rows } = await listBody();
    const apple = byName(rows, 'apple');
    expect(apple.values.vendor).toEqual({ id: fx.vendorRows.V1, title: 'V1 Acme' });
    expect(apple.values.owner).toBe(SEED.users.carol);
    expect(apple.values.tags).toEqual(['x', 'y']);
    expect(apple.values.amount).toBe(10);
    expect(apple.values.price).toBe(9.99);
    expect(apple.values.done).toBe(true);
    expect(apple.values.due).toBe('2026-09-21');
    expect(apple.values.doc).toEqual([{ path: 'test/apple-invoice.pdf', name: 'invoice.pdf', size: 1234, mime: 'application/pdf' }]);
    expect(apple.displayId).toMatch(/^[A-Z]+-\d{4}$/);
    expect(apple.displayId.endsWith(`-${String(apple.rowNo).padStart(4, '0')}`)).toBe(true);
    expect(apple.archivedAt).toBeNull();
    expect(apple.version).toBeGreaterThanOrEqual(1);
    expect(byName(rows, 'banana').values.vendor).toBeNull();
  });

  test('link title is null when the target title column is hidden for the reader; the id is kept', async () => {
    fake.grant('carol', fx.vendorsId, { columns: { name: 'hidden' } });
    const { rows } = await listBody('carol');
    expect(byName(rows, 'apple').values.vendor).toEqual({ id: fx.vendorRows.V1, title: null });
    expect((await listBody('dave')).rows.length).toBe(5);
    expect(byName((await listBody('dave')).rows, 'apple').values.vendor).toEqual({ id: fx.vendorRows.V1, title: 'V1 Acme' });
  });

  test('link title is null when the target row is outside the reader view scope', async () => {
    fake.grant('carol', fx.vendorsId, { rowPredicate: { view: { sql: `"r"."id" = $1`, params: [fx.vendorRows.V1] } } });
    const { rows } = await listBody('carol');
    expect(byName(rows, 'apple').values.vendor).toEqual({ id: fx.vendorRows.V1, title: 'V1 Acme' });
    expect(byName(rows, 'grape').values.vendor).toEqual({ id: fx.vendorRows.V2, title: null });
  });
});

describe('[access] fail closed through the list endpoint (A\'s real toRowDTO)', () => {
  test('a column missing from the access map is hidden: its value never reaches the response', async () => {
    // K lists every column; a stale or partial map lists fewer. Only `name` (and `row_no`, the default sort) is listed.
    fake.grant('carol', fx.itemsId, { columns: { name: 'read', row_no: 'read' } });
    const r = await as('carol').get(`/v1/tables/${fx.itemsId}/rows`);
    expect(r.status).toBe(200);
    const rows = r.body.rows as RowDTO[];
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(Object.keys(row.values)).toEqual(['name']);
    expect(JSON.stringify(r.body)).not.toContain('example.com'); // an unlisted email column's cells
    // and it cannot be used to filter, sort or facet either
    const filtered = await as('carol').get(`/v1/tables/${fx.itemsId}/rows`).query({ sort: 'amount:asc' });
    expect([filtered.status, filtered.body.code]).toEqual([422, 'hidden_column']);
    // the default sort column row_no is missing too: refused, not silently allowed
    fake.grant('carol', fx.itemsId, { columns: { name: 'read' } });
    const noRowNo = await as('carol').get(`/v1/tables/${fx.itemsId}/rows`);
    expect([noRowNo.status, noRowNo.body.code]).toEqual([422, 'hidden_column']);
  });
});
