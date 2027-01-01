import { randomUUID } from 'node:crypto';
import { RuleDetailDTOSchema } from '@wb/types';
import { levelLimits } from '../../src/modules/tables/tables.service';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf } from '../support/physical';

// Track R Task 51 review fixes: clearing a calc, saving one over columns the actor cannot read, and the lifetime of calcHiddenOverride.
const PAST = '2020-01-01';
const TODAY = new Date().toISOString().slice(0, 10);
const DIFF = (names: [string, string]) => ({
  inputs: { [names[0]]: { type: 'number', required: true }, [names[1]]: { type: 'number', required: true } },
  params: {},
  body: { '-': [{ var: names[0] }, { var: names[1] }] },
  output: { type: 'number' },
  tests: [{ name: 'd', input: { [names[0]]: 3, [names[1]]: 1 }, expect: 2 }],
});
const SAME = () => ({
  inputs: { val: { type: 'number', required: true } },
  params: {},
  body: { var: 'val' },
  output: { type: 'number' },
  tests: [{ name: 's', input: { val: 3 }, expect: 3 }],
});

describe('[security] calculated column access: clearing, saving and the override (Track R Task 51 review)', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let n = 0;
  const hex = (id: string) => id.replace(/-/g, '');
  const ruleIds = new Map<string, string>();
  const publish = async (key: string, body: object, effectiveFrom = PAST): Promise<void> => {
    let id = ruleIds.get(key);
    if (!id) {
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
      id = RuleDetailDTOSchema.parse(c.body).rule.id;
      ruleIds.set(key, id);
    }
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom });
    expect({ key, status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ key, status: 201, body: null });
  };
  type T = Awaited<ReturnType<typeof makeTable>>;
  const col = (tbl: T, k: string) => tbl.columns.find((c) => c.key === k)!.id;
  const margin = { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null };
  const patch = (user: 'alice' | 'bob' | 'carol', tbl: T, key: string, body: object) => as(user).patch(`/v1/columns/${col(tbl, key)}`).send(body);
  /** A table with price/cost/salary and the calculated margin (price - cost) and auto (diff_pc, inputs bound by name); one row. */
  const fresh = async (withAuto = false): Promise<T> => {
    const tbl = await makeTable(ws, 'alice', `acc${++n}`, [colReq('number', { key: 'price' }), colReq('number', { key: 'cost' }), colReq('number', { key: 'salary' }), colReq('number', { key: 'margin' }), colReq('number', { key: 'auto' })]);
    expect((await patch('alice', tbl, 'margin', { calc: margin })).status).toBe(200);
    if (withAuto) expect((await patch('alice', tbl, 'auto', { calc: { rule: 'diff_pc', pin: null, inputs: {}, asOf: null } })).status).toBe(200);
    await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { price: 10, cost: 4, salary: 2 } }).expect(201);
    return tbl;
  };
  const hide = (tbl: T, key: string, roles: string[] = ['member'], level: 'hidden' | 'edit' = 'hidden') => Promise.all(roles.map((r) => setColumnLevel(ws, tbl.id, key, r, level)));
  const cells = async (tbl: T, key: string) => (await adminSql<{ v: string | null }>(`select ${await columnPhysicalOf(adminSql, col(tbl, key))}::text v from ${await relOf(adminSql, tbl.id)}`)).map((r) => r.v);
  const flags = async (tbl: T, key: string) => (await adminSql<{ o: boolean; r: string[] | null }>(`select calc_hidden_override o, calc_override_reads r from public.data_columns where id = $1`, [col(tbl, key)]))[0];
  const audits = (tbl: T, key: string, action: string) =>
    adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and target_id = $2 and action = $3 order by created_at`, [ws, col(tbl, key), action]).then((r) => r.map((x) => x.data));
  const seen = async (user: 'alice' | 'bob' | 'carol', tbl: T): Promise<string[]> => {
    const r = await as(user).get(`/v1/tables/${tbl.id}/rows`);
    expect(r.status).toBe(200);
    return Object.keys((r.body as { rows: { values: Record<string, unknown> }[] }).rows[0].values);
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    await publish('diff_ab', DIFF(['lhs', 'rhs']));
    await publish('diff_pc', DIFF(['price', 'cost']));
    await publish('same_val', SAME());
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  // (Task 51 re-review, redesign) A calc add/change/clear that would RAISE any role's level on any column of the table is
  // refused (422 invalid_calc, problem code calc_exposes_hidden_inputs); nothing is wiped, redacted or touched.
  const EXPOSES = 'calc_exposes_hidden_inputs';
  const rowOf = async (tbl: T): Promise<string> => (await adminSql<{ id: string }>(`select id from ${await relOf(adminSql, tbl.id)}`))[0].id;
  const histCount = async (tbl: T): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*)::text n from public.row_history where table_id = $1`, [tbl.id]))[0].n);
  const histOf = (tbl: T, key: string) =>
    adminSql<{ changes: { column: string }[] }>(`select changes from public.row_history where table_id = $1 order by created_at, id`, [tbl.id]).then((r) => r.flatMap((h) => h.changes).filter((c) => c.column === key));
  const calcOf = async (tbl: T, key: string) => (await adminSql<{ calc: unknown }>(`select calc from public.data_columns where id = $1`, [col(tbl, key)]))[0].calc;
  const setCalcAudits = async (tbl: T, key: string) => (await audits(tbl, key, 'column.set_calc')).length;
  const problemCodes = (body: unknown): string[] => ((body as { details?: { problems?: { code: string }[] } }).details?.problems ?? []).map((p) => p.code);
  const expectRefused = (r: { status: number; body: unknown }) => {
    expect([r.status, (r.body as { code?: string }).code, problemCodes(r.body)]).toEqual([422, 'invalid_calc', [EXPOSES]]);
  };
  const snapshot = async (tbl: T, key: string) => ({ cells: await cells(tbl, key), calc: await calcOf(tbl, key), hist: await histCount(tbl), flags: await flags(tbl, key), setCalc: await setCalcAudits(tbl, key) });
  const toSame = (column: string) => ({ calc: { rule: 'same_val', pin: null, inputs: { val: { column } }, asOf: null } });

  describe('clearing or changing a calc that would raise a level (redesign of H1b)', () => {
    test('clearing a calc over a hidden input is refused for a role the cap lowers: nothing changes, the message names nothing hidden', async () => {
      const tbl = await fresh();
      await hide(tbl, 'cost');
      expect(await seen('carol', tbl)).not.toContain('margin');
      const was = await snapshot(tbl, 'margin');
      expect(was.cells).toEqual(['6']);
      const r = await patch('alice', tbl, 'margin', { calc: null });
      expectRefused(r);
      // alice reads margin, so it may be named; the hidden input never is
      expect(JSON.stringify(r.body)).not.toContain('cost');
      expect(await snapshot(tbl, 'margin')).toEqual(was);
      expect(await calcOf(tbl, 'margin')).not.toBeNull();
      // the lowered role still sees nothing of the column, in the rows or in the activity feed
      expect(await seen('carol', tbl)).not.toContain('margin');
      const feed = await as('carol').get(`/v1/tables/${tbl.id}/rows/${await rowOf(tbl)}/activity`);
      expect(feed.status).toBe(200);
      expect(JSON.stringify(feed.body)).not.toMatch(/"column":"margin"|"old":6|"new":6/);
    });

    test('[security] a user holding two roles: each role stays hidden, but the union would rise (the cap of a union is not the union of the caps)', async () => {
      const tbl = await fresh();
      const [a, b] = [`ra${n}`, `rb${n}`];
      await grantPermissionRole(ws, 'bob', a, []);
      await grantPermissionRole(ws, 'bob', b, []);
      for (const r of [a, b]) await setGrant(ws, tbl.id, r, ['view', 'edit']);
      for (const k of ['price', 'cost', 'salary', 'margin']) await setColumnLevel(ws, tbl.id, k, 'member', 'hidden');
      // role A: margin edit, cost + salary hidden; role B: margin hidden, cost hidden, salary edit (price visible to both)
      for (const [r, lv] of [[a, { margin: 'edit', cost: 'hidden', salary: 'hidden', price: 'edit' }], [b, { margin: 'hidden', cost: 'hidden', salary: 'edit', price: 'edit' }]] as const) {
        for (const [k, l] of Object.entries(lv)) await setColumnLevel(ws, tbl.id, k, r, l as 'hidden' | 'edit');
      }
      expect(await seen('bob', tbl)).not.toContain('margin');
      const was = await snapshot(tbl, 'margin');
      // margin reads price and cost (cost hidden for the union); same_val(salary) reads salary, which the union can edit
      expectRefused(await patch('alice', tbl, 'margin', toSame('salary')));
      expect(await snapshot(tbl, 'margin')).toEqual(was);
      expect(await seen('bob', tbl)).not.toContain('margin');
    });

    // (final review H) the old code compared only singles, the actor and a union once there were more than 50 distinct held sets, and the
    // union always holds 'owner' (full access, no calc cap) so it never reported a rise. Now every distinct held set is compared, unbounded.
    describe('many distinct role sets held', () => {
      const extra: string[] = [];
      const addMembers = async (count: number): Promise<void> => {
        const roles = Array.from({ length: count }, (_, i) => `xr${n}_${i}`);
        for (const r of roles) await addRole(ws, r, []);
        for (const [i, r] of roles.entries()) {
          const id = randomUUID();
          extra.push(id);
          await adminSql(`insert into identity.users (id, email) values ($1, $2)`, [id, `many${i}-${id.slice(0, 8)}@example.test`]);
          await adminSql(`insert into public.profiles (id, email) values ($1, $2) on conflict (id) do nothing`, [id, `many${i}-${id.slice(0, 8)}@example.test`]);
          await adminSql(`insert into public.workspace_members (workspace_id, user_id, role, role_keys) values ($1, $2, 'member', $3::text[])`, [ws, id, [r]]);
        }
      };
      afterAll(async () => {
        if (extra.length) await adminSql(`delete from identity.users where id = any($1::uuid[])`, [extra]);
      });

      test('[security] with 60 other distinct member sets the two-role case is still refused', async () => {
        const tbl = await fresh();
        const [a, b] = [`ra${n}`, `rb${n}`];
        await grantPermissionRole(ws, 'bob', a, []);
        await grantPermissionRole(ws, 'bob', b, []);
        await addMembers(60);
        for (const r of [a, b]) await setGrant(ws, tbl.id, r, ['view', 'edit']);
        for (const k of ['price', 'cost', 'salary', 'margin']) await setColumnLevel(ws, tbl.id, k, 'member', 'hidden');
        for (const [r, lv] of [[a, { margin: 'edit', cost: 'hidden', salary: 'hidden', price: 'edit' }], [b, { margin: 'hidden', cost: 'hidden', salary: 'edit', price: 'edit' }]] as const) {
          for (const [k, l] of Object.entries(lv)) await setColumnLevel(ws, tbl.id, k, r, l as 'hidden' | 'edit');
        }
        const was = await snapshot(tbl, 'margin');
        expectRefused(await patch('alice', tbl, 'margin', toSame('salary')));
        expect(await snapshot(tbl, 'margin')).toEqual(was);
      });

      test('[security] above the hard bound the change is refused (fail closed), not compared through a union', async () => {
        const tbl = await fresh();
        const was = await snapshot(tbl, 'margin');
        const old = levelLimits.maxRoleSets;
        levelLimits.maxRoleSets = 2;
        try {
          expectRefused(await patch('alice', tbl, 'margin', { calc: null }));
        } finally {
          levelLimits.maxRoleSets = old;
        }
        expect(await snapshot(tbl, 'margin')).toEqual(was);
        expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
      });
    });

    // (Track A review) the role-set comparison reads one workspace only: another workspace of the same user with many sets must not count
    test('[security] role sets of another workspace do not count towards the bound', async () => {
      const tbl = await fresh();
      const own = Number((await adminSql<{ n: string }>(
        `select count(*) n from (select key as k from public.workspace_roles where workspace_id = $1
           union select array_to_string(array(select distinct x from unnest(array[role] || coalesce(role_keys, '{}'::text[])) x order by x), ',')
           from public.workspace_members where workspace_id = $1 and status = 'active') s`, [ws]))[0].n);
      const other = (await makeWorkspace('alice', { carol: 'member' })).id;
      for (let i = 0; i < own + 10; i++) await addRole(other, `ow${n}_${i}`, []);
      const old = levelLimits.maxRoleSets;
      levelLimits.maxRoleSets = own + 3;
      try {
        expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
      } finally {
        levelLimits.maxRoleSets = old;
      }
    });

    test('an actor who cannot see the affected column is told nothing about which one', async () => {
      const tbl = await fresh();
      await grantPermissionRole(ws, 'bob', `mgr${n}`, ['manage_tables']);
      await setGrant(ws, tbl.id, `mgr${n}`, ['view', 'edit', 'manage']);
      await hide(tbl, 'cost', ['member', `mgr${n}`]);
      const was = await snapshot(tbl, 'margin');
      const r = await patch('bob', tbl, 'margin', { calc: null });
      expectRefused(r);
      expect(JSON.stringify(r.body)).not.toMatch(/cost|margin|auto|salary/);
      expect(await snapshot(tbl, 'margin')).toEqual(was);
    });

    test('with the override effective the clear succeeds and no history is touched', async () => {
      const tbl = await fresh();
      await hide(tbl, 'cost');
      expect((await patch('alice', tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      const hist = await histCount(tbl);
      const margins = await histOf(tbl, 'margin');
      expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
      expect(await cells(tbl, 'margin')).toEqual(['6']);
      expect(await calcOf(tbl, 'margin')).toBeNull();
      expect(await flags(tbl, 'margin')).toEqual({ o: false, r: null });
      expect(await histCount(tbl)).toBe(hist);
      expect(await histOf(tbl, 'margin')).toEqual(margins);
    });

    test('recourse by column access: once the cap no longer hides it, the clear is allowed', async () => {
      const tbl = await fresh();
      await hide(tbl, 'cost');
      expectRefused(await patch('alice', tbl, 'margin', { calc: null }));
      await hide(tbl, 'cost', ['member'], 'edit');
      expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
      expect(await cells(tbl, 'margin')).toEqual(['6']);
    });

    test('a transitive dependent counts: D reads margin reads cost, and clearing margin is refused', async () => {
      const tbl = await fresh();
      expect((await patch('alice', tbl, 'auto', toSame('margin'))).status).toBe(200);
      await hide(tbl, 'cost');
      expect(await seen('carol', tbl)).not.toEqual(expect.arrayContaining(['auto']));
      const was = await snapshot(tbl, 'margin');
      expectRefused(await patch('alice', tbl, 'margin', { calc: null }));
      expect(await snapshot(tbl, 'margin')).toEqual(was);
      // changing margin so that it no longer reads cost raises it and auto: refused too
      expectRefused(await patch('alice', tbl, 'margin', toSame('price')));
      expect(await seen('carol', tbl)).not.toEqual(expect.arrayContaining(['margin']));
      // the override on margin ends the chain (it lifts margin, and D reads a lifted column): then the clear lowers nobody
      expect((await patch('alice', tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
    });

    test('a change that no longer reads the hidden input is refused; nothing changes', async () => {
      const tbl = await fresh();
      await hide(tbl, 'cost');
      const was = await snapshot(tbl, 'margin');
      expectRefused(await patch('alice', tbl, 'margin', toSame('price')));
      expect(await snapshot(tbl, 'margin')).toEqual(was);
      expect(await seen('carol', tbl)).not.toContain('margin');
    });

    test('a change that lowers nobody succeeds and keeps the cells and the history', async () => {
      const tbl = await fresh();
      const hist = await histCount(tbl);
      const margins = await histOf(tbl, 'margin');
      expect(margins.length).toBeGreaterThan(0);
      expect((await patch('alice', tbl, 'margin', toSame('price'))).status).toBe(200);
      expect(await histOf(tbl, 'margin')).toEqual(expect.arrayContaining(margins));
      expect(await histCount(tbl)).toBeGreaterThanOrEqual(hist);
      // clearing it with every input readable keeps the cells too
      expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
      expect(await calcOf(tbl, 'margin')).toBeNull();
    });

    test('a plain column turned into a calc and cleared again keeps all its history; over a hidden input the clear is refused', async () => {
      const tbl = await makeTable(ws, 'alice', `conv${++n}`, [colReq('number', { key: 'price' }), colReq('number', { key: 'cost' }), colReq('number', { key: 'plainc' })]);
      const created = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { price: 10, cost: 4, plainc: 7 } });
      expect(created.status).toBe(201);
      const rowId = (created.body as { id: string }).id;
      expect((await as('alice').patch(`/v1/tables/${tbl.id}/rows/${rowId}`).send({ expectedVersion: 1, values: { plainc: 8 } })).status).toBeLessThan(300);
      const own = await histOf(tbl, 'plainc');
      expect(own.length).toBeGreaterThanOrEqual(2);
      // plain -> calc lowers (or keeps) every level: allowed
      expect((await patch('alice', tbl, 'plainc', { calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      await hide(tbl, 'cost');
      const refusedAt = await histCount(tbl);
      // the cap now hides it from member: the clear (which would be the erase route before the redesign) is refused
      expectRefused(await patch('alice', tbl, 'plainc', { calc: null }));
      expect(await histCount(tbl)).toBe(refusedAt);
      await hide(tbl, 'cost', ['member'], 'edit');
      expect((await patch('alice', tbl, 'plainc', { calc: null })).status).toBe(200);
      expect(await histOf(tbl, 'plainc')).toEqual(expect.arrayContaining(own));
    });

    test('users with several roles: ANY role the cap lowers refuses the clear, whatever else that user holds', async () => {
      const tbl = await fresh();
      await grantPermissionRole(ws, 'bob', `wide${n}`, ['manage_tables']);
      await setGrant(ws, tbl.id, `wide${n}`, ['view', 'edit', 'manage']);
      // member (bob and carol) cannot read cost, bob's second role can: bob reads margin, carol does not
      await hide(tbl, 'cost');
      expect(await seen('bob', tbl)).toContain('margin');
      expect(await seen('carol', tbl)).not.toContain('margin');
      const was = await snapshot(tbl, 'margin');
      // bob would not gain anything himself, but carol's role would: refused for bob as well as for alice
      expectRefused(await patch('bob', tbl, 'margin', { calc: null }));
      expectRefused(await patch('alice', tbl, 'margin', { calc: null }));
      expect(await snapshot(tbl, 'margin')).toEqual(was);
      await hide(tbl, 'cost', ['member'], 'edit');
      expect((await patch('bob', tbl, 'margin', { calc: null })).status).toBe(200);
    });

    test('two calc columns sharing a hidden input are judged one at a time: an override on one frees only that one', async () => {
      const tbl = await fresh(true);
      await hide(tbl, 'cost');
      expectRefused(await patch('alice', tbl, 'margin', { calc: null }));
      expectRefused(await patch('alice', tbl, 'auto', { calc: null }));
      expect((await patch('alice', tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      // margin is already lifted: clearing it raises nobody, even though auto still reads the hidden input
      expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
      expect(await seen('carol', tbl)).not.toContain('auto');
      expectRefused(await patch('alice', tbl, 'auto', { calc: null }));
      expect((await patch('alice', tbl, 'auto', { calcHiddenOverride: true })).status).toBe(200);
      expect((await patch('alice', tbl, 'auto', { calc: null })).status).toBe(200);
    });

    test('the manage_access gate: a manager without it is refused the clear and cannot lift the cap; with it the recourse works', async () => {
      const tbl = await fresh();
      await grantPermissionRole(ws, 'bob', `mgrx_${n}`, ['manage_tables']);
      await setGrant(ws, tbl.id, `mgrx_${n}`, ['view', 'edit', 'manage']);
      await hide(tbl, 'cost', ['member'], 'hidden');
      await setColumnLevel(ws, tbl.id, 'cost', `mgrx_${n}`, 'edit');
      expectRefused(await patch('bob', tbl, 'margin', { calc: null }));
      const denied = await patch('bob', tbl, 'margin', { calcHiddenOverride: true });
      expect([denied.status, (denied.body as { code?: string }).code]).toEqual([403, 'missing_permission']);
      expect(await calcOf(tbl, 'margin')).not.toBeNull();
      await adminSql(`update public.workspace_roles set permissions = array['manage_tables', 'manage_access'] where workspace_id = $1 and key = $2`, [ws, `mgrx_${n}`]);
      expect((await patch('bob', tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      expect((await patch('bob', tbl, 'margin', { calc: null })).status).toBe(200);
      // bob goes on being a manager without manage_access for the tests that follow
      await adminSql(`update public.workspace_roles set permissions = array['manage_tables'] where workspace_id = $1 and key = $2`, [ws, `mgrx_${n}`]);
    });

    test('a calculated column cannot be required, so a clear never meets a not-null constraint', async () => {
      const tbl = await makeTable(ws, 'alice', `req${++n}`, [colReq('number', { key: 'price' }), colReq('number', { key: 'rq' })]);
      expect((await as('alice').put(`/v1/columns/${col(tbl, 'rq')}/required`).send({ value: true })).status).toBe(200);
      const r = await patch('alice', tbl, 'rq', { calc: { rule: 'same_val', pin: null, inputs: { val: { column: 'price' } }, asOf: null } });
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body)).toContain('column_constraint');
      expect(await adminSql(`select 1 from public.data_columns where id = $1 and calc is not null`, [col(tbl, 'rq')])).toHaveLength(0);
    });

    test('over inputs every role reads the clear keeps the cells and writes no wipe audit', async () => {
      const tbl = await fresh();
      expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
      expect(await cells(tbl, 'margin')).toEqual(['6']);
      expect(await audits(tbl, 'margin', 'column.set_calc')).toHaveLength(2);
      expect(await audits(tbl, 'margin', 'column.calc_cleared')).toEqual([]);
      expect(await audits(tbl, 'margin', 'column.calc_exposure_wiped')).toEqual([]);
    });
  });

  describe('saving a calc (H1a)', () => {
    test('an actor who cannot read an input is refused with a generic error, and nothing is saved', async () => {
      const tbl = await fresh();
      await grantPermissionRole(ws, 'bob', 'tabler', ['manage_tables']);
      await setGrant(ws, tbl.id, 'tabler', ['view', 'edit', 'manage']);
      await hide(tbl, 'cost', ['member', 'tabler']);
      const r = await patch('bob', tbl, 'auto', { calc: { rule: 'same_val', pin: null, inputs: { val: { column: 'cost' } }, asOf: null } });
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.body)).not.toContain('cost');
      expect(await adminSql(`select 1 from public.data_columns where id = $1 and calc is not null`, [col(tbl, 'auto')])).toHaveLength(0);
      // an auto-bound input (diff_pc reads price and cost by name) and a mapped one in a changed spec are refused the same way
      const auto = await patch('bob', tbl, 'auto', { calc: { rule: 'diff_pc', pin: null, inputs: {}, asOf: null } });
      expect(auto.status).toBe(403);
      const changed = await patch('bob', tbl, 'margin', { calc: { ...margin, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null, pin: 1 } });
      expect(changed.status).toBe(403);
      // readable inputs: saved
      const ok = await patch('bob', tbl, 'auto', { calc: { rule: 'same_val', pin: null, inputs: { val: { column: 'price' } }, asOf: null } });
      expect(ok.status).toBe(200);
      // the owner reads every column and may save any calc
      expect((await patch('alice', tbl, 'auto', { calc: { rule: 'diff_pc', pin: null, inputs: {}, asOf: null } })).status).toBe(200);
    });
  });

  describe('the override lifetime (H2, M3)', () => {
    test('changing or removing the calc clears the override and its recorded read set, audited', async () => {
      const tbl = await fresh();
      await hide(tbl, 'cost');
      expect((await patch('alice', tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      expect(await flags(tbl, 'margin')).toEqual({ o: true, r: ['cost', 'price'] });
      expect(await seen('carol', tbl)).toContain('margin');
      // a different spec: the grant was for the old one
      expect((await patch('alice', tbl, 'margin', { calc: { rule: 'same_val', pin: null, inputs: { val: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      expect(await flags(tbl, 'margin')).toEqual({ o: false, r: null });
      expect(await seen('carol', tbl)).not.toContain('margin');
      const log = await audits(tbl, 'margin', 'column.calc_hidden_override');
      expect(log).toEqual([expect.objectContaining({ enabled: true }), expect.objectContaining({ enabled: false, reason: 'calc_changed' })]);
      // removal
      expect((await patch('alice', tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      expect((await patch('alice', tbl, 'margin', { calc: null })).status).toBe(200);
      expect(await flags(tbl, 'margin')).toEqual({ o: false, r: null });
      expect((await audits(tbl, 'margin', 'column.calc_hidden_override')).pop()).toMatchObject({ enabled: false, reason: 'calc_cleared' });
    });

    test('the grant audit records the calc key, pin, version and the read set at grant time', async () => {
      const tbl = await fresh();
      await hide(tbl, 'cost');
      expect((await patch('alice', tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      expect(await audits(tbl, 'margin', 'column.calc_hidden_override')).toEqual([
        expect.objectContaining({ columnKey: 'margin', enabled: true, calcKey: 'diff_ab', calcPin: null, calcVersion: 1, readSet: ['cost', 'price'] }),
      ]);
    });

    test('a new rule version whose input auto-binds to another hidden column puts the cap back', async () => {
      await publish('grow', DIFF(['price', 'cost']));
      const tbl = await fresh();
      expect((await patch('alice', tbl, 'auto', { calc: { rule: 'grow', pin: null, inputs: {}, asOf: null } })).status).toBe(200);
      await hide(tbl, 'cost');
      expect(await seen('carol', tbl)).not.toContain('auto');
      expect((await patch('alice', tbl, 'auto', { calcHiddenOverride: true })).status).toBe(200);
      expect(await seen('carol', tbl)).toContain('auto');
      // cost is readable again; version 2 reads `salary` too, which is hidden
      await hide(tbl, 'cost', ['member'], 'edit');
      await hide(tbl, 'salary');
      await publish('grow', { ...DIFF(['price', 'salary']), body: { '-': [{ '-': [{ var: 'price' }, { var: 'salary' }] }, { var: 'cost' }] }, tests: [{ name: 'd', input: { price: 3, salary: 1, cost: 1 }, expect: 1 }], inputs: { price: { type: 'number', required: true }, salary: { type: 'number', required: true }, cost: { type: 'number', required: true } } }, TODAY);
      expect(await seen('carol', tbl)).not.toContain('auto');
      expect(await seen('alice', tbl)).toContain('auto');
      // the grant still says true in the database, it just no longer holds
      expect((await flags(tbl, 'auto')).o).toBe(true);
    });

    test('a pinned calc reads only its version: a later version binding a hidden column does not hide it', async () => {
      await publish('pinned', DIFF(['price', 'cost']));
      const tbl = await fresh();
      expect((await patch('alice', tbl, 'auto', { calc: { rule: 'pinned', pin: 1, inputs: {}, asOf: null } })).status).toBe(200);
      await hide(tbl, 'salary');
      await publish('pinned', { ...DIFF(['price', 'salary']), inputs: { price: { type: 'number', required: true }, salary: { type: 'number', required: true } } }, TODAY);
      expect(await seen('carol', tbl)).toContain('auto');
      // unpinned: the same rule reads both versions
      expect((await patch('alice', tbl, 'auto', { calc: { rule: 'pinned', pin: null, inputs: {}, asOf: null } })).status).toBe(200);
      expect(await seen('carol', tbl)).not.toContain('auto');
    });

    test('an actor with manage_tables and table manage but without manage_access cannot set the override', async () => {
      const tbl = await fresh();
      await grantPermissionRole(ws, 'bob', 'tabler2', ['manage_tables']);
      await setGrant(ws, tbl.id, 'tabler2', ['view', 'edit', 'manage']);
      await hide(tbl, 'cost');
      const r = await patch('bob', tbl, 'margin', { calcHiddenOverride: true });
      expect([r.status, (r.body as { code?: string }).code]).toEqual([403, 'missing_permission']);
      expect((r.body as { details?: { permission?: string } }).details?.permission).toBe('manage_access');
      expect(await flags(tbl, 'margin')).toEqual({ o: false, r: null });
      // with the permission it works
      await adminSql(`update public.workspace_roles set permissions = array['manage_tables', 'manage_access'] where workspace_id = $1 and key = 'tabler2'`, [ws]);
      expect((await patch('bob', tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
    });
  });

  test('a non-user actor and the owner keep edit on every column', async () => {
    const tbl = await fresh();
    await hide(tbl, 'cost');
    const sys = await t.app.get(AccessService).effectiveAccess({ workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'r51b' } as never, tbl.id);
    expect(sys.columns).toMatchObject({ cost: 'edit', margin: 'edit', auto: 'edit' });
    expect(await seen('alice', tbl)).toEqual(expect.arrayContaining(['cost', 'margin']));
  });
});
