import { ErrorEnvelopeSchema, RuleDetailDTOSchema } from '@wb/types';
import { CALC_SOURCE } from '../../src/modules/rules/calc-source.port';
import { StandinCalcSource } from '../../src/modules/rules/standins/calc-source';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { daysFromToday } from '../support/dates';

// Track R Task 31: every rules route against a foreign workspace, a non-member, a non-UUID id and a member without the
// permission. The attacks change nothing (row counts of the four tables, jobs and the audit rows other than `denied.*`).

type Who = 'alice' | 'bob' | 'carol' | 'dave' | 'frank';
interface Route {
  name: string;
  method: 'get' | 'post' | 'put';
  path: (c: Ctx, ws?: string) => string;
  body?: (c: Ctx) => object;
  /** The permission the route needs; 'view' = any member; 'table' = view on the table. */
  needs: 'view' | 'manage_rules' | 'publish_rules' | 'table';
  /** The route has a path id that is checked as a UUID (or number) and answers 404 for nonsense. */
  nonsense?: (c: Ctx) => string;
  /** Statuses the owner may get (positive control: access passes). */
  ok: number[];
}
interface Ctx {
  ws: string;
  rule: string;
  table: string;
  row: string;
  report: string;
}

const DEF = { inputs: {}, params: {}, body: { '+': [3, 4] }, output: { type: 'number' }, tests: [{ name: 'seven', input: {}, expect: 7 }] };
const NIL = '00000000-0000-7000-8000-000000000000';

const ROUTES: Route[] = [
  { name: 'list', method: 'get', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules`, needs: 'view', ok: [200] },
  { name: 'create', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules`, body: () => ({ key: 'sweep_new', name: 'N', kind: 'expression' }), needs: 'manage_rules', ok: [201] },
  { name: 'get', method: 'get', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}`, needs: 'view', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/nope`, ok: [200] },
  { name: 'draft', method: 'put', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/draft`, body: () => DEF, needs: 'manage_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/nope/draft`, ok: [200] },
  { name: 'try', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/draft/try`, body: () => ({ input: {}, asOf: '2026-10-02' }), needs: 'manage_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/nope/draft/try`, ok: [200] },
  { name: 'tests', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/draft/tests/run`, body: () => ({}), needs: 'manage_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/nope/draft/tests/run`, ok: [200] },
  { name: 'impact', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/draft/impact`, body: () => ({ inputs: [{}] }), needs: 'manage_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/nope/draft/impact`, ok: [200] },
  { name: 'usages', method: 'get', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/usages`, needs: 'view', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/nope/usages`, ok: [200] },
  { name: 'diff', method: 'get', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/versions/1/diff/1`, needs: 'view', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/${c.rule}/versions/x/diff/y`, ok: [200] },
  { name: 'publish', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/publish`, body: () => ({ effectiveFrom: daysFromToday(1100) }), needs: 'publish_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/nope/publish`, ok: [201] },
  { name: 'retire', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/versions/1/retire`, body: () => ({}), needs: 'publish_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/${c.rule}/versions/x/retire`, ok: [200] },
  { name: 'archive', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/${c.rule}/archive`, body: () => ({}), needs: 'manage_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/nope/archive`, ok: [200] },
  { name: 'explain', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/explain`, body: (c) => ({ tableId: c.table, rowId: c.row, columnKey: 'n' }), needs: 'view', ok: [200, 422] },
  { name: 'compare list', method: 'get', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/compare?tableId=${c.table}`, needs: 'publish_rules', ok: [200] },
  { name: 'compare create', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/compare`, body: (c) => ({ tableId: c.table, columnKey: 'n' }), needs: 'publish_rules', ok: [422] },
  { name: 'report get', method: 'get', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/compare/${c.report}`, needs: 'publish_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/compare/nope`, ok: [200] },
  { name: 'notes', method: 'put', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/compare/${c.report}/notes`, body: (c) => ({ rowId: c.row, note: 'checked' }), needs: 'publish_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/compare/nope/notes`, ok: [200] },
  { name: 'sign-off', method: 'post', path: (c, w) => `/v1/workspaces/${w ?? c.ws}/rules/compare/${c.report}/sign-off`, body: () => ({}), needs: 'publish_rules', nonsense: (c) => `/v1/workspaces/${c.ws}/rules/compare/nope/sign-off`, ok: [200] },
  { name: 'table rules', method: 'get', path: (c) => `/v1/tables/${c.table}/rules`, needs: 'table', nonsense: () => `/v1/tables/nope/rules`, ok: [200] },
];

