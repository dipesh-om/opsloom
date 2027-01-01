import type { ColumnLayout, FilterClause, FilterItem, PutUserTableStateRequest, SaveViewRequest, SortSpec, TableMeta, UserTableState, ViewDTO } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { AccessService } from '../../src/modules/access/access.service';
import { adminSql } from '../support/db';
import { relOf } from '../support/physical';
import { FakeRowAccess } from '../support/fake-access';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';
import { SEED, type SeedUser } from '../support/tokens';

// track-b-query.md Task 13 (saved views and ListRowsQuery.viewId) and, appended by Task 14, per-user table state.
// alice owns the workspace; bob holds a custom role with manage_modules (the permission shared views need); carol and
// dave are plain members. `viewId` is tested on QueryService here; `GET rows?view=` over HTTP is in query_access.

// ROW_ACCESS is the FakeRowAccess delegating to K's real AccessService, so unmodified users get real K access and
// "hidden for carol" is a FakeRowAccess column override layered on top (views_access_wiring pins the real binding).
const fake = new FakeRowAccess();
let t: TestApp;
let fx: QueryFixture;

const f1: FilterClause = { column: 'name', op: 'contains', value: 'app' };

beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  fx = await makeQueryFixture();
  await seedQueryRows(fx);
  await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')`, [fx.ws, SEED.users.bob]);
  await grantPermissionRole(fx.ws, 'bob', 'view_admin', ['manage_modules']);
}, 60_000);

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const body = (over: Partial<SaveViewRequest> = {}): SaveViewRequest => ({
  name: 'V',
  scope: 'personal',
  filters: [],
  sort: null,
  search: null,
  columns: [],
  ...over,
});

/** `user` sees the given columns as hidden on items (every other column keeps the delegate's level). */
async function hide(user: SeedUser, ...keys: string[]): Promise<void> {
  const ctx = { workspaceId: fx.ws, actor: { kind: 'user' as const, userId: SEED.users[user], roles: user === 'alice' ? ['owner'] : user === 'bob' ? ['member', 'view_admin'] : ['member'], attributes: {} }, requestId: 'req-hide' };
  const base = await fake.effectiveAccess(ctx, fx.itemsId);
  fake.grant(user, fx.itemsId, { columns: { ...base.columns, ...Object.fromEntries(keys.map((k) => [k, 'hidden' as const])) } });
}

const saveRaw = (user: SeedUser, req: SaveViewRequest) => as(user).post(`/v1/tables/${fx.itemsId}/views`).send(req);

async function save(user: SeedUser, req: SaveViewRequest): Promise<ViewDTO> {
  const r = await saveRaw(user, req);
  expect(r.status).toBe(201);
  return r.body as ViewDTO;
}

async function views(user: SeedUser): Promise<ViewDTO[]> {
  const r = await as(user).get(`/v1/tables/${fx.itemsId}/views`);
  expect(r.status).toBe(200);
  return r.body as ViewDTO[];
}

/** Clears every saved view of the fixture table between tests (a test's defaults must not leak into the next). */
beforeEach(async () => {
  fake.reset();
  await adminSql(`delete from public.table_views where workspace_id = $1 and table_id = $2`, [fx.ws, fx.itemsId]);
});

