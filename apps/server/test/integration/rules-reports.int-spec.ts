import { CompareReportDTOSchema, RuleDetailDTOSchema, RuleExplainDTOSchema, RuleImpactDTOSchema, TableRulesDTOSchema } from '@wb/types';
import { CALC_SOURCE } from '../../src/modules/rules/calc-source.port';
import { StandinCalcSource } from '../../src/modules/rules/standins/calc-source';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { RulesCompareConsumer } from '../../src/modules/rules/compare.consumer';
import { RULE_REPORT_LIMITS, type RuleReportLimits } from '../../src/modules/rules/report-limits';
import { DbService } from '../../src/db/db.service';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { runMaintenanceJobs } from '../support/jobs';
import { SEED } from '../support/tokens';

const FUEL = (free: number) => ({
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: free }, rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  tests: [{ name: '100 km', input: { visit_km: 100 }, expect: (100 + free) * 5 }],
});
const PAST = '2020-01-01';

describe('[rules] impact, explain, table rules, compare', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let ruleId: string;
  let tableId: string;
  const standin = new StandinCalcSource();
  const rows: string[] = [];

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: CALC_SOURCE, useValue: standin }] });
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', frank: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'rules_editor', ['manage_rules']);
    await grantPermissionRole(ws, 'carol', 'rules_pub', ['publish_rules']);
    other = (await makeWorkspace('dave')).id;

    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'fuel', name: 'fuel', kind: 'expression' });
    ruleId = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(FUEL(15)).expect(200);
    expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: PAST })).status).toBe(201);

    const table = await makeTable(ws, 'alice', 'trips', [colReq('number', { key: 'km' }), colReq('currency', { key: 'fare' })]);
    tableId = table.id;
    standin.setColumn(tableId, 'fare', { rule: 'fuel', pin: null, inputs: { visit_km: { column: 'km' } }, asOf: null }, 'currency');
    // stored fare: right for 100 km (575), off by 25 for 200 km, empty km on the third
    for (const [km, fare] of [[100, 575], [200, 1000], [null, 0]] as const) {
      const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { km, fare } });
      expect(r.status).toBe(201);
      rows.push((r.body as { id: string }).id);
    }
  });
  // the per-caller buckets of the rules routes (the limits themselves are the RateLimit decorator's, tested there)
  beforeEach(() => adminSql(`delete from public.rate_buckets where bucket_key like 'route:rules-%'`));
  afterAll(async () => {
    standin.clear();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const impact = (user: 'alice' | 'bob' | 'carol' | 'dave' | 'frank', body: object, w = ws, id = ruleId) =>
    as(user).post(`/v1/workspaces/${w}/rules/${id}/draft/impact`).send(body);

  test('impact: a changed free allowance moves every row with a km, nothing is written', async () => {
    await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(FUEL(20)).expect(200);
    const before = await adminSql<{ n: string }>(`select count(*) n from row_history where workspace_id = $1`, [ws]);
    const r = await impact('bob', { tableId, columnKey: 'fare' });
    expect(r.status).toBe(200);
    const body = RuleImpactDTOSchema.parse(r.body);
    expect(body.rowsEvaluated).toBe(3);
    expect(body.rowsChanged).toBe(2);
    expect(body.totalChange).toBe(50);
    expect(body.largest).toHaveLength(2);
    const after = await adminSql<{ n: string }>(`select count(*) n from row_history where workspace_id = $1`, [ws]);
    expect(after[0].n).toBe(before[0].n);
    const drafts = await adminSql<{ n: string }>(`select count(*) n from rule_versions where rule_id = $1`, [ruleId]);
    expect(drafts[0].n).toBe('2');
  });

  test('impact on supplied inputs; guards', async () => {
    const r = await impact('bob', { inputs: [{ visit_km: 100 }, { visit_km: 10 }], asOf: '2026-10-02' });
    expect(r.status).toBe(200);
    expect(RuleImpactDTOSchema.parse(r.body).rowsEvaluated).toBe(2);
    expect((await impact('frank', { inputs: [] })).status).toBe(403);
    expect((await impact('dave', { inputs: [] })).status).toBe(404);
    expect((await impact('alice', { inputs: [] }, other)).status).toBe(404);
    expect((await impact('alice', { tableId: '00000000-0000-7000-8000-000000000000', columnKey: 'fare' })).status).toBe(404);
    expect((await impact('alice', { inputs: Array.from({ length: 1001 }, () => ({})) })).status).toBe(422);
    expect((await impact('alice', { inputs: [], extra: 1 })).status).toBe(422);
  });

  test('impact: a required input on a column the caller cannot see is reported once and evaluates as missing', async () => {
    for (const role of ['member', 'rules_editor']) await setColumnLevel(ws, tableId, 'km', role, 'hidden');
    try {
      const r = await impact('bob', { tableId, columnKey: 'fare' });
      expect(r.status).toBe(200);
      const body = RuleImpactDTOSchema.parse(r.body);
      expect(body.errors).toEqual([{ rowId: expect.any(String), index: null, message: 'input visit_km reads a column you cannot see' }]);
      expect(body.rowsChanged).toBe(0);
      expect(JSON.stringify(body)).not.toMatch(/"before":(100|200)\b/);
      // a hidden calculated column answers like any column not calculated by the rule
      for (const role of ['member', 'rules_editor']) await setColumnLevel(ws, tableId, 'fare', role, 'hidden');
      const h = await impact('bob', { tableId, columnKey: 'fare' });
      const n = await impact('bob', { tableId, columnKey: 'km' });
      expect([h.status, n.status]).toEqual([422, 422]);
      expect(h.body).toEqual(n.body);
    } finally {
      for (const role of ['member', 'rules_editor']) {
        await setColumnLevel(ws, tableId, 'km', role, 'edit');
        await setColumnLevel(ws, tableId, 'fare', role, 'edit');
      }
    }
  });

  test('explain: trace, input origins; foreign and hidden are refused', async () => {
    const url = `/v1/workspaces/${ws}/rules/explain`;
    const r = await as('bob').post(url).send({ tableId, rowId: rows[0], columnKey: 'fare' });
    expect(r.status).toBe(200);
    const body = RuleExplainDTOSchema.parse(r.body);
    expect(body.inputs[0]).toMatchObject({ name: 'visit_km', value: 100 });
    expect((await as('dave').post(url).send({ tableId, rowId: rows[0], columnKey: 'fare' })).status).toBe(404);
    expect((await as('alice').post(`/v1/workspaces/${other}/rules/explain`).send({ tableId, rowId: rows[0], columnKey: 'fare' })).status).toBe(404);
    expect((await as('alice').post(url).send({ tableId, rowId: rows[0], columnKey: 'nope' })).status).toBeGreaterThanOrEqual(400);
    expect((await as('alice').post(url).send({ tableId, rowId: 'nope', columnKey: 'fare' })).status).toBe(404);
    expect((await as('alice').post(url).send({ tableId: 'nope', rowId: rows[0], columnKey: 'fare' })).status).toBe(404);
    await setColumnLevel(ws, tableId, 'km', 'member', 'hidden');
    try {
      // the input reads a column frank cannot see: named, never valued; the trace below the top level is withheld
      const h = await as('frank').post(url).send({ tableId, rowId: rows[0], columnKey: 'fare' });
      expect(h.status).toBe(200);
      const hb = RuleExplainDTOSchema.parse(h.body);
      expect(hb.inputs).toEqual([{ name: 'visit_km', hidden: true }]);
      expect(hb.trace.nodes).toEqual([]);
      expect(hb.trace.calls).toEqual([]);
      expect(hb.trace.input).toEqual({});
      expect(hb.matchesStored).toBe(false);
      const text = JSON.stringify(h.body);
      expect(text).not.toContain('"value":100');
      expect(text).not.toContain('"km"');
      // a hidden calculated column itself is 422 hidden_column
      await setColumnLevel(ws, tableId, 'fare', 'member', 'hidden');
      const hc = await as('frank').post(url).send({ tableId, rowId: rows[0], columnKey: 'fare' });
      expect(hc.status).toBe(422);
      expect(hc.body.code).toBe('hidden_column');
    } finally {
      await setColumnLevel(ws, tableId, 'km', 'member', 'edit');
      await setColumnLevel(ws, tableId, 'fare', 'member', 'edit');
    }
  });

  test('GET /v1/tables/:id/rules lists the rules of calculated columns', async () => {
    const r = await as('alice').get(`/v1/tables/${tableId}/rules`);
    expect(r.status).toBe(200);
    expect(TableRulesDTOSchema.parse(r.body).rules.map((x) => x.key)).toEqual(['fuel']);
    expect((await as('dave').get(`/v1/tables/${tableId}/rules`)).status).toBe(404);
    expect((await as('alice').get(`/v1/tables/nope/rules`)).status).toBe(404);
    // a calculated column hidden from the caller contributes nothing
    await setColumnLevel(ws, tableId, 'fare', 'member', 'hidden');
    try {
      const f = await as('frank').get(`/v1/tables/${tableId}/rules`);
      expect(f.status).toBe(200);
      expect(TableRulesDTOSchema.parse(f.body).rules).toEqual([]);
    } finally {
      await setColumnLevel(ws, tableId, 'fare', 'member', 'edit');
    }
  });

  test('compare: build, differences with causes, notes, sign-off', async () => {
    const start = (user: 'alice' | 'bob' | 'carol' | 'dave') => as(user).post(`/v1/workspaces/${ws}/rules/compare`).send({ tableId, columnKey: 'fare' });
    expect((await start('bob')).status).toBe(403);
    expect((await start('dave')).status).toBe(404);
    const histBefore = (await adminSql<{ n: string }>(`select count(*) n from row_history where workspace_id = $1`, [ws]))[0].n;
    const s = await start('carol');
    expect(s.status).toBe(202);
    const id = CompareReportDTOSchema.parse(s.body).id;
    expect((await start('carol')).status).toBe(409);
    await runMaintenanceJobs(t);
    const g = await as('carol').get(`/v1/workspaces/${ws}/rules/compare/${id}`);
    expect(g.status).toBe(200);
    const rep = CompareReportDTOSchema.parse(g.body);
    expect(rep.status).toBe('ready');
    expect(rep.counts).toMatchObject({ rows: 3, equal: 1, different: 1, errors: 1 });
    expect(rep.differences.map((d) => d.rowId).sort()).toEqual([rows[1], rows[2]].sort());
    const sign = () => as('carol').post(`/v1/workspaces/${ws}/rules/compare/${id}/sign-off`);
    expect((await sign()).status).toBe(409);
    for (const d of rep.differences) {
      const n = await as('carol').put(`/v1/workspaces/${ws}/rules/compare/${id}/notes`).send({ rowId: d.rowId, note: 'known' });
      expect(n.status).toBe(200);
    }
    expect((await as('carol').put(`/v1/workspaces/${ws}/rules/compare/${id}/notes`).send({ rowId: rows[0], note: 'x' })).status).toBe(404);
    expect((await as('carol').put(`/v1/workspaces/${ws}/rules/compare/${id}/notes`).send({ rowId: rows[1], note: '  ' })).status).toBe(422);
    const ok = await sign();
    expect(ok.status).toBe(200);
    expect(CompareReportDTOSchema.parse(ok.body).status).toBe('signed_off');
    expect((await sign()).status).toBe(409);
    const list = await as('carol').get(`/v1/workspaces/${ws}/rules/compare?tableId=${tableId}`);
    expect(list.status).toBe(200);
    expect((list.body as unknown[]).length).toBe(1);
    expect((await as('dave').get(`/v1/workspaces/${ws}/rules/compare/${id}`)).status).toBe(404);
    const audit = await adminSql<{ n: string }>(`select count(*) n from audit_log where workspace_id = $1 and action = 'compare.signed_off'`, [ws]);
    expect(audit[0].n).toBe('1');
    const hist = await adminSql<{ n: string }>(`select count(*) n from row_history where workspace_id = $1`, [ws]);
    expect(hist[0].n).toBe(histBefore);
    // non-UUID and foreign report ids are 404 on every report route
    for (const [w, rid, user] of [[ws, 'nope', 'carol'], [other, id, 'dave']] as const) {
      expect((await as(user).get(`/v1/workspaces/${w}/rules/compare/${rid}`)).status).toBe(404);
      expect((await as(user).put(`/v1/workspaces/${w}/rules/compare/${rid}/notes`).send({ rowId: rows[1], note: 'x' })).status).toBe(404);
      expect((await as(user).post(`/v1/workspaces/${w}/rules/compare/${rid}/sign-off`)).status).toBe(404);
    }
    expect((await as('carol').get(`/v1/workspaces/${ws}/rules/compare?tableId=nope`)).status).toBe(404);
  });

  test('compare four-eyes (hardening 4): with publisherMustDiffer the signer is not whoever started the report; notes by the starter stay allowed', async () => {
    const rep = `/v1/workspaces/${ws}/rules/compare`;
    await adminSql(`update workspaces set settings = jsonb_set(coalesce(settings, '{}'), '{rules}', '{"publisherMustDiffer": true}') where id = $1`, [ws]);
    try {
      const s = await as('carol').post(rep).send({ tableId, columnKey: 'fare' });
      expect(s.status).toBe(202);
      const id = CompareReportDTOSchema.parse(s.body).id;
      const starter = await adminSql<{ created_by: string }>(`select created_by from rule_compare_reports where id = $1`, [id]);
      expect(starter[0].created_by).toBe(SEED.users.carol);
      await runMaintenanceJobs(t);
      const g = CompareReportDTOSchema.parse((await as('carol').get(`${rep}/${id}`)).body);
      for (const d of g.differences) expect((await as('carol').put(`${rep}/${id}/notes`).send({ rowId: d.rowId, note: 'known' })).status).toBe(200);
      const refused = await as('carol').post(`${rep}/${id}/sign-off`);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('four_eyes');
      expect((await adminSql<{ status: string }>(`select status from rule_compare_reports where id = $1`, [id]))[0].status).toBe('ready');
      expect(await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'compare.signed_off' and data->>'reportId' = $2`, [ws, id])).toHaveLength(0);
      expect((await as('carol').put(`${rep}/${id}/notes`).send({ rowId: g.differences[0].rowId, note: 'still allowed' })).status).toBe(200);
      const ok = await as('alice').post(`${rep}/${id}/sign-off`);
      expect(ok.status).toBe(200);
      expect(CompareReportDTOSchema.parse(ok.body).signedOffBy).toBe(SEED.users.alice);
      // the starter cannot be rewritten to the signer
      await expect(adminSql(`update rule_compare_reports set created_by = $2 where id = $1`, [id, SEED.users.alice])).rejects.toThrow(/creator_locked/);
    } finally {
      await adminSql(`update workspaces set settings = settings - 'rules' where id = $1`, [ws]);
    }
  });

  describe('bounds (limits shrunk through RULE_REPORT_LIMITS)', () => {
    let limits: RuleReportLimits;
    let saved: RuleReportLimits;
    beforeAll(() => {
      limits = t.app.get<symbol, RuleReportLimits>(RULE_REPORT_LIMITS, { strict: false });
      saved = { ...limits };
    });
    afterEach(() => Object.assign(limits, saved));

    test('impact: more rows than the cap are sampled; the time budget samples too', async () => {
      Object.assign(limits, { impactMaxRows: 2, impactPage: 1 });
      const r = RuleImpactDTOSchema.parse((await impact('bob', { tableId, columnKey: 'fare' })).body);
      expect(r).toMatchObject({ sampled: true, rowsEvaluated: 2 });
      Object.assign(limits, { impactMaxRows: 3, impactPage: 2 });
      expect(RuleImpactDTOSchema.parse((await impact('bob', { tableId, columnKey: 'fare' })).body)).toMatchObject({ sampled: false, rowsEvaluated: 3 });
      Object.assign(limits, saved, { impactBudgetMs: -1 });
      expect(RuleImpactDTOSchema.parse((await impact('bob', { tableId, columnKey: 'fare' })).body)).toMatchObject({ sampled: true, rowsEvaluated: 0 });
      expect(RuleImpactDTOSchema.parse((await impact('bob', { inputs: [{ visit_km: 1 }] })).body)).toMatchObject({ sampled: true, rowsEvaluated: 0 });
    });

    test('compare: a table over the row cap fails the report; an overflowing report cannot be signed off', async () => {
      const start = () => as('carol').post(`/v1/workspaces/${ws}/rules/compare`).send({ tableId, columnKey: 'fare' });
      Object.assign(limits, { compareMaxRows: 2, comparePage: 1 });
      const a = CompareReportDTOSchema.parse((await start()).body).id;
      await runMaintenanceJobs(t);
      const ra = CompareReportDTOSchema.parse((await as('carol').get(`/v1/workspaces/${ws}/rules/compare/${a}`)).body);
      expect(ra.status).toBe('failed');
      expect((await as('carol').put(`/v1/workspaces/${ws}/rules/compare/${a}/notes`).send({ rowId: rows[1], note: 'x' })).status).toBe(409);

      Object.assign(limits, saved, { compareMaxDiffs: 1, comparePage: 2 });
      const b = CompareReportDTOSchema.parse((await start()).body).id;
      await runMaintenanceJobs(t);
      const rb = CompareReportDTOSchema.parse((await as('carol').get(`/v1/workspaces/${ws}/rules/compare/${b}`)).body);
      expect(rb.status).toBe('ready');
      expect(rb.counts).toMatchObject({ rows: 3, different: 1, errors: 1 });
      expect(rb.differences).toHaveLength(1);
      await as('carol').put(`/v1/workspaces/${ws}/rules/compare/${b}/notes`).send({ rowId: rb.differences[0].rowId, note: 'x'.repeat(2000) }).expect(200);
      expect((await as('carol').put(`/v1/workspaces/${ws}/rules/compare/${b}/notes`).send({ rowId: rb.differences[0].rowId, note: 'x'.repeat(2001) })).status).toBe(422);
      const s = await as('carol').post(`/v1/workspaces/${ws}/rules/compare/${b}/sign-off`);
      expect(s.status).toBe(409);
      expect(s.body.details).toMatchObject({ reason: 'invalid_state', unlisted: 1 });
    });
  });

  test('compare: one building report per column; one lost for over an hour does not block; a dead job fails it', async () => {
    const start = () => as('carol').post(`/v1/workspaces/${ws}/rules/compare`).send({ tableId, columnKey: 'fare' });
    const a = CompareReportDTOSchema.parse((await start()).body).id;
    const again = await start();
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({ reportId: a });
    await adminSql(`update rule_compare_reports set created_at = now() - interval '2 hours' where id = $1`, [a]);
    const b = await start();
    expect(b.status).toBe(202);
    const bid = CompareReportDTOSchema.parse(b.body).id;
    // dead-lettering marks a report that is still building as failed (and leaves a finished one alone)
    const consumer = t.app.get(RulesCompareConsumer, { strict: false });
    const db = t.app.get(DbService, { strict: false });
    const msg = (reportId: string) => ({ workspaceId: ws, kind: 'rules_compare', jobId: reportId, idempotencyKey: `x:${reportId}`, depth: 0, rootRunId: null, payload: { reportId } });
    await db.withWorker(ws, 'test-dead', (tx) => consumer.onDead(msg(a), 'boom', { tx } as never));
    const [ra] = await adminSql<{ status: string }>(`select status from rule_compare_reports where id = $1`, [a]);
    expect(ra.status).toBe('failed');
    await runMaintenanceJobs(t);
    await db.withWorker(ws, 'test-dead', (tx) => consumer.onDead(msg(bid), 'boom', { tx } as never));
    const [rb] = await adminSql<{ status: string }>(`select status from rule_compare_reports where id = $1`, [bid]);
    expect(rb.status).toBe('ready');
    // a repeat delivery of a finished report changes nothing
    const before = await adminSql<{ differences: unknown }>(`select differences from rule_compare_reports where id = $1`, [bid]);
    await db.withWorker(ws, 'test-repeat', (tx) => consumer.handle(msg(bid), { tx } as never));
    expect(await adminSql(`select differences from rule_compare_reports where id = $1`, [bid])).toEqual(before);
  });

  test('compare: access is the whole table: row scope 403; an input mapped by name to a hidden column 422; the list hides such reports', async () => {
    const t2 = await makeTable(ws, 'alice', 'trips2', [colReq('number', { key: 'visit_km' }), colReq('currency', { key: 'fare2' })]);
    // no explicit mapping: the rule's input visit_km reads the column of that name
    standin.setColumn(t2.id, 'fare2', { rule: 'fuel', pin: null, inputs: {}, asOf: null }, 'currency');
    await as('alice').post(`/v1/tables/${t2.id}/rows`).send({ values: { visit_km: 100, fare2: 1 } }).expect(201);
    const start = () => as('carol').post(`/v1/workspaces/${ws}/rules/compare`).send({ tableId: t2.id, columnKey: 'fare2' });
    const ok = await start();
    expect(ok.status).toBe(202);
    const id = CompareReportDTOSchema.parse(ok.body).id;
    await runMaintenanceJobs(t);
    const list = () => as('carol').get(`/v1/workspaces/${ws}/rules/compare?tableId=${t2.id}`);
    expect(((await list()).body as unknown[]).length).toBe(1);

    for (const role of ['member', 'rules_pub']) await setColumnLevel(ws, t2.id, 'visit_km', role, 'hidden');
    try {
      const h = await start();
      expect(h.status).toBe(422);
      expect(h.body.code).toBe('hidden_column');
      expect(JSON.stringify(h.body)).not.toContain('visit_km');
      const g = await as('carol').get(`/v1/workspaces/${ws}/rules/compare/${id}`);
      expect(g.status).toBe(422);
      expect(JSON.stringify(g.body)).not.toContain('"computed"');
      expect((await as('carol').put(`/v1/workspaces/${ws}/rules/compare/${id}/notes`).send({ rowId: id, note: 'x' })).status).toBe(422);
      expect((await as('carol').post(`/v1/workspaces/${ws}/rules/compare/${id}/sign-off`)).status).toBe(422);
      const l = await list();
      expect(l.status).toBe(200);
      expect(l.body).toEqual([]);
    } finally {
      for (const role of ['member', 'rules_pub']) await setColumnLevel(ws, t2.id, 'visit_km', role, 'edit');
    }

    await setGrant(ws, t2.id, 'member', ['view', 'edit', 'create'], { view: { '>': [{ var: 'row.visit_km' }, 0] } });
    await setGrant(ws, t2.id, 'rules_pub', ['view', 'edit', 'create'], { view: { '>': [{ var: 'row.visit_km' }, 0] } });
    try {
      for (const r of [await start(), await as('carol').get(`/v1/workspaces/${ws}/rules/compare/${id}`), await list()]) {
        expect(r.status).toBe(403);
        expect(r.body.details).toMatchObject({ reason: 'row_scope' });
      }
    } finally {
      await adminSql(`delete from public.table_access where workspace_id = $1 and table_id = $2`, [ws, t2.id]);
    }
  });

  test('compare: a report cannot be signed off once a newer version of the rule is published', async () => {
    const s = await as('carol').post(`/v1/workspaces/${ws}/rules/compare`).send({ tableId, columnKey: 'fare' });
    expect(s.status).toBe(202);
    const id = CompareReportDTOSchema.parse(s.body).id;
    await runMaintenanceJobs(t);
    const rep = CompareReportDTOSchema.parse((await as('carol').get(`/v1/workspaces/${ws}/rules/compare/${id}`)).body);
    for (const d of rep.differences) await as('carol').put(`/v1/workspaces/${ws}/rules/compare/${id}/notes`).send({ rowId: d.rowId, note: 'known' }).expect(200);
    const today = new Date().toISOString().slice(0, 10);
    expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: today })).status).toBe(201);
    const sign = await as('carol').post(`/v1/workspaces/${ws}/rules/compare/${id}/sign-off`);
    expect(sign.status).toBe(409);
    expect(sign.body.details).toMatchObject({ reason: 'stale' });
  });
});
