import { encodeFilters, type FacetResult, type FilterClause, type TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import type { TenantContext } from '../../src/common/request-context';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';
import { SEED, type SeedUser } from '../support/tokens';

// CE-O5: (1) a table's record layout and count-pills column persist through the existing table settings, are validated,
// and are replaced as a whole; (2) the pills' counts (group counts without the pill column's own filter) are scope-aware
// and equal what the list shows with that pill chosen.

const fake = new FakeRowAccess();
let t: TestApp;
let fx: QueryFixture;
let meta: TableMeta;

beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  fx = await makeQueryFixture();
  await seedQueryRows(fx);
  const ctx: TenantContext = { workspaceId: fx.ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-layout-pills' };
  meta = await t.app.get(DbService).withTenant(ctx, (tx) => t.app.get(TableCatalog).load(tx, fx.itemsId));
}, 60_000);

afterAll(async () => {
  await adminSql(`update public.data_tables set settings = '{}'::jsonb where id = $1`, [fx.itemsId]);
  await dropCreatedWorkspaces();
  await t?.close();
});

beforeEach(() => fake.reset());

const tableUrl = () => `/v1/tables/${fx.itemsId}`;
const layout = {
  sections: [
    { id: 'main', title: 'Main', columns: 2, fields: ['name', 'amount'] },
    { id: 'money', title: 'Money', columns: 1, collapsed: true, fields: ['stage'], visibleToRoles: ['finance'] },
  ],
};

describe('[ops-ui] table settings: record layout and count pills', () => {
  test('the layout and the pills column persist and come back on a fresh read', async () => {
    const settings = { recordLayout: layout, countPills: { column: 'stage' } };
    const patch = await as('alice').patch(tableUrl()).send({ settings });
    expect(patch.status).toBe(200);
    const read = await as('alice').get(tableUrl());
    expect(read.status).toBe(200);
    expect(read.body.settings).toEqual(settings);
    // any member can read the table, so the layout reaches the ops page (visibility per role is applied by the page, not a grant)
    expect((await as('carol').get(tableUrl())).body.settings).toEqual(settings);
    const [row] = await adminSql<{ settings: unknown }>(`select settings from public.data_tables where id = $1`, [fx.itemsId]);
    expect(row!.settings).toEqual(settings);
  });

  test('a PATCH replaces the settings as a whole (a later PATCH without the layout drops it)', async () => {
    await as('alice').patch(tableUrl()).send({ settings: { countPills: { column: 'stage' }, recordLayout: layout } });
    const r = await as('alice').patch(tableUrl()).send({ settings: { countPills: { column: 'approval' } } });
    expect(r.status).toBe(200);
    expect((await as('alice').get(tableUrl())).body.settings).toEqual({ countPills: { column: 'approval' } });
  });

  test('an invalid layout is refused and the stored settings stay as they were', async () => {
    await as('alice').patch(tableUrl()).send({ settings: { countPills: { column: 'stage' } } });
    const bad: unknown[] = [
      { sections: [{ ...layout.sections[0], columns: 3 }] },
      { sections: [layout.sections[0], { ...layout.sections[0], fields: ['other'] }] }, // duplicate section id
      { sections: [layout.sections[0], { ...layout.sections[1], fields: ['name'] }] }, // a field in two sections
      { sections: [{ ...layout.sections[0], extra: true }] },
    ];
    for (const recordLayout of bad) {
      const r = await as('alice').patch(tableUrl()).send({ settings: { recordLayout } });
      expect(r.status).toBe(422);
    }
    expect((await as('alice').get(tableUrl())).body.settings).toEqual({ countPills: { column: 'stage' } });
  });

  test('only a table manager can change the layout', async () => {
    const r = await as('carol').patch(tableUrl()).send({ settings: { countPills: { column: 'stage' } } });
    expect([401, 403]).toContain(r.status);
  });
});

describe('[ops-ui] count pills: counts are scope-aware and equal the list', () => {
  const rowsUrl = () => `${tableUrl()}/rows`;
  const groupsOf = async (key: string, user: SeedUser, filters: FilterClause[]): Promise<FacetResult> => {
    const r = await as(user)
      .get(`${tableUrl()}/group-counts/${fx.columns[key]!.id}`)
      .query(filters.length ? { filters: encodeFilters(filters) } : {});
    if (r.status !== 200) throw new Error(`group-counts ${key} as ${user}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as FacetResult;
  };
  const listTotal = async (user: SeedUser, filters: FilterClause[]): Promise<number> => {
    const r = await as(user).get(rowsUrl()).query({ filters: encodeFilters(filters) });
    expect(r.status).toBe(200);
    return r.body.total as number;
  };
  // what the strip sends: the user's filters minus the pill column's own clause; a pill adds one clause
  const pill = (key: string, value: unknown): FilterClause => (value === null ? { column: key, op: 'is_empty' } : { column: key, op: 'in', value: [value] });
  const ownerIs = (userId: string) => ({ sql: `"r"."${meta.columnsByKey.get('owner')!.physicalName}" = $1`, params: [userId] });

  test.each(['stage', 'approval'])('%s: each pill count equals the list total with that pill chosen, for an unscoped and a scoped reader', async (key) => {
    fake.grant('carol', fx.itemsId, { rowPredicate: { view: ownerIs(SEED.users.carol) } });
    for (const user of ['alice', 'carol'] as SeedUser[]) {
      for (const others of [[], [{ column: 'amount', op: 'gte', value: 10 }] as FilterClause[]]) {
        const counts = await groupsOf(key, user, others);
        expect(counts.values.length).toBeGreaterThan(0);
        for (const v of counts.values) expect(await listTotal(user, [...others, pill(key, v.value)])).toBe(v.count);
        // and "All" is the list without the pill
        expect(counts.values.reduce((n, v) => n + v.count, 0)).toBe(await listTotal(user, others));
      }
    }
  });

  test('a scoped reader never sees a count (or a value) of rows outside their scope', async () => {
    fake.grant('carol', fx.itemsId, { rowPredicate: { view: ownerIs(SEED.users.carol) } });
    const own = await groupsOf('stage', 'carol', []);
    const all = await groupsOf('stage', 'alice', []);
    expect(own.values.reduce((n, v) => n + v.count, 0)).toBeLessThan(all.values.reduce((n, v) => n + v.count, 0));
    expect(own.values.every((v) => v.count <= (all.values.find((a) => a.value === v.value)?.count ?? 0))).toBe(true);
  });
});