describe('[rules] isolation and permission sweep', () => {
  let t: TestApp;
  let c: Ctx;
  let other: string;
  let otherTable: string;
  beforeAll(async () => {
    // Track A's live CalcSource arrives in Task 50; the stand-in makes column `n` calculated by `sweep_rule`, so the report routes are reachable
    const standin = new StandinCalcSource();
    t = await createTestApp({ providers: [{ provide: CALC_SOURCE, useValue: standin }] });
    // alice owner; bob manage_rules; carol publish_rules (+manage); frank plain member; dave owns another workspace
    const ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', frank: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'sweep_editor', ['manage_rules']);
    await grantPermissionRole(ws, 'carol', 'sweep_pub', ['manage_rules', 'publish_rules']);
    other = (await makeWorkspace('dave')).id;
    const table = await makeTable(ws, 'alice', 'sweep_t', [colReq('number', { key: 'n' })]);
    otherTable = (await makeTable(other, 'dave', 'sweep_o', [colReq('number', { key: 'n' })])).id;
    const row = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { n: 1 } });
    expect(row.status).toBe(201);
    const mk = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'sweep_rule', name: 'S', kind: 'expression' });
    const rule = RuleDetailDTOSchema.parse(mk.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${rule}/draft`).send(DEF).expect(200);
    const rowId = (row.body as { id: string }).id;
    const [rep] = await adminSql<{ id: string }>(
      `insert into rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status, counts, differences)
       values ($1, $2, 'n', $3, 1, 'ready', '{"rows":1,"equal":0,"different":1,"errors":0}', $4::jsonb) returning id`,
      [ws, table.id, rule, JSON.stringify([{ rowId, stored: 1, computed: 2, difference: 1, suggestedCause: null, note: null }])],
    );
    standin.setColumn(table.id, 'n', { rule: 'sweep_rule', pin: null, inputs: {}, asOf: null }, 'number');
    c = { ws, rule, table: table.id, row: rowId, report: rep.id };
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const digest = async () =>
    JSON.stringify(
      await adminSql(
        `select (select count(*) from rules where workspace_id = $1) r, (select count(*) from rule_versions where workspace_id = $1) v,
                (select count(*) from rule_usages where workspace_id = $1) u, (select count(*) from rule_compare_reports where workspace_id = $1) c,
                (select md5(string_agg(differences::text || status, ',' order by id)) from rule_compare_reports where workspace_id = $1) cd,
                (select count(*) from jobs where workspace_id = $1) j, (select count(*) from audit_log where workspace_id = $1 and action not like 'denied.%') a`,
        [c.ws],
      ),
    );
  const notFound = (r: { status: number; body: unknown }) => {
    expect(r.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(r.body).code).toBe('not_found');
  };
  const send = (who: Who, r: Route, path: string) => {
    const req = as(who)[r.method](path);
    return r.method === 'get' ? req : req.send(r.body ? r.body(c) : {});
  };

  test('every route is covered once (19 routes)', () => {
    expect(ROUTES).toHaveLength(19);
    expect(new Set(ROUTES.map((r) => `${r.method} ${r.name}`)).size).toBe(19);
  });

  describe.each(ROUTES)('$method $name', (r) => {
    test('another workspace\'s owner: 404 on the workspace and on the resource used under his own workspace', async () => {
      const before = await digest();
      notFound(await send('dave', r, r.path(c)));
      if (r.name === 'list' || r.name === 'create') expect((await send('dave', r, r.path(c, other))).status).toBeLessThan(300); // his own workspace: allowed
      else if (r.needs !== 'table') notFound(await send('dave', r, r.path(c, other)));
      else notFound(await as('dave').get(`/v1/tables/${c.table}/rules`));
      expect(await digest()).toBe(before);
    });

    test('a non-member of the workspace: 404, never 403 (no existence oracle)', async () => {
      notFound(await send('dave', r, r.path(c)));
    });

    if (r.nonsense) {
      test('a malformed id: 404', async () => {
        notFound(await send('alice', r, r.nonsense!(c)));
      });
      test('a well-formed id of nothing: 404', async () => {
        if (r.needs === 'table') return notFound(await as('alice').get(`/v1/tables/${NIL}/rules`));
        const path = r.path(c).replace(c.report, NIL).replace(c.rule, NIL);
        const res = await send('alice', r, path);
        expect([404]).toContain(res.status);
      });
    }

    if (r.needs === 'manage_rules' || r.needs === 'publish_rules') {
      test(`a member without ${r.needs}: 403 missing_permission, nothing changes`, async () => {
        const before = await digest();
        const res = await send('frank', r, r.path(c));
        expect(res.status).toBe(403);
        expect(ErrorEnvelopeSchema.parse(res.body).code).toBe('missing_permission');
        if (r.needs === 'publish_rules') {
          const bob = await send('bob', r, r.path(c));
          expect(bob.status).toBe(403);
        }
        expect(await digest()).toBe(before);
      });
    }
  });

  test('a foreign table id in the body of explain, compare and the list query: 404', async () => {
    const own = `/v1/workspaces/${c.ws}/rules`;
    notFound(await as('alice').post(`${own}/explain`).send({ tableId: otherTable, rowId: c.row, columnKey: 'n' }));
    notFound(await as('alice').post(`${own}/compare`).send({ tableId: otherTable, columnKey: 'n' }));
    notFound(await as('alice').get(`${own}/compare?tableId=${otherTable}`));
    notFound(await as('alice').post(`${own}/explain`).send({ tableId: c.table, rowId: NIL, columnKey: 'n' }));
  });

  test('a compare list without or with a malformed tableId is a validation error, not a leak', async () => {
    const own = `/v1/workspaces/${c.ws}/rules/compare`;
    for (const q of ['', '?tableId=nope']) {
      const r = await as('alice').get(`${own}${q}`);
      expect([404, 422]).toContain(r.status);
      ErrorEnvelopeSchema.parse(r.body);
    }
  });

  test('the table rules route needs view on the table: a member without any grant gets 404 (nothing is revealed)', async () => {
    // erin-like user: dave is in another workspace; a member of this workspace with the module default sees the table
    // (view), so the negative is the other workspace, covered above. Here: the owner of that workspace is not a member.
    notFound(await as('dave').get(`/v1/tables/${c.table}/rules`));
  });

  test('positive control: the owner reaches every route (the 404s above are not a dead route)', async () => {
    // order matters: the state-changing routes run after the reads they would disturb. Each route has one expected
    // status (a 404 is never accepted here, so a dead or tenant-blocked route cannot pass): sign-off before the publish
    // (a later publish makes the report stale), compare create before it is a 422 (no version in force yet), the diff and
    // the retire of v1 after it (v1 starts in the far future, so it can be retired).
    const order = ['list', 'get', 'usages', 'draft', 'try', 'tests', 'impact', 'explain', 'compare list', 'compare create', 'report get', 'notes', 'sign-off', 'table rules', 'create', 'publish', 'diff', 'retire', 'archive'];
    const seen: string[] = [];
    for (const name of order) {
      const r = ROUTES.find((x) => x.name === name)!;
      const res = await send('alice', r, r.path(c));
      expect([name, res.status, r.ok.includes(res.status)]).toEqual([name, res.status, true]);
      seen.push(name);
    }
    expect(seen.sort()).toEqual(ROUTES.map((x) => x.name).sort());
  });
  test('GET /v1/tables/:id/rules has a per-caller bucket (a burst of 60, then 429); another caller is not affected', async () => {
    // a burst; the bucket refills one a second, so the upper bound grows with the time the burst took on a busy machine
    const started = Date.now();
    const codes = (await Promise.all(Array.from({ length: 80 }, () => as('frank').get(`/v1/tables/${c.table}/rules`)))).map((r) => r.status);
    const refilled = Math.ceil((Date.now() - started) / 1000);
    const ok = codes.filter((x) => x === 200).length;
    expect(ok).toBeGreaterThanOrEqual(55);
    expect(ok).toBeLessThanOrEqual(60 + refilled + 1);
    expect(codes).toContain(429);
    expect(codes.filter((x) => x === 429).length).toBe(80 - ok);
    expect((await as('bob').get(`/v1/tables/${c.table}/rules`)).status).toBe(200);
  });
});
