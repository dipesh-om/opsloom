import {
  CompareReportDTOSchema,
  ErrorEnvelopeSchema,
  RuleExplainDTOSchema,
  RuleImpactDTOSchema,
  TableRulesDTOSchema,
  RuleDetailDTOSchema,
  RuleDiffDTOSchema,
  RuleDTOSchema,
  RuleDraftSaveDTOSchema,
  RuleTestsRunDTOSchema,
  RuleTryDTOSchema,
  RuleUsageDTOSchema,
  RuleVersionDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { CALC_SOURCE } from '../../src/modules/rules/calc-source.port';
import { StandinCalcSource } from '../../src/modules/rules/standins/calc-source';
import { adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { daysFromToday } from '../support/dates';

describe('[rules] contracts', () => {
  let t: TestApp;
  let ws: string;
  let ruleId: string;
  const standin = new StandinCalcSource();
  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: CALC_SOURCE, useValue: standin }] });
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST /v1/workspaces/:ws/rules matches RuleDetailDTO', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'contract_rule', name: 'Contract', kind: 'expression', description: 'd' });
    expect(r.status).toBe(201);
    const d = RuleDetailDTOSchema.parse(r.body);
    ruleId = d.rule.id;
    expect(d.rule.description).toBe('d');
  });

  test('GET list and detail match their DTOs', async () => {
    const list = await as('carol').get(`/v1/workspaces/${ws}/rules`);
    expect(z.array(RuleDTOSchema).parse(list.body)).toHaveLength(1);
    const one = await as('carol').get(`/v1/workspaces/${ws}/rules/${ruleId}`);
    RuleDetailDTOSchema.parse(one.body);
  });

  test('PUT draft matches RuleDraftSaveDTO', async () => {
    const r = await as('alice')
      .put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`)
      .send({ inputs: {}, params: {}, body: 7, output: { type: 'number' }, tests: [] });
    expect(r.status).toBe(200);
    RuleDraftSaveDTOSchema.parse(r.body);
  });

  test('try, tests run, publish, usages, diff and retire match their DTOs', async () => {
    const mk = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'contract_pub', name: 'P', kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(mk.body).rule.id;
    const base = `/v1/workspaces/${ws}/rules/${id}`;
    const def = { inputs: {}, params: {}, body: { '+': [3, 4] }, output: { type: 'number' }, tests: [{ name: 'seven', input: {}, expect: 7 }] };
    await as('alice').put(`${base}/draft`).send(def).expect(200);
    RuleTryDTOSchema.parse((await as('alice').post(`${base}/draft/try`).send({ input: {}, asOf: '2026-10-02' })).body);
    RuleTestsRunDTOSchema.parse((await as('alice').post(`${base}/draft/tests/run`).send({})).body);
    const pub = await as('alice').post(`${base}/publish`).send({ effectiveFrom: '2020-01-01' });
    expect(pub.status).toBe(201);
    RuleVersionDTOSchema.parse(pub.body);
    expect(z.array(RuleUsageDTOSchema).parse((await as('alice').get(`${base}/usages`)).body)).toEqual([]);
    await as('alice').put(`${base}/draft`).send({ ...def, body: { '+': [4, 4] }, tests: [{ name: 'eight', input: {}, expect: 8 }] }).expect(200);
    RuleDiffDTOSchema.parse((await as('alice').get(`${base}/versions/1/diff/draft`)).body);
    const far = await as('alice').post(`${base}/publish`).send({ effectiveFrom: daysFromToday(1100) });
    expect(far.status).toBe(201);
    const ret = await as('alice').post(`${base}/versions/2/retire`).send({});
    expect(ret.status).toBe(200);
    RuleVersionDTOSchema.parse(ret.body);
    const bad = await as('alice').post(`${base}/publish`).send({ effectiveFrom: 'nope' });
    expect(bad.status).toBe(422);
    ErrorEnvelopeSchema.parse(bad.body);
  });

  test('impact, explain, compare and table rules match their DTOs (no calculated columns before Task 45)', async () => {
    const mk = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'contract_imp', name: 'I', kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(mk.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send({ inputs: {}, params: {}, body: 1, output: { type: 'number' }, tests: [] }).expect(200);
    const imp = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/draft/impact`).send({ inputs: [{}] });
    expect(imp.status).toBe(200);
    RuleImpactDTOSchema.parse(imp.body);
    const table = await makeTable(ws, 'alice', 'contract_t', [colReq('number', { key: 'n' })]);
    const row = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { n: 1 } });
    expect(row.status).toBe(201);
    const ex = await as('alice').post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: table.id, rowId: (row.body as { id: string }).id, columnKey: 'n' });
    expect(ex.status).toBe(422);
    ErrorEnvelopeSchema.parse(ex.body);
    const tr = await as('alice').get(`/v1/tables/${table.id}/rules`);
    expect(TableRulesDTOSchema.parse(tr.body)).toEqual({ rules: [] });
    const list = await as('alice').get(`/v1/workspaces/${ws}/rules/compare?tableId=${table.id}`);
    expect(z.array(CompareReportDTOSchema).parse(list.body)).toEqual([]);
    for (const r of [
      await as('alice').post(`/v1/workspaces/${ws}/rules/compare`).send({ tableId: table.id, columnKey: 'n' }),
      await as('alice').get(`/v1/workspaces/${ws}/rules/compare/00000000-0000-7000-8000-000000000000`),
      await as('alice').put(`/v1/workspaces/${ws}/rules/compare/00000000-0000-7000-8000-000000000000/notes`).send({ rowId: '00000000-0000-7000-8000-000000000000', note: 'x' }),
      await as('alice').post(`/v1/workspaces/${ws}/rules/compare/00000000-0000-7000-8000-000000000000/sign-off`),
    ]) {
      expect([404, 422]).toContain(r.status);
      ErrorEnvelopeSchema.parse(r.body);
    }
  });

  test('POST archive matches RuleDTO; errors match the envelope', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/archive`);
    expect(r.status).toBe(200);
    RuleDTOSchema.parse(r.body);
    const denied = await as('carol').post(`/v1/workspaces/${ws}/rules`).send({ key: 'nope_rule', name: 'x', kind: 'expression' });
    expect(denied.status).toBe(403);
    ErrorEnvelopeSchema.parse(denied.body);
  });
  test('explain, table rules and the comparison report routes match their DTOs on a calculated column', async () => {
    const mk = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'contract_calc', name: 'C', kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(mk.body).rule.id;
    const def = { inputs: { num: { type: 'number', required: true } }, params: {}, body: { '+': [{ var: 'num' }, 1] }, output: { type: 'number' }, tests: [{ name: 'two', input: { num: 1 }, expect: 2 }] };
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(def).expect(200);
    const pb: { status: number; body: unknown } = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: '2020-01-01' });
    expect(pb.status).toBe(201);
    const table = await makeTable(ws, 'alice', 'contract_calc_t', [colReq('number', { key: 'n' }), colReq('number', { key: 'm' })]);
    standin.setColumn(table.id, 'm', { rule: 'contract_calc', pin: null, inputs: { num: { column: 'n' } }, asOf: null }, 'number');
    const row = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { n: 1, m: 2 } });
    expect(row.status).toBe(201);
    const rowId = (row.body as { id: string }).id;
    const ex = await as('alice').post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: table.id, rowId, columnKey: 'm' });
    expect(ex.status).toBe(200);
    RuleExplainDTOSchema.parse(ex.body);
    const tr = TableRulesDTOSchema.parse((await as('alice').get(`/v1/tables/${table.id}/rules`)).body);
    expect(tr.rules.map((r) => r.key)).toEqual(['contract_calc']);
    const created = await as('alice').post(`/v1/workspaces/${ws}/rules/compare`).send({ tableId: table.id, columnKey: 'm' });
    expect(created.status).toBe(202);
    expect(CompareReportDTOSchema.parse(created.body).status).toBe('building');
    // a finished report with one difference, to read, note and sign off
    const [rep] = await adminSql<{ id: string }>(
      `insert into rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status, counts, differences)
       values ($1, $2, 'm', $3, 1, 'ready', '{"rows":1,"equal":0,"different":1,"errors":0}', $4::jsonb) returning id`,
      [ws, table.id, id, JSON.stringify([{ rowId, stored: 2, computed: 3, difference: 1, suggestedCause: null, note: null }])],
    );
    const base = `/v1/workspaces/${ws}/rules/compare`;
    expect(CompareReportDTOSchema.parse((await as('alice').get(`${base}/${rep.id}`)).body).differences).toHaveLength(1);
    expect(z.array(CompareReportDTOSchema).parse((await as('alice').get(`${base}?tableId=${table.id}`)).body).length).toBeGreaterThan(0);
    const early = await as('alice').post(`${base}/${rep.id}/sign-off`);
    expect(early.status).toBe(409);
    ErrorEnvelopeSchema.parse(early.body);
    const noted = await as('alice').put(`${base}/${rep.id}/notes`).send({ rowId, note: 'rounding on the old system' });
    expect(noted.status).toBe(200);
    expect(CompareReportDTOSchema.parse(noted.body).differences[0].note).toBe('rounding on the old system');
    const signed = await as('alice').post(`${base}/${rep.id}/sign-off`);
    expect(signed.status).toBe(200);
    expect(CompareReportDTOSchema.parse(signed.body).status).toBe('signed_off');
  });
});