describe('[query] saved views', () => {
  test('carol saves a personal view; bob cannot see it; alice (owner) cannot see it either', async () => {
    const v = await save('carol', body({ name: 'Mine', filters: [f1] }));
    expect(v).toMatchObject({ scope: 'personal', ownerId: SEED.users.carol, isDefault: false, filters: [f1], tableId: fx.itemsId });
    expect((await views('carol')).map((x) => x.id)).toContain(v.id);
    expect((await views('bob')).map((x) => x.id)).not.toContain(v.id);
    expect((await views('alice')).map((x) => x.id)).not.toContain(v.id);
  });

  test('shared views need manage_modules', async () => {
    const denied = await saveRaw('carol', body({ name: 'S', scope: 'shared' }));
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('missing_permission');
    const v = await save('bob', body({ name: 'S', scope: 'shared' }));
    expect(v.ownerId).toBeNull();
    expect((await views('carol')).map((x) => x.id)).toContain(v.id);
  });

  test('one default per scope: a new default clears the old', async () => {
    const a = await save('carol', body({ name: 'A', isDefault: true }));
    const b = await save('carol', body({ name: 'B', isDefault: true }));
    const s = await save('bob', body({ name: 'S', scope: 'shared', isDefault: true }));
    const byId = new Map((await views('carol')).map((x) => [x.id, x]));
    expect(byId.get(a.id)!.isDefault).toBe(false);
    expect(byId.get(b.id)!.isDefault).toBe(true);
    expect(byId.get(s.id)!.isDefault).toBe(true); // the shared default is independent of the personal one
    const s2 = await save('bob', body({ name: 'S2', scope: 'shared', isDefault: true }));
    const after = new Map((await views('carol')).map((x) => [x.id, x]));
    expect(after.get(s.id)!.isDefault).toBe(false);
    expect(after.get(s2.id)!.isDefault).toBe(true);
    expect(after.get(b.id)!.isDefault).toBe(true);
    // PATCH to isDefault clears the sibling too
    const p = await as('carol').patch(`/v1/views/${a.id}`).send(body({ name: 'A', isDefault: true }));
    expect(p.status).toBe(200);
    const last = new Map((await views('carol')).map((x) => [x.id, x]));
    expect([last.get(a.id)!.isDefault, last.get(b.id)!.isDefault]).toEqual([true, false]);
  });

  test('concurrent default saves: each is 201 or 409 duplicate_key (never 500), and one default remains', async () => {
    const rs = await Promise.all([1, 2, 3, 4].map((i) => saveRaw('carol', body({ name: `D${i}`, isDefault: true }))));
    for (const r of rs) expect(r.status === 201 || (r.status === 409 && r.body.code === 'duplicate_key')).toBe(true);
    expect((await views('carol')).filter((x) => x.isDefault)).toHaveLength(1);
  });

  test('saving a clause on a hidden column → hidden_column; unknown column → unknown_column; bad op → invalid_filter', async () => {
    await hide('carol', 'price');
    {
      const hidden = await saveRaw('carol', body({ filters: [{ column: 'price', op: 'is_empty' }] }));
      expect([hidden.status, hidden.body.code]).toEqual([422, 'hidden_column']);
      const hiddenSort = await saveRaw('carol', body({ sort: { column: 'price', dir: 'asc' } }));
      expect([hiddenSort.status, hiddenSort.body.code]).toEqual([422, 'hidden_column']);
      // the same clause is fine for a saver who can see the column
      expect((await saveRaw('alice', body({ filters: [{ column: 'price', op: 'is_empty' }] }))).status).toBe(201);
    }
    const unknown = await saveRaw('carol', body({ filters: [{ column: 'nope', op: 'is_empty' }] }));
    expect([unknown.status, unknown.body.code]).toEqual([422, 'unknown_column']);
    const badOp = await saveRaw('carol', body({ filters: [{ column: 'amount', op: 'contains', value: 'x' }] }));
    expect([badOp.status, badOp.body.code]).toEqual([422, 'invalid_filter']);
  });

  test('groupBy takes any visible column (checkbox too); the saved search follows the search parameter rule', async () => {
    expect((await save('carol', body({ groupBy: 'done' }))).groupBy).toBe('done');
    expect((await saveRaw('carol', body({ groupBy: 'nope' }))).body.code).toBe('unknown_column');
    expect((await save('carol', body({ search: '  apple  ' }))).search).toBe('apple');
    expect((await save('carol', body({ search: '   ' }))).search).toBeNull();
    for (const search of ['ab', 'x'.repeat(201)]) {
      const r = await saveRaw('carol', body({ search }));
      expect([r.status, r.body.code]).toEqual([422, 'invalid_filter']);
    }
  });

  test('one sort key is stored in the legacy object form, none as null; a legacy-object row reads back', async () => {
    const sort: SortSpec = { column: 'amount', dir: 'asc' };
    const stored = async (id: string) => (await adminSql<{ sort: unknown }>(`select sort from public.table_views where id = $1`, [id]))[0]!.sort;
    const one = await save('carol', body({ name: 'One', sort }));
    expect(await stored(one.id)).toEqual(sort);
    const none = await save('carol', body({ name: 'None' }));
    expect(await stored(none.id)).toBeNull();
    await adminSql(`update public.table_views set sort = $2::jsonb where id = $1`, [none.id, JSON.stringify(sort)]);
    expect((await views('carol')).find((x) => x.id === none.id)).toMatchObject({ sort, sorts: [sort] });
  });

  test('[query] a view stores a sort list of two keys as an array and reads it back', async () => {
    const sorts: SortSpec[] = [{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'desc' }];
    const v = await save('carol', body({ name: 'Two', sorts , sort: undefined }));
    expect((await adminSql<{ sort: unknown }>(`select sort from public.table_views where id = $1`, [v.id]))[0]!.sort).toEqual(sorts);
    expect((await views('carol')).find((x) => x.id === v.id)).toMatchObject({ sort: sorts[0], sorts });
  });

  test('[query] sort and sorts together are refused with 422 validation_failed', async () => {
    const r = await saveRaw('carol', body({ sort: { column: 'amount', dir: 'asc' }, sorts: [{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'asc' }] }));
    expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
  });

  test('[query] prune drops one hidden sort key and keeps the other; none left reads as an empty list', async () => {
    const sorts: SortSpec[] = [{ column: 'amount', dir: 'asc' }, { column: 'price', dir: 'desc' }];
    const v = await save('alice', body({ name: 'Two hidden', scope: 'shared', sorts , sort: undefined }));
    await hide('carol', 'price');
    expect((await views('carol')).find((x) => x.id === v.id)).toMatchObject({ sorts: [sorts[0]], sort: sorts[0] });
    await hide('carol', 'price', 'amount');
    expect((await views('carol')).find((x) => x.id === v.id)).toMatchObject({ sorts: [], sort: null });
    expect((await saveRaw('carol', body({ sorts , sort: undefined }))).body.code).toBe('hidden_column');
  });

  test('a view clause on a column deleted later is stripped on read', async () => {
    const layout: ColumnLayout[] = [{ key: 'due', position: 0 }, { key: 'name', position: 1 }];
    const sort: SortSpec = { column: 'due', dir: 'asc' };
    const v = await save('bob', body({ name: 'Due', scope: 'shared', filters: [{ column: 'due', op: 'is_empty' }, f1], sort, columns: layout }));
    expect((await views('carol')).find((x) => x.id === v.id)).toMatchObject({ filters: [{ column: 'due', op: 'is_empty' }, f1], sort });
    // soft-delete by direct SQL (the tombstone name the check requires), restored below
    await adminSql(`update public.data_columns set physical_name = 'd_' || replace(id::text, '-', ''), deleted_at = now() where id = $1`, [fx.columns.due!.id]);
    try {
      expect((await views('carol')).find((x) => x.id === v.id)).toMatchObject({ filters: [f1], sort: null, columns: [{ key: 'name', position: 1 }] });
    } finally {
      await adminSql(`update public.data_columns set deleted_at = null, physical_name = key where id = $1`, [fx.columns.due!.id]);
    }
  });

  test('a clause on a column that becomes hidden for the reader is stripped for that reader only', async () => {
    const v = await save('bob', body({ name: 'Amt', scope: 'shared', filters: [{ column: 'amount', op: 'is_empty' }, f1], groupBy: 'amount' }));
    await hide('carol', 'amount');
    {
      expect((await views('carol')).find((x) => x.id === v.id)).toMatchObject({ filters: [f1], groupBy: null });
      expect((await views('alice')).find((x) => x.id === v.id)).toMatchObject({ filters: [{ column: 'amount', op: 'is_empty' }, f1], groupBy: 'amount' });
    }
  });

  test('[query] an OR group with an invalid-op member then a hidden member never leaks the hidden column to the reader', async () => {
    const g = { any: [{ column: 'name', op: 'gt', value: 1 }, { column: 'amount', op: 'is_empty' }] };
    const [{ id }] = await adminSql<{ id: string }>(
      `insert into public.table_views (workspace_id, table_id, name, scope, owner_id, filters) values ($1, $2, 'Leak', 'shared', null, $3::jsonb) returning id`,
      [fx.ws, fx.itemsId, JSON.stringify([g, f1])],
    );
    await hide('carol', 'amount');
    const seen = (await views('carol')).find((x) => x.id === id);
    expect(seen?.filters).toEqual([f1]);
    expect(JSON.stringify(seen)).not.toContain('amount');
  });

  test('only the owner edits a personal view; shared edit needs manage_modules', async () => {
    const mine = await save('carol', body({ name: 'Mine' }));
    const shared = await save('bob', body({ name: 'Shared', scope: 'shared' }));
    const other = await as('dave').patch(`/v1/views/${mine.id}`).send(body({ name: 'Hijack' }));
    expect([other.status, other.body.code]).toEqual([404, 'not_found']);
    const otherDel = await as('dave').delete(`/v1/views/${mine.id}`);
    expect(otherDel.status).toBe(404);
    const denied = await as('carol').patch(`/v1/views/${shared.id}`).send(body({ name: 'X', scope: 'shared' }));
    expect([denied.status, denied.body.code]).toEqual([403, 'missing_permission']);
    expect((await as('carol').delete(`/v1/views/${shared.id}`)).status).toBe(403);
    const ok = await as('carol').patch(`/v1/views/${mine.id}`).send(body({ name: 'Renamed', filters: [f1] }));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ id: mine.id, name: 'Renamed', filters: [f1], scope: 'personal' });
    const renamed = await as('bob').patch(`/v1/views/${shared.id}`).send(body({ name: 'Shared 2', scope: 'shared' }));
    expect(renamed.body).toMatchObject({ name: 'Shared 2' });
  });

  describe('ListRowsQuery.viewId (service level; GET rows?view= is in query_access)', () => {
    const ctx = (user: SeedUser): TenantContext => ({ workspaceId: fx.ws, actor: { kind: 'user', userId: SEED.users[user], roles: user === 'alice' ? ['owner'] : user === 'bob' ? ['member', 'view_admin'] : ['member'], attributes: {} }, requestId: 'req-views' });
    const meta = (): Promise<TableMeta> => t.app.get(DbService).withTenant(ctx('alice'), (tx) => t.app.get(TableCatalog).load(tx, fx.itemsId));
    const names = async (user: SeedUser, q: { filters: FilterClause[]; viewId?: string; search?: string }): Promise<string[]> =>
      (await t.app.get(QueryService).list(ctx(user), await meta(), { tz: 'UTC', ...q })).rows.map((r) => String(r.values.name)).sort();

    test('applies the view; explicit filters override its filters', async () => {
      const v = await save('carol', body({ name: 'Apples', filters: [f1], sort: { column: 'amount', dir: 'asc' }, search: 'apple' }));
      expect(await names('carol', { filters: [], viewId: v.id })).toEqual(['Apple pie', 'apple']);
      // the view's search still applies (Task 7) unless the request gives its own
      expect(await names('carol', { filters: [{ column: 'name', op: 'eq', value: 'banana' }], viewId: v.id })).toEqual([]);
      expect(await names('carol', { filters: [{ column: 'name', op: 'eq', value: 'banana' }], search: 'yellow', viewId: v.id })).toEqual(['banana']);
    });

    test('a group in a stored view goes through resolveView validation (a stale op is invalid_filter, not a 500)', async () => {
      const g = { any: [{ column: 'name', op: 'eq', value: 'apple' }, { column: 'amount', op: 'contains', value: 'x' }] };
      const [{ id }] = await adminSql<{ id: string }>(
        `insert into public.table_views (workspace_id, table_id, name, scope, owner_id, filters) values ($1, $2, 'StaleGrp', 'shared', null, $3::jsonb) returning id`,
        [fx.ws, fx.itemsId, JSON.stringify([g])],
      );
      await expect(t.app.get(QueryService).resolveView(ctx('carol'), await meta(), { filters: [], tz: 'UTC', viewId: id })).rejects.toMatchObject({ code: 'invalid_filter' });
      // explicit filters replace the view's, so they are not checked
      expect((await t.app.get(QueryService).resolveView(ctx('carol'), await meta(), { filters: [f1], tz: 'UTC', viewId: id })).filters).toEqual([f1]);
    });

    test('a stored view sort list that is invalid (duplicates, over three keys, row_no not last) is invalid_filter, not a 500', async () => {
      const k = (column: string) => ({ column, dir: 'asc' });
      for (const sort of [[k('amount'), k('amount')], [k('amount'), k('name'), k('due'), k('at')], [k('row_no'), k('name')]]) {
        const [{ id }] = await adminSql<{ id: string }>(
          `insert into public.table_views (workspace_id, table_id, name, scope, owner_id, sort) values ($1, $2, 'BadSort', 'shared', null, $3::jsonb) returning id`,
          [fx.ws, fx.itemsId, JSON.stringify(sort)],
        );
        await expect(t.app.get(QueryService).resolveView(ctx('carol'), await meta(), { filters: [], tz: 'UTC', viewId: id })).rejects.toMatchObject({ code: 'invalid_filter' });
      }
    });

    test('fills sort and search the request omits, and keeps the ones it gives', async () => {
      const v = await save('carol', body({ name: 'S', filters: [f1], sort: { column: 'amount', dir: 'asc' }, search: 'apple' }));
      const qs = t.app.get(QueryService);
      expect(await qs.resolveView(ctx('carol'), await meta(), { filters: [], tz: 'UTC', viewId: v.id })).toMatchObject({
        filters: [f1], sort: { column: 'amount', dir: 'asc' }, search: 'apple',
      });
      expect(
        await qs.resolveView(ctx('carol'), await meta(), { filters: [], tz: 'UTC', viewId: v.id, sort: { column: 'name', dir: 'desc' }, search: 'pie' }),
      ).toMatchObject({ filters: [f1], sort: { column: 'name', dir: 'desc' }, search: 'pie' });
      const none = await save('carol', body({ name: 'None' }));
      expect(await qs.resolveView(ctx('carol'), await meta(), { filters: [], tz: 'UTC', viewId: none.id })).toMatchObject({ sort: { column: 'row_no', dir: 'desc' } });
    });

    test('[query] a saved view with sorts applies, and the request sorts replace the whole list', async () => {
      const sorts: SortSpec[] = [{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'desc' }];
      const v = await save('carol', body({ name: 'Two sorts', sorts , sort: undefined }));
      const qs = t.app.get(QueryService);
      const base = { filters: [], tz: 'UTC', viewId: v.id };
      expect(await qs.resolveView(ctx('carol'), await meta(), base)).toMatchObject({ sorts });
      const mine: SortSpec[] = [{ column: 'name', dir: 'asc' }, { column: 'due', dir: 'desc' }];
      const r = await qs.resolveView(ctx('carol'), await meta(), { ...base, sorts: mine });
      expect(r.sorts).toEqual(mine);
      expect(r.sort).toBeUndefined();
      // one key from the request replaces both
      const one = await qs.resolveView(ctx('carol'), await meta(), { ...base, sort: { column: 'name', dir: 'asc' } });
      expect(one).toMatchObject({ sort: { column: 'name', dir: 'asc' } });
      expect(one.sorts).toBeUndefined();
      await expect(qs.resolveView(ctx('carol'), await meta(), { ...base, sort: mine[0]!, sorts: mine })).rejects.toMatchObject({ code: 'invalid_filter' });
      // the list pages by the view's two keys: every row once, in the compound order
      const all: string[] = [];
      let after: string | undefined;
      do {
        const page = await qs.list(ctx('carol'), await meta(), { ...base, limit: 2, ...(after ? { after } : {}) });
        all.push(...page.rows.map((x) => x.id));
        after = page.nextCursor ?? undefined;
      } while (after);
      const want = await adminSql<{ id: string }>(`select id from ${await relOf(adminSql, fx.itemsId)} where archived_at is null order by ${quoteIdent(fx.columns.amount!.key)} asc nulls last, ${quoteIdent(fx.columns.name!.key)} desc nulls last, id desc`);
      expect(all).toEqual(want.map((x) => x.id));
    });

    test("another user's personal view, or a view of another table, is not_found", async () => {
      const v = await save('carol', body({ name: 'Mine', filters: [f1] }));
      await expect(names('dave', { filters: [], viewId: v.id })).rejects.toMatchObject({ code: 'not_found' });
      await expect(names('carol', { filters: [], viewId: '00000000-0000-7000-8000-000000000000' })).rejects.toMatchObject({ code: 'not_found' });
    });
  });

  test('deleting a view clears user-state view_id', async () => {
    const v = await save('carol', body({ name: 'Pinned' }));
    await adminSql(
      `insert into public.table_user_state (workspace_id, user_id, table_id, view_id) values ($1, $2, $3, $4)`,
      [fx.ws, SEED.users.carol, fx.itemsId, v.id],
    );
    expect((await as('carol').delete(`/v1/views/${v.id}`)).status).toBe(204);
    const [row] = await adminSql<{ view_id: string | null }>(
      `select view_id from public.table_user_state where workspace_id = $1 and user_id = $2 and table_id = $3`,
      [fx.ws, SEED.users.carol, fx.itemsId],
    );
    expect(row).toEqual({ view_id: null });
    expect((await views('carol')).map((x) => x.id)).not.toContain(v.id);
  });
});

