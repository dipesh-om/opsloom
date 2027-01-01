// Track K Task 9: proves the SQL `compileScope` produces selects exactly the rows the canonical `evalScope`
// (Task 8) accepts, on a real generated table with real rows — not just the unit fixtures of `compile.spec.ts`.
// Spec §5.3: "Jest tests prove that the compiled SQL equals JSONLogic evaluation on sample rows."
import type { AttributeDefinitionDTO, TableMeta } from '@wb/types';
import { CompiledQuery, sql } from 'kysely';
import { predicateSql } from '../../src/common/access/predicate';
import type { Actor } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { bindActor, compileScope, evalScope, validateScope, type ScopeRoot } from '../../src/modules/access/scope';
import { createTestApp, type TestApp } from '../support/app';
import { assignAccessRow, insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';
import { SCOPE_CASES } from './fixtures/scope-cases';

const U = SEED.users;
const USERS = [U.alice, U.bob, U.carol, U.dave, U.erin];
const REGIONS = ['north', 'south'] as const;
const TAGS = ['urgent', 'vip', 'bulk'] as const;
const STAGES = ['new', 'review', 'done'] as const;

function dueDate(i: number): string {
  const d = new Date(Date.UTC(2026, 0, 1));
  d.setUTCDate(d.getUTCDate() + i * 3);
  return d.toISOString().slice(0, 10);
}

function actorFrom(partial: Partial<Actor>): Actor {
  return { kind: 'user', userId: null, roles: [], attributes: {}, ...partial };
}

interface RawRow {
  id: string;
  created_by: string | null;
  region: string | null;
  amount: string | null; // numeric comes back as text
  due: string | null;
  tags: string[] | null;
  owner: string | null;
  vendor_id: string | null;
  vendor_owner: string | null;
  approved: boolean | null;
  stage: string | null;
  assignees: string[];
}

/** Parity conventions (Task 8 reviewer notes): numerics → JS numbers, dates → 'YYYY-MM-DD' strings (no local-midnight
 * Date), link cells → the linked row object `{id, <key>}` for traversal, statuses under `_status`, system columns by
 * their own names. `tags`/other nullable columns are passed through as-is (DB NULL ↔ root `null`, never defaulted to
 * `[]`) so the SQL and the evaluator agree on empty vs. missing. */
function rootFor(row: RawRow): ScopeRoot['row'] {
  return {
    id: row.id,
    created_by: row.created_by,
    assignees: row.assignees,
    _status: { stage: row.stage },
    region: row.region,
    amount: row.amount === null ? null : Number(row.amount),
    due: row.due,
    tags: row.tags,
    owner: row.owner,
    vendor: row.vendor_id === null ? null : { id: row.vendor_id, owner: row.vendor_owner },
    approved: row.approved,
  };
}

describe('[access] compiled scope SQL equals the canonical evaluator', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let orders: TableMeta;
  let vendors: TableMeta;
  let links: Map<string, TableMeta>;
  let allRows: RawRow[];
  let vendorIds: string[];

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice')).id;

    vendors = await makeAccessTable(ws, 'vendors', { owner: 'member' });
    orders = await makeAccessTable(ws, 'orders', { region: 'single_select', amount: 'number', due: 'date', tags: 'multi_select', owner: 'member', vendor: { link: 'vendors' }, approved: 'checkbox', stage: 'status' }, { moduleId: vendors.table.moduleId, linkTargets: new Map([['vendors', vendors]]) });
    links = new Map([['vendor', vendors]]);

    vendorIds = await insertAccessRows(vendors, [{ values: { owner: U.alice } }, { values: { owner: U.bob } }, { values: { owner: null } }]);

    const rows = Array.from({ length: 60 }, (_, i) => ({
      createdBy: USERS[i % 5],
      values: {
        region: i % 7 === 0 ? null : REGIONS[i % 2],
        amount: i % 5 === 0 ? null : (i * 37) % 500,
        due: i % 6 === 0 ? null : dueDate(i),
        tags: i % 9 === 0 ? null : i % 4 === 0 ? [] : [TAGS[i % 3]],
        owner: i % 8 === 0 ? null : USERS[(i + 2) % 5],
        vendor: i % 11 === 0 ? null : vendorIds[i % 3],
        approved: i % 3 === 0 ? null : i % 2 === 0,
        stage: i % 10 === 0 ? null : STAGES[i % 3],
      },
    }));

    // Boundary rows: the pseudo-random 60 above never land exactly on the literal thresholds the amount/date
    // SCOPE_CASES compare against (checked: no row has amount 100/50/300 or due 2026-06-01/01-01/12-31), so a
    // perturbed `>`/`<`/between compile (e.g. `>=` for `>`, or a swapped inclusive/exclusive bound) would pass
    // unnoticed. These three rows land exactly on those thresholds, on both sides of strict vs. inclusive operators;
    // they also throw in a null vendor, a vendor whose owner is null, and a multi-value tags array (every synthetic
    // row above has at most one tag).
    const boundaryRows = [
      {
        createdBy: U.dave,
        values: { region: 'north', amount: 100, due: '2026-06-01', tags: ['vip'], owner: U.dave, vendor: null, approved: true, stage: 'review' },
      },
      {
        createdBy: U.bob,
        values: { region: 'south', amount: 50, due: '2026-01-01', tags: [], owner: null, vendor: vendorIds[2], approved: false, stage: 'done' },
      },
      {
        createdBy: U.carol,
        values: { region: null, amount: 300, due: '2026-12-31', tags: ['urgent', 'bulk'], owner: U.erin, vendor: vendorIds[0], approved: null, stage: null },
      },
    ];
    const orderIds = await insertAccessRows(orders, [...rows, ...boundaryRows]);

    // Assignees on 20 of the first 60 rows (every third): row i gets USERS[(i+1)%5] as its single assignee. The
    // boundary rows are deliberately left without assignees (already well covered by the synthetic rows above).
    for (let i = 0; i < 60; i += 3) await assignAccessRow(ws, orders, orderIds[i], USERS[(i + 1) % 5]);

    const orderCol = (k: string) => orders.columnsByKey.get(k)!.physicalName;
    const vendorCol = (k: string) => vendors.columnsByKey.get(k)!.physicalName;
    allRows = await adminSql<RawRow>(
      `select r.id, r.created_by,
              r."${orderCol('region')}" as region,
              r."${orderCol('amount')}" as amount,
              to_char(r."${orderCol('due')}", 'YYYY-MM-DD') as due,
              r."${orderCol('tags')}" as tags,
              r."${orderCol('owner')}" as owner,
              r."${orderCol('vendor')}" as vendor_id,
              v."${vendorCol('owner')}" as vendor_owner,
              r."${orderCol('approved')}" as approved,
              r."${orderCol('stage')}" as stage,
              coalesce(array_agg(a.user_id) filter (where a.user_id is not null), '{}') as assignees
       from "${orders.schema}"."${orders.physicalName}" r
       left join "${vendors.schema}"."${vendors.physicalName}" v on v.id = r."${orderCol('vendor')}"
       left join public.row_assignees a on a.workspace_id = $1 and a.table_id = $2 and a.row_id = r.id
       group by r.id, v."${vendorCol('owner')}"
       order by r.id`,
      [ws, orders.table.id],
    );
    expect(allRows).toHaveLength(60 + boundaryRows.length);
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test.each(SCOPE_CASES)('$name', async ({ scope, actor: actorPartial }) => {
    const actor = actorFrom(actorPartial);

    const sqlIds =
      scope === null
        ? allRows.map((r) => r.id).sort()
        : (
            await db.withWorker(ws, 'req-scope-sql', (tx) =>
              tx
                .selectFrom(sql`${sql.table(`${orders.schema}.${orders.physicalName}`)}`.as('r'))
                .select(sql<string>`"r"."id"`.as('id'))
                .where(predicateSql(bindActor(compileScope(scope, orders, links), actor)))
                .execute(),
            )
          )
            .map((x) => x.id)
            .sort();

    const jsIds = allRows
      .filter((row) => evalScope(scope, { row: rootFor(row), actor: { id: actor.userId, roles: actor.roles, attributes: actor.attributes } }))
      .map((r) => r.id)
      .sort();

    expect(sqlIds).toEqual(jsIds);
  });

  test('row.assignees is table-scoped: an assignee of the same-id row in another table does not match', async () => {
    const twin = await makeAccessTable(ws, 'orders_twin', { owner: 'member' }, { moduleId: vendors.table.moduleId });
    const [rowId] = await insertAccessRows(orders, [{ values: { region: 'north' } }]);
    await insertAccessRows(twin, [{ id: rowId, values: {} }]); // same id, different physical table
    await assignAccessRow(ws, twin, rowId, U.carol);

    const scope = { in: [{ var: 'actor.id' }, { var: 'row.assignees' }] };
    const matches = (table: TableMeta) =>
      db.withWorker(ws, 'req-scope-twin', (tx) =>
        tx
          .selectFrom(sql`${sql.table(`${table.schema}.${table.physicalName}`)}`.as('r'))
          .select(sql<string>`"r"."id"`.as('id'))
          .where(sql<boolean>`"r"."id" = ${rowId}::uuid`)
          .where(predicateSql(bindActor(compileScope(scope, table, links), actorFrom({ userId: U.carol }))))
          .execute(),
      );
    expect(await matches(twin)).toHaveLength(1);
    expect(await matches(orders)).toHaveLength(0);
  });

  test('every case is well-typed: validateScope accepts it (unless the case is intentionally null/boolean)', () => {
    const attrs: AttributeDefinitionDTO[] = [
      { key: 'region', label: 'Region', type: 'select', options: [{ value: 'north', label: 'North' }, { value: 'south', label: 'South' }], source: null, position: 0 },
    ];
    for (const c of SCOPE_CASES) {
      if (c.scope === null || typeof c.scope === 'boolean') continue;
      expect(() => validateScope(c.scope!, orders, links, attrs)).not.toThrow();
    }
  });

  test('an indexed scope column plans without a seq scan on 10k rows', async () => {
    const ownerCol = orders.columnsByKey.get('owner')!.physicalName;
    // High selectivity (20 of 10,000 rows match carol) so the planner cannot rationally prefer a seq scan.
    await adminSql(
      `insert into "${orders.schema}"."${orders.physicalName}" ("${ownerCol}")
       select case when g % 500 = 0 then $1::uuid else pg_catalog.gen_random_uuid() end
       from generate_series(1, 10000) as g`,
      [U.carol],
    );
    await adminSql(`analyze "${orders.schema}"."${orders.physicalName}"`);

    const pred = bindActor(compileScope({ '==': [{ var: 'row.owner' }, { var: 'actor.id' }] }, orders), actorFrom({ userId: U.carol }));
    const plan = await db.withWorker(ws, 'req-scope-explain', async (tx) => {
      const compiled = tx
        .selectFrom(sql`${sql.table(`${orders.schema}.${orders.physicalName}`)}`.as('r'))
        .select(sql<string>`"r"."id"`.as('id'))
        .where(predicateSql(pred))
        .compile();
      const { rows } = await tx.executeQuery<{ 'QUERY PLAN': unknown[] }>(CompiledQuery.raw(`explain (analyze, format json) ${compiled.sql}`, [...compiled.parameters]));
      return rows[0]['QUERY PLAN'];
    });
    expect(JSON.stringify(plan)).not.toContain('"Seq Scan"');
  }, 30_000);
});