describe('[query] user table state', () => {
  const emptyState = (over: Partial<PutUserTableStateRequest> = {}): PutUserTableStateRequest => ({ filters: [], sort: null, search: null, columns: [], groupBy: null, viewId: null, ...over });
  const getState = (user: SeedUser, table = fx.itemsId) => as(user).get(`/v1/tables/${table}/user-state`);
  const putRaw = (user: SeedUser, req: unknown, table = fx.itemsId) => as(user).put(`/v1/tables/${table}/user-state`).send(req as object);
  async function putState(user: SeedUser, req: PutUserTableStateRequest): Promise<UserTableState> {
    const r = await putRaw(user, req);
    expect(r.status).toBe(200);
    return r.body as UserTableState;
  }
  const stateRows = () =>
    adminSql<{ user_id: string }>(`select user_id from public.table_user_state where workspace_id = $1 and table_id = $2`, [fx.ws, fx.itemsId]);

  beforeEach(async () => {
    await adminSql(`delete from public.table_user_state where workspace_id = $1`, [fx.ws]);
  });

  test('null before first save; round-trips filters, sort, search, columns, viewId', async () => {
    const first = await getState('carol');
    expect([first.status, first.headers['content-type'], first.text]).toEqual([200, 'application/json; charset=utf-8', 'null']);
    expect(first.headers['x-request-id']).toBeTruthy();
    expect(first.body).toBeNull();
    const v = await save('carol', body({ name: 'Mine' }));
    const put = { filters: [f1], sort: { column: 'amount', dir: 'asc' }, search: 'apple', columns: [{ key: 'name', position: 0, width: 240, frozen: true }], groupBy: 'name', viewId: v.id } as const;
    expect(await putState('carol', put as unknown as PutUserTableStateRequest)).toMatchObject({ ...put, tableId: fx.itemsId, userId: SEED.users.carol });
    expect((await getState('carol')).body).toMatchObject(put);
    expect((await putState('carol', emptyState())).viewId).toBeNull();
  });

  test('one sort key is stored in the legacy object form, none as null; a legacy-object row reads back', async () => {
    const sort: SortSpec = { column: 'amount', dir: 'asc' };
    const stored = async () => (await adminSql<{ sort: unknown }>(`select sort from public.table_user_state where workspace_id = $1 and user_id = $2 and table_id = $3`, [fx.ws, SEED.users.carol, fx.itemsId]))[0]!.sort;
    await putState('carol', emptyState({ sort }));
    expect(await stored()).toEqual(sort);
    await putState('carol', emptyState());
    expect(await stored()).toBeNull();
    await adminSql(`update public.table_user_state set sort = $4::jsonb where workspace_id = $1 and user_id = $2 and table_id = $3`, [fx.ws, SEED.users.carol, fx.itemsId, JSON.stringify(sort)]);
    expect((await getState('carol')).body).toMatchObject({ sort, sorts: [sort] });
  });

  test('[query] user state stores two sort keys as an array and reads them back; one stays the legacy object', async () => {
    const sorts: SortSpec[] = [{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'desc' }];
    await putState('carol', emptyState({ sorts , sort: undefined }));
    const stored = (await adminSql<{ sort: unknown }>(`select sort from public.table_user_state where workspace_id = $1 and user_id = $2 and table_id = $3`, [fx.ws, SEED.users.carol, fx.itemsId]))[0]!.sort;
    expect(stored).toEqual(sorts);
    expect((await getState('carol')).body).toMatchObject({ sort: sorts[0], sorts });
  });

  test("per user: dave does not see carol's state", async () => {
    await putState('carol', emptyState({ filters: [f1] }));
    expect((await getState('dave')).body).toBeNull();
  });

  test('state is per table', async () => {
    await putState('carol', emptyState({ filters: [f1] }));
    expect((await getState('carol', fx.vendorsId)).body).toBeNull();
    expect((await stateRows()).length).toBe(1);
  });

  test('a clause on a column that became hidden is pruned on read, rejected on write', async () => {
    await putState('carol', emptyState({ filters: [{ column: 'amount', op: 'is_empty' }, f1], sort: { column: 'amount', dir: 'asc' }, columns: [{ key: 'amount', position: 0 }, { key: 'name', position: 1 }], groupBy: 'amount' }));
    await hide('carol', 'amount');
    expect((await getState('carol')).body).toMatchObject({ filters: [f1], sort: null, columns: [{ key: 'name', position: 1 }], groupBy: null });
    const w = await putRaw('carol', emptyState({ filters: [{ column: 'amount', op: 'is_empty' }] }));
    expect([w.status, w.body.code]).toEqual([422, 'hidden_column']);
    const ws = await putRaw('carol', emptyState({ sort: { column: 'amount', dir: 'asc' } }));
    expect([ws.status, ws.body.code]).toEqual([422, 'hidden_column']);
  });

  test('[query] prune drops a whole OR group when a member is hidden, in a shared view and in user state, for that reader only', async () => {
    const g: FilterItem = { any: [{ column: 'name', op: 'eq', value: 'apple' }, { column: 'amount', op: 'is_empty' }] };
    const v = await save('bob', body({ name: 'Grp', scope: 'shared', filters: [g, f1] }));
    await putState('carol', { filters: [g, f1], sort: null, search: null, columns: [], groupBy: null, viewId: null });
    await hide('carol', 'amount');
    expect((await views('carol')).find((x) => x.id === v.id)?.filters).toEqual([f1]);
    expect((await getState('carol')).body.filters).toEqual([f1]);
    expect((await views('alice')).find((x) => x.id === v.id)?.filters).toEqual([g, f1]);
  });

  test('[query] user state: an OR group with an invalid-op member then a hidden member is dropped on read', async () => {
    const g = { any: [{ column: 'name', op: 'gt', value: 1 }, { column: 'amount', op: 'is_empty' }] };
    await adminSql(
      `insert into public.table_user_state (workspace_id, user_id, table_id, filters) values ($1, $2, $3, $4::jsonb)`,
      [fx.ws, SEED.users.carol, fx.itemsId, JSON.stringify([g, f1])],
    );
    await hide('carol', 'amount');
    const r = await getState('carol');
    expect(r.body.filters).toEqual([f1]);
    expect(r.text).not.toContain('amount');
  });

  test('invalid filters → 422 invalid_filter; unknown layout keys are dropped; search follows the 3-200 rule', async () => {
    const bad = await putRaw('carol', emptyState({ filters: [{ column: 'amount', op: 'contains', value: 'x' }] }));
    expect([bad.status, bad.body.code]).toEqual([422, 'invalid_filter']);
    const unk = await putRaw('carol', emptyState({ filters: [{ column: 'nope', op: 'is_empty' }] }));
    expect([unk.status, unk.body.code]).toEqual([422, 'unknown_column']);
    const s = await putRaw('carol', emptyState({ search: 'ab' }));
    expect([s.status, s.body.code]).toEqual([422, 'invalid_filter']);
    expect((await putState('carol', emptyState({ search: '  apple ' }))).search).toBe('apple');
    const put = await putState('carol', emptyState({ columns: [{ key: 'ghost', position: 0 }, { key: 'name', position: 1 }] }));
    expect(put.columns).toEqual([{ key: 'name', position: 1 }]);
  });

  test("viewId of another user's personal view, or a missing view → 404; a shared view is accepted", async () => {
    const mine = await save('carol', body({ name: 'Mine' }));
    const shared = await save('bob', body({ name: 'S', scope: 'shared' }));
    const r = await putRaw('dave', emptyState({ viewId: mine.id }));
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    const missing = await putRaw('dave', emptyState({ viewId: '00000000-0000-7000-8000-000000000000' }));
    expect(missing.status).toBe(404);
    expect((await putState('dave', emptyState({ viewId: shared.id }))).viewId).toBe(shared.id);
    expect((await stateRows()).length).toBe(1);
  });

  test('a viewId that is not a uuid, or a view of another table → 404', async () => {
    const r = await putRaw('carol', emptyState({ viewId: 'not-a-uuid' }));
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    const [vendorsView] = await adminSql<{ id: string }>(
      `insert into public.table_views (workspace_id, table_id, name, scope, owner_id) values ($1, $2, 'V', 'shared', null) returning id`,
      [fx.ws, fx.vendorsId],
    );
    try {
      const w = await putRaw('carol', emptyState({ viewId: vendorsView.id }));
      expect([w.status, w.body.code]).toEqual([404, 'not_found']);
      expect((await putRaw('carol', emptyState({ viewId: vendorsView.id }), fx.vendorsId)).status).toBe(200);
    } finally {
      await adminSql(`delete from public.table_views where id = $1`, [vendorsView.id]);
    }
  });

  test('repeated layout keys keep the first entry', async () => {
    const put = await putState('carol', emptyState({ columns: [{ key: 'name', position: 0 }, { key: 'name', position: 5 }, { key: 'amount', position: 1 }] }));
    expect(put.columns).toEqual([{ key: 'name', position: 0 }, { key: 'amount', position: 1 }]);
  });

  test('concurrent PUTs by the same user all succeed and leave one row', async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => putRaw('carol', emptyState({ search: `term${i}` }))));
    expect(rs.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect((await stateRows()).length).toBe(1);
  });

  test('a body carrying userId is rejected; the row is always the caller\'s', async () => {
    const r = await putRaw('carol', { ...emptyState(), userId: SEED.users.dave });
    expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    await putState('carol', emptyState());
    expect((await stateRows()).map((x) => x.user_id)).toEqual([SEED.users.carol]);
  });

  test('PUT twice updates the same row (no duplicates) and bumps updated_at', async () => {
    const a = await putState('carol', emptyState({ filters: [f1] }));
    await new Promise((r) => setTimeout(r, 20));
    const b = await putState('carol', emptyState({ search: 'pie' }));
    expect(b.filters).toEqual([]);
    expect(b.search).toBe('pie');
    expect(new Date(b.updatedAt).getTime()).toBeGreaterThan(new Date(a.updatedAt).getTime());
    expect((await stateRows()).length).toBe(1);
  });

  test('a table id from another workspace → 404', async () => {
    // A workspace carol is not a member of (an arbitrary other table could sit in one she belongs to, e.g. Acme).
    const ws = await makeWorkspace('dave');
    const other = await makeTable(ws.id, 'dave', 'elsewhere', [colReq('text', { key: 'name', label: 'Name' })]);
    expect((await as('dave').get(`/v1/tables/${other.id}/user-state`)).status).toBe(200);
    for (const r of [await getState('carol', other.id), await putRaw('carol', emptyState(), other.id)]) expect([r.status, r.body.code]).toEqual([404, 'not_found']);
  });
});
