import { RuleDetailDTOSchema } from '@wb/types';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { FunctionPool } from '../../src/modules/functions/pool';
import { CalcStepBinding } from '../../src/modules/rows/ports';
import { RowEvents } from '../../src/modules/rows/row-events';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { CalcBackfillProducer } from '../../src/modules/tables/ddl/calc-backfill.consumer';
import { PlatformError } from '../../src/common/errors';
import { CalcBackfillConsumer } from '../../src/modules/tables/ddl/calc-backfill.consumer';
import { CalcStep } from '../../src/modules/tables/calc/calc-step';
import { AccessService } from '../../src/modules/access/access.service';
import { CALC_SOURCE } from '../../src/modules/rules/calc-source.port';
import { StandinCalcSource } from '../../src/modules/rules/standins/calc-source';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { failCalcStepFor, runMaintenanceJobs } from '../support/jobs';
import { columnPhysicalOf, dataSchemaOf, physicalOf, relOf } from '../support/physical';

const PAST = '2020-01-01';
const INC = (type: string) => ({
  inputs: { val: { type, required: true } },
  params: {},
  body: { '+': [{ var: 'val' }, 1] },
  output: { type },
  tests: [{ name: 'one', input: { val: 1 }, expect: 2 }],
});
const AS_TEXT = {
  inputs: { val: { type: 'text', required: true } },
  params: {},
  body: { var: 'val' },
  output: { type: 'text' },
  tests: [{ name: 'same', input: { val: 'a' }, expect: 'a' }],
};
const OK_CHECK = {
  inputs: { val: { type: 'number', required: true } },
  params: {},
  body: { '>': [{ var: 'val' }, 0] },
  output: { type: 'boolean' },
  tests: [{ name: 'one', input: { val: 1 }, expect: true }],
};

describe('[tables] calculated columns and row checks (Track R Task 46)', () => {
  let t: TestApp;
  let ws: string;
  const backfills: { workspaceId: string; tableId: string; columnId: string; firstFill?: boolean }[] = [];
  const port = {
    failNext: false,
    enqueue: async (_tx: unknown, job: { workspaceId: string; tableId: string; columnId: string }) => {
      if (port.failNext) throw new Error('enqueue failed');
      backfills.push(job);
    },
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: CalcBackfillProducer, useValue: port }] });
    ws = (await makeWorkspace('alice')).id;
    await publishRule('inc', INC('number'));
    await publishRule('tax', INC('currency'));
    await publishRule('positive', OK_CHECK);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function publishRule(key: string, body: object, from = PAST): Promise<string> {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
    expect(c.status).toBe(201);
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: from });
    expect({ status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ status: 201, body: null });
    return id;
  }
  const calc = (rule: string, inputs: Record<string, { column: string }>) => ({ rule, pin: null, inputs, asOf: null });
  const patchCalc = (columnId: string, spec: object | null) => as('alice').patch(`/v1/columns/${columnId}`).send({ calc: spec });
  const hasRuleIssues = async (tableId: string): Promise<boolean> =>
    (
      await adminSql<{ n: string }>(
        `select count(*) n from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = '_rule_issues'`,
        [dataSchemaOf(ws), await physicalOf(adminSql, tableId)],
      )
    )[0].n === '1';
  const usages = async (kind: string, id: string) =>
    adminSql<{ rule_id: string; consumer_path: string }>(`select rule_id, consumer_path from rule_usages where workspace_id = $1 and consumer_kind = $2 and consumer_id = $3`, [ws, kind, id]);
  const col = (table: { columns: { key: string; id: string }[] }, key: string) => table.columns.find((c) => c.key === key)!;

  test('a loop a <- b <- a is 422 invalid_calc', async () => {
    const table = await makeTable(ws, 'alice', 'loops', [colReq('number', { key: 'a' }), colReq('number', { key: 'b' })]);
    const ok = await patchCalc(col(table, 'b').id, calc('inc', { val: { column: 'a' } }));
    expect(ok.status).toBe(200);
    const loop = await patchCalc(col(table, 'a').id, calc('inc', { val: { column: 'b' } }));
    expect(loop.status).toBe(422);
    expect(loop.body).toMatchObject({ code: 'invalid_calc', details: { problems: [{ code: 'calc_loop' }] } });
    const stored = await adminSql<{ calc: unknown }>(`select calc from data_columns where id = $1`, [col(table, 'a').id]);
    expect(stored[0].calc).toBeNull();
  });

  test('a text column fed into a currency input is 422 invalid_calc', async () => {
    const table = await makeTable(ws, 'alice', 'types', [colReq('text', { key: 'note' }), colReq('currency', { key: 'total' })]);
    const r = await patchCalc(col(table, 'total').id, calc('tax', { val: { column: 'note' } }));
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_calc', details: { problems: [{ code: 'type_mismatch', path: '/calc/inputs/val' }] } });
  });

  test('the first calc adds _rule_issues once, records its usage and is ready on an empty table', async () => {
    const table = await makeTable(ws, 'alice', 'first', [colReq('number', { key: 'km' }), colReq('number', { key: 'next' })]);
    expect(await hasRuleIssues(table.id)).toBe(false);
    const r = await patchCalc(col(table, 'next').id, calc('inc', { val: { column: 'km' } }));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ calcStatus: 'ready', calc: { rule: 'inc' } });
    expect(await hasRuleIssues(table.id)).toBe(true);
    expect(await usages('column', col(table, 'next').id)).toHaveLength(1);
    // a second calc and a replaced calc work with the column already there
    expect((await patchCalc(col(table, 'next').id, calc('inc', { val: { column: 'km' } }))).status).toBe(200);
    expect(await usages('column', col(table, 'next').id)).toHaveLength(1);
    // clearing the calc clears its usages
    expect((await patchCalc(col(table, 'next').id, null)).status).toBe(200);
    expect(await usages('column', col(table, 'next').id)).toHaveLength(0);
  });

  test('a new calc column on a table with rows is computing and asks for a backfill', async () => {
    const table = await makeTable(ws, 'alice', 'filled', [colReq('number', { key: 'km' })]);
    await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { km: 5 } }).expect(201);
    backfills.length = 0;
    const r = await as('alice').post(`/v1/tables/${table.id}/columns`).send(colReq('number', { key: 'plus', calc: calc('inc', { val: { column: 'km' } }) }));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ calcStatus: 'computing', calc: { rule: 'inc' } });
    expect(backfills).toEqual([{ workspaceId: ws, tableId: table.id, columnId: (r.body as { id: string }).id, firstFill: true }]); // a newly calculated column: its empty cells are first fills
    expect(await hasRuleIssues(table.id)).toBe(true);
    // on an empty table the same column is ready and enqueues nothing
    const empty = await makeTable(ws, 'alice', 'emptyt', [colReq('number', { key: 'km' })]);
    backfills.length = 0;
    const e = await as('alice').post(`/v1/tables/${empty.id}/columns`).send(colReq('number', { key: 'plus', calc: calc('inc', { val: { column: 'km' } }) }));
    expect(e.body).toMatchObject({ calcStatus: 'ready' });
    expect(backfills).toEqual([]);
  });

  test('an invalid calc on a new column leaves no column behind', async () => {
    const table = await makeTable(ws, 'alice', 'newbad', [colReq('text', { key: 'note' })]);
    const r = await as('alice').post(`/v1/tables/${table.id}/columns`).send(colReq('currency', { key: 'total', calc: calc('tax', { val: { column: 'note' } }) }));
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_calc' });
    const live = await adminSql<{ n: string }>(`select count(*) n from data_columns where table_id = $1 and key = 'total' and deleted_at is null`, [table.id]);
    expect(live[0].n).toBe('0');
  });

  test('the usage row is written in the saving transaction: a failing save rolls it back', async () => {
    const table = await makeTable(ws, 'alice', 'atomic', [colReq('number', { key: 'km' }), colReq('number', { key: 'next' })]);
    await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { km: 1 } }).expect(201);
    port.failNext = true;
    try {
      const r = await patchCalc(col(table, 'next').id, calc('inc', { val: { column: 'km' } }));
      expect(r.status).toBeGreaterThanOrEqual(500);
    } finally {
      port.failNext = false;
    }
    expect(await usages('column', col(table, 'next').id)).toHaveLength(0);
    const stored = await adminSql<{ calc: unknown; calc_status: string | null }>(`select calc, calc_status from data_columns where id = $1`, [col(table, 'next').id]);
    expect(stored[0]).toEqual({ calc: null, calc_status: null });
    expect(await hasRuleIssues(table.id)).toBe(false);
  });

  test('row checks: saved with their usage, _rule_issues added; a non-boolean check is 422', async () => {
    const table = await makeTable(ws, 'alice', 'checked', [colReq('number', { key: 'val' })]);
    const check = { key: 'v_positive', label: 'v is positive', rule: 'positive', severity: 'block', message: 'v must be above 0', columns: ['val'] };
    const bad = await as('alice').patch(`/v1/tables/${table.id}`).send({ checks: [{ ...check, rule: 'inc' }] });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ code: 'invalid_calc', details: { problems: [{ code: 'type_mismatch' }] } });
    expect(await hasRuleIssues(table.id)).toBe(false);
    const r = await as('alice').patch(`/v1/tables/${table.id}`).send({ checks: [check] });
    expect(r.status).toBe(200);
    expect((r.body as { checks: unknown[] }).checks).toHaveLength(1);
    expect(await hasRuleIssues(table.id)).toBe(true);
    expect(await usages('row_check', table.id)).toHaveLength(1);
    expect((await as('alice').patch(`/v1/tables/${table.id}`).send({ checks: [] })).status).toBe(200);
    expect(await usages('row_check', table.id)).toHaveLength(0);
  });

  test('publishing a breaking version is refused while a calculated column follows the rule', async () => {
    const table = await makeTable(ws, 'alice', 'follows', [colReq('currency', { key: 'price' }), colReq('currency', { key: 'gross' })]);
    expect((await patchCalc(col(table, 'gross').id, calc('tax', { val: { column: 'price' } }))).status).toBe(200);
    const rules = await adminSql<{ id: string }>(`select id from rules where workspace_id = $1 and key = 'tax'`, [ws]);
    const id = rules[0].id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(AS_TEXT).expect(200);
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: new Date().toISOString().slice(0, 10) });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'rule_callers_break', details: { callers: [{ kind: 'column', id: col(table, 'gross').id }] } });
  });

  describe('review fixes', () => {
    const usedBy = (body: unknown) => (body as { details: { usedBy: { kind: string; id: string }[] } }).details.usedBy;

    test('deleting a column a calc reads (mapping, same-name auto-map, asOf, calc-on-calc) or a check names is 409 column_in_use', async () => {
      const table = await makeTable(ws, 'alice', 'inuse', [
        colReq('number', { key: 'km' }),
        colReq('number', { key: 'val' }),
        colReq('date', { key: 'day' }),
        colReq('number', { key: 'out1' }),
        colReq('number', { key: 'out2' }),
        colReq('number', { key: 'out3' }),
        colReq('number', { key: 'nm' }),
      ]);
      expect((await patchCalc(col(table, 'out1').id, calc('inc', { val: { column: 'km' } }))).status).toBe(200);
      expect((await patchCalc(col(table, 'out2').id, { rule: 'inc', pin: null, inputs: {}, asOf: { column: 'day' } })).status).toBe(200); // auto-maps val
      expect((await patchCalc(col(table, 'out3').id, calc('inc', { val: { column: 'out1' } }))).status).toBe(200);
      const byMapping = await as('alice').delete(`/v1/columns/${col(table, 'km').id}`);
      expect(byMapping.status).toBe(409);
      expect(usedBy(byMapping.body)).toEqual([{ kind: 'calc', id: col(table, 'out1').id, name: expect.any(String) }]);
      expect((await as('alice').delete(`/v1/columns/${col(table, 'val').id}`)).status).toBe(409);
      expect((await as('alice').delete(`/v1/columns/${col(table, 'day').id}`)).status).toBe(409);
      expect((await as('alice').delete(`/v1/columns/${col(table, 'out1').id}`)).status).toBe(409);
      const check = { key: 'nm_positive', label: 'n', rule: 'positive', severity: 'block', message: 'm', columns: ['km'], inputs: { val: { column: 'nm' } } };
      await as('alice').patch(`/v1/tables/${table.id}`).send({ checks: [check] }).expect(200);
      const viaCheck = await as('alice').delete(`/v1/columns/${col(table, 'nm').id}`);
      expect(viaCheck.status).toBe(409);
      expect(usedBy(viaCheck.body).map((u) => u.kind)).toContain('row_check');
      // an unused column still deletes
      expect((await as('alice').delete(`/v1/columns/${col(table, 'out3').id}`)).status).toBe(204);
    });

    test('changing the type of a column a calc reads, or of the calc column itself, is refused when it breaks the calc', async () => {
      const table = await makeTable(ws, 'alice', 'retype', [colReq('number', { key: 'km' }), colReq('number', { key: 'next' }), colReq('number', { key: 'plain' })]);
      expect((await patchCalc(col(table, 'next').id, calc('inc', { val: { column: 'km' } }))).status).toBe(200);
      const r = await as('alice').post(`/v1/columns/${col(table, 'km').id}/change-type`).send({ type: 'text', dryRun: false });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_calc' });
      const self = await as('alice').post(`/v1/columns/${col(table, 'next').id}/change-type`).send({ type: 'text', dryRun: false });
      expect(self.status).toBe(422);
      expect(self.body).toMatchObject({ code: 'invalid_calc' });
      // a column nobody reads still changes
      expect((await as('alice').post(`/v1/columns/${col(table, 'plain').id}/change-type`).send({ type: 'text', dryRun: false })).status).toBe(200);
    });

    test('required and unique are refused on a calculated column', async () => {
      const table = await makeTable(ws, 'alice', 'constraints', [colReq('number', { key: 'km' }), colReq('number', { key: 'next' })]);
      expect((await patchCalc(col(table, 'next').id, calc('inc', { val: { column: 'km' } }))).status).toBe(200);
      for (const path of ['required', 'unique']) {
        const r = await as('alice').put(`/v1/columns/${col(table, 'next').id}/${path}`).send({ value: true });
        expect({ path, status: r.status }).toEqual({ path, status: 422 });
        expect(r.body).toMatchObject({ code: 'invalid_calc' });
      }
    });

    test('a calc on a member column is refused', async () => {
      const table = await makeTable(ws, 'alice', 'member', [colReq('number', { key: 'km' }), colReq('member', { key: 'who' })]);
      const r = await patchCalc(col(table, 'who').id, calc('inc', { val: { column: 'km' } }));
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_calc', details: { problems: [{ code: 'column_type' }] } });
    });

    test('publishing a breaking version is refused while an inline expression calc follows the rule', async () => {
      await publishRule('tax_inline', INC('currency'));
      const table = await makeTable(ws, 'alice', 'inline', [colReq('currency', { key: 'price' }), colReq('currency', { key: 'gross' })]);
      const spec = { expression: { rule: ['tax_inline', { val: { var: 'price' } }] }, pin: null, inputs: { price: { column: 'price' } }, asOf: null };
      expect((await patchCalc(col(table, 'gross').id, spec)).status).toBe(200);
      const id = (await adminSql<{ id: string }>(`select id from rules where workspace_id = $1 and key = 'tax_inline'`, [ws]))[0].id;
      await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(AS_TEXT).expect(200);
      const r = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: new Date().toISOString().slice(0, 10) });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'rule_callers_break', details: { callers: [{ kind: 'column', id: col(table, 'gross').id }] } });
      const path = (r.body as { details: { callers: { path: string }[] } }).details.callers[0].path;
      expect(path).toMatch(/^\/calc\/expression/);
    });

    test('saving the same calc again changes nothing: no backfill, no audit, status kept', async () => {
      const table = await makeTable(ws, 'alice', 'noop', [colReq('number', { key: 'km' }), colReq('number', { key: 'next' })]);
      await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { km: 1 } }).expect(201);
      const spec = calc('inc', { val: { column: 'km' } });
      expect((await patchCalc(col(table, 'next').id, spec)).status).toBe(200);
      await adminSql(`update data_columns set calc_status = 'ready' where id = $1`, [col(table, 'next').id]);
      backfills.length = 0;
      const audits = async () => (await adminSql<{ n: string }>(`select count(*) n from audit_log where workspace_id = $1 and action = 'column.set_calc' and target_id = $2`, [ws, col(table, 'next').id]))[0].n;
      const before = await audits();
      const r = await patchCalc(col(table, 'next').id, { asOf: null, inputs: { val: { column: 'km' } }, pin: null, rule: 'inc' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ calcStatus: 'ready' });
      expect(backfills).toEqual([]);
      expect(await audits()).toBe(before);
    });

    test('a retype checks only NEW problems: a pre-existing unrelated problem does not block it', async () => {
      await publishRule('astext', AS_TEXT);
      const table = await makeTable(ws, 'alice', 'preexist', [colReq('text', { key: 'km' }), colReq('text', { key: 'next' })]);
      expect((await patchCalc(col(table, 'next').id, calc('astext', { val: { column: 'km' } }))).status).toBe(200);
      // an unrelated problem the calc already has: its asOf column is gone
      await adminSql(`update data_columns set calc = $2::jsonb where id = $1`, [col(table, 'next').id, JSON.stringify({ rule: 'astext', pin: null, inputs: { val: { column: 'km' } }, asOf: { column: 'ghost' } })]);
      const ok = await as('alice').post(`/v1/columns/${col(table, 'km').id}/change-type`).send({ type: 'long_text', dryRun: false });
      expect({ status: ok.status, body: ok.status === 200 ? null : ok.body }).toEqual({ status: 200, body: null });
    });

    test('a dry-run retype that breaks a calc is ok:false (not 422); the real one is 422', async () => {
      const table = await makeTable(ws, 'alice', 'dry', [colReq('number', { key: 'km' }), colReq('number', { key: 'next' })]);
      expect((await patchCalc(col(table, 'next').id, calc('inc', { val: { column: 'km' } }))).status).toBe(200);
      const dry = await as('alice').post(`/v1/columns/${col(table, 'km').id}/change-type`).send({ type: 'text', dryRun: true });
      expect(dry.status).toBe(200);
      expect(dry.body).toMatchObject({ ok: false, failures: [] });
      expect((dry.body as { warnings: string[] }).warnings.some((w) => w.startsWith('invalid_calc'))).toBe(true);
      expect((await as('alice').post(`/v1/columns/${col(table, 'km').id}/change-type`).send({ type: 'text', dryRun: false })).status).toBe(422);
    });

    test('retyping a column a row check reads is refused', async () => {
      const table = await makeTable(ws, 'alice', 'retypecheck', [colReq('number', { key: 'km' })]);
      const check = { key: 'km_positive', label: 'km', rule: 'positive', severity: 'block', message: 'm', columns: ['km'], inputs: { val: { column: 'km' } } };
      await as('alice').patch(`/v1/tables/${table.id}`).send({ checks: [check] }).expect(200);
      const r = await as('alice').post(`/v1/columns/${col(table, 'km').id}/change-type`).send({ type: 'text', dryRun: false });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_calc' });
    });

    test('a column mapped only as a const input, not by name, can be deleted; an auto-mapped one says so', async () => {
      const table = await makeTable(ws, 'alice', 'constmap', [colReq('number', { key: 'val' }), colReq('number', { key: 'next' }), colReq('number', { key: 'other' }), colReq('number', { key: 'next2' })]);
      expect((await patchCalc(col(table, 'next').id, calc('inc', { val: { const: 1 } } as never))).status).toBe(200);
      expect((await as('alice').delete(`/v1/columns/${col(table, 'other').id}`)).status).toBe(204);
      // next2 maps `val` by name only
      expect((await patchCalc(col(table, 'next2').id, { rule: 'inc', pin: null, inputs: {}, asOf: null })).status).toBe(200);
      const r = await as('alice').delete(`/v1/columns/${col(table, 'val').id}`);
      expect(r.status).toBe(409);
      expect(usedBy(r.body)).toEqual([{ kind: 'calc', id: col(table, 'next2').id, name: expect.stringContaining('auto-mapped by name') }]);
    });

    test('re-saving a changed spec reaches the save (backfill, audit); the same spec on a failed column retries it (on a computing one it joins the running chain)', async () => {
      const table = await makeTable(ws, 'alice', 'resave', [colReq('number', { key: 'km' }), colReq('number', { key: 'km2' }), colReq('number', { key: 'next' })]);
      await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { km: 1, km2: 2 } }).expect(201);
      const id = col(table, 'next').id;
      expect((await patchCalc(id, calc('inc', { val: { column: 'km' } }))).status).toBe(200);
      backfills.length = 0;
      expect((await patchCalc(id, calc('inc', { val: { column: 'km2' } }))).status).toBe(200);
      expect(backfills).toHaveLength(1);
      expect(backfills[0]!.firstFill).toBe(false); // a changed calc is never a first fill (M1)
      for (const status of ['failed']) {
        await adminSql(`update data_columns set calc_status = $2 where id = $1`, [id, status]);
        backfills.length = 0;
        const r = await patchCalc(id, { asOf: null, inputs: { val: { column: 'km2' } }, pin: null, rule: 'inc' });
        expect({ status, http: r.status, calcStatus: (r.body as { calcStatus: string }).calcStatus }).toEqual({ status, http: 200, calcStatus: 'computing' });
        expect(backfills).toHaveLength(1);
      }
    });

    test('a calc naming an unknown rule is 422 invalid_calc unknown_rule', async () => {
      const table = await makeTable(ws, 'alice', 'unknownrule', [colReq('number', { key: 'km' }), colReq('number', { key: 'next' })]);
      const r = await patchCalc(col(table, 'next').id, calc('no_such_rule', { val: { column: 'km' } }));
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_calc', details: { problems: [{ code: 'unknown_rule' }] } });
    });

    test('a calc naming an archived rule is 422 invalid_calc', async () => {
      const ruleId = await publishRule('gone', INC('number'));
      await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/archive`).expect(200);
      const table = await makeTable(ws, 'alice', 'archrule', [colReq('number', { key: 'km' }), colReq('number', { key: 'next' })]);
      const r = await patchCalc(col(table, 'next').id, calc('gone', { val: { column: 'km' } }));
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_calc' });
    });
  });
});

// ---- Task 47: the RowWriter calc step ---------------------------------------------------------------------------------
const FUEL = {
  inputs: { visit_km: { type: 'number', required: true } },
  params: {},
  body: { '+': [{ '*': [{ var: 'visit_km' }, 5] }, 75] },
  output: { type: 'number' },
  tests: [{ name: '185 km', input: { visit_km: 185 }, expect: 1000 }],
};
const INVOICE_DUE = {
  inputs: { base: { type: 'number', required: true }, tip: { type: 'number', required: true } },
  params: {},
  body: { '+': [{ var: 'base' }, { var: 'tip' }] },
  output: { type: 'number' },
  tests: [{ name: 'sum', input: { base: 4440, tip: 50 }, expect: 4490 }],
};

describe('[rows] the calc step in RowWriter (Track R Task 47)', () => {
  let t: TestApp;
  let ws: string;
  let table: { id: string; columns: { key: string; id: string }[] };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    for (const [key, body] of [['fuel', FUEL], ['invoice_due', INVOICE_DUE]] as const) {
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
      const id = RuleDetailDTOSchema.parse(c.body).rule.id;
      await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
      await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: PAST }).expect(201);
    }
    table = await makeTable(ws, 'alice', 'trips', [
      colReq('number', { key: 'visit_km' }),
      colReq('number', { key: 'travel_amount' }),
      colReq('number', { key: 'base' }),
      colReq('number', { key: 'tip' }),
      colReq('number', { key: 'invoice_due' }),
    ]);
    const id = (k: string) => table.columns.find((c) => c.key === k)!.id;
    const spec = (rule: string, inputs: object) => ({ rule, pin: null, inputs, asOf: null });
    await as('alice').patch(`/v1/columns/${id('travel_amount')}`).send({ calc: spec('fuel', { visit_km: { column: 'visit_km' } }) }).expect(200);
    await as('alice').patch(`/v1/columns/${id('invoice_due')}`).send({ calc: spec('invoice_due', { base: { column: 'base' }, tip: { column: 'tip' } }) }).expect(200);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const create = (values: object) => as('alice').post(`/v1/tables/${table.id}/rows`).send({ values });
  const history = (rowId: string) => adminSql<{ changes: { column: string; new: unknown }[] }>(`select changes from public.row_history where row_id = $1 order by created_at, id`, [rowId]);

  test('writing visit_km stores travel_amount in the same version and history row', async () => {
    const r = await create({ visit_km: 185 });
    expect(r.status).toBe(201);
    // the other calculated column (invoice_due) has no base and tip: its issue, and none for travel_amount
    expect(r.body).toMatchObject({ version: 1, values: { visit_km: 185, travel_amount: 1000 } });
    expect((r.body as { ruleIssues: { key: string }[] }).ruleIssues.map((i) => i.key)).toEqual(['invoice_due']);
    const h = await history((r.body as { id: string }).id);
    expect(h).toHaveLength(1);
    expect(h[0].changes.map((c) => c.column).sort()).toEqual(['travel_amount', 'visit_km']);
  });

  test('writing a calculated column directly is 422 column_calculated', async () => {
    const r = await create({ visit_km: 10, travel_amount: 5 });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'column_calculated', details: { columns: ['travel_amount'] } });
    const row = (await create({ visit_km: 10 })).body as { id: string; version: number };
    const p = await as('alice').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values: { travel_amount: 5 }, expectedVersion: row.version });
    expect(p.status).toBe(422);
    expect(p.body).toMatchObject({ code: 'column_calculated' });
  });

  test('a missing required input saves the row with an empty cell and a ruleIssue; filling it clears the issue', async () => {
    const r = await create({ base: 1 });
    expect(r.status).toBe(201);
    const body = r.body as { id: string; version: number; values: Record<string, unknown>; ruleIssues: { kind: string; key: string; code: string; rule?: { key: string } }[] };
    expect(body.values.travel_amount).toBeNull();
    expect(body.ruleIssues.find((i) => i.key === 'travel_amount')).toMatchObject({ kind: 'calc', code: 'missing_input', rule: { key: 'fuel' } });
    const get = await as('alice').get(`/v1/tables/${table.id}/rows/${body.id}`);
    expect((get.body as { row?: { ruleIssues: unknown[] }; ruleIssues?: unknown[] }).row?.ruleIssues ?? (get.body as { ruleIssues: unknown[] }).ruleIssues).toHaveLength(2);
    const fixed = await as('alice').patch(`/v1/tables/${table.id}/rows/${body.id}`).send({ values: { visit_km: 100 }, expectedVersion: body.version });
    expect(fixed.body).toMatchObject({ values: { travel_amount: 575 } });
    expect((fixed.body as { ruleIssues: unknown[] }).ruleIssues.map((i) => (i as { key: string }).key)).toEqual(['invoice_due']);
  });

  test('a no-change update still returns early: same version, no history', async () => {
    const row = (await create({ visit_km: 20 })).body as { id: string; version: number };
    const before = (await history(row.id)).length;
    const r = await as('alice').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values: { visit_km: 20 }, expectedVersion: row.version });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: row.version });
    expect((await history(row.id)).length).toBe(before);
  });

  test('INVOICE_DUE tip 50 to 80 gives 4520 in the response and in the realtime event', async () => {
    const row = (await create({ visit_km: 1, base: 4440, tip: 50 })).body as { id: string; version: number; values: Record<string, unknown> };
    expect(row.values.invoice_due).toBe(4490);
    const spy = jest.spyOn(t.app.get(RowEvents), 'publish');
    const r = await as('alice').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values: { tip: 80 }, expectedVersion: row.version });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: row.version + 1, values: { tip: 80, invoice_due: 4520 } });
    const calls = spy.mock.calls.filter((c) => c[3] === 'row.updated');
    expect(calls).toHaveLength(1);
    expect(calls[0][2].values.invoice_due).toBe(4520);
    expect(calls[0][4]).toEqual(expect.arrayContaining(['tip', 'invoice_due']));
    spy.mockRestore();
    const h = await history(row.id);
    expect(h).toHaveLength(2);
    // only the columns that changed are recorded; travel_amount did not move
    expect(h[1].changes.map((c) => c.column).sort()).toEqual(['invoice_due', 'tip']);
  });

  test('a recompute with calc "all" refreshes every calculated cell and tags the history with the rule', async () => {
    const row = (await create({ visit_km: 10, base: 1, tip: 1 })).body as { id: string; version: number };
    // make the stored value stale behind the writer's back (a trigger-less maintenance update keeps the version)
    await adminSql(`update ${await relOf(adminSql, table.id)} set ${await physical('travel_amount')} = 1 where id = $1`, [row.id]);
    const db = t.app.get(DbService);
    const meta = await db.withTenant({ workspaceId: ws, actor: SYSTEM, requestId: 'r' }, (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    const out = await db.withTenant({ workspaceId: ws, actor: SYSTEM, requestId: 'r' }, (tx) =>
      t.app.get(RowWriter).write(tx, meta, row.id, {}, 'recompute', SYSTEM, { calc: 'all', ruleRef: { key: 'fuel', versionNo: 1 } }),
    );
    expect(out.values.travel_amount).toBe(125);
    const h = await adminSql<{ origin: string; rule_ref: unknown }>(`select origin, rule_ref from public.row_history where row_id = $1 order by created_at desc, id desc limit 1`, [row.id]);
    expect(h[0]).toEqual({ origin: 'recompute', rule_ref: { key: 'fuel', versionNo: 1 } });
    // a recompute that changes nothing writes nothing
    const again = await db.withTenant({ workspaceId: ws, actor: SYSTEM, requestId: 'r' }, (tx) =>
      t.app.get(RowWriter).write(tx, meta, row.id, {}, 'recompute', SYSTEM, { calc: 'all' }),
    );
    expect(again.version).toBe(out.version);
    // and a later ordinary write does not inherit the rule_ref
    await as('alice').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values: { tip: 9 }, expectedVersion: out.version }).expect(200);
    const last = await adminSql<{ rule_ref: unknown }>(`select rule_ref from public.row_history where row_id = $1 order by created_at desc, id desc limit 1`, [row.id]);
    expect(last[0].rule_ref).toBeNull();
  });

  const SYSTEM = { kind: 'system' as const, userId: null, roles: [], attributes: {} };
  const physical = (key: string): Promise<string> => columnPhysicalOf(adminSql, table.columns.find((c) => c.key === key)!.id);
  void sql;
});

// ---- Task 47 review fixes -------------------------------------------------------------------------------------------
const SAME = () => ({
  inputs: { val: { type: 'number', required: true } },
  params: {},
  body: { var: 'val' },
  output: { type: 'number' },
  tests: [{ name: 'same', input: { val: 1 }, expect: 1 }],
});
const TIMES = (k: number, type = 'currency') => ({
  inputs: { val: { type, required: true } },
  params: {},
  body: { '*': [{ var: 'val' }, k] },
  output: { type },
  tests: [{ name: 'k', input: { val: 1 }, expect: k }],
});
const CODE = (source: string, expect: unknown) => ({
  inputs: { val: { type: 'number', required: true } },
  params: {},
  body: { language: 'js', source },
  output: { type: 'number' },
  tests: [{ name: 'one', input: { val: 1 }, expect }],
});

describe('[rows] the calc step: review fixes (Track R Task 47)', () => {
  let t: TestApp;
  let ws: string;
  let table: { id: string; columns: { key: string; id: string }[] };
  const SYSTEM = { kind: 'system' as const, userId: null, roles: [], attributes: {} };
  const tenant = () => ({ workspaceId: ws, actor: SYSTEM, requestId: 'r' });

  async function publish(key: string, kind: 'expression' | 'code', body: object, from = PAST): Promise<void> {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: from });
    expect({ status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ status: 201, body: null });
  }
  const id = (k: string) => table.columns.find((c) => c.key === k)!.id;
  const spec = (rule: string, extra: object = {}) => ({ rule, pin: null, inputs: { val: { column: 'xv' } }, asOf: null, ...extra });
  const setCalc = async (k: string, rule: string, extra: object = {}): Promise<void> => {
    const r = await as('alice').patch(`/v1/columns/${id(k)}`).send({ calc: spec(rule, extra) });
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
  };
  const fake = new FakeRowAccess();
  afterEach(() => fake.reset());
  const create = (values: object) => as('alice').post(`/v1/tables/${table.id}/rows`).send({ values });
  const patch = (row: { id: string; version: number }, values: object) => as('alice').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values, expectedVersion: row.version });
  const rowCount = async (): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*) n from ${await relOf(adminSql, table.id)}`))[0].n);
  type Issue = { key: string; code: string; message: string };
  const issues = (body: unknown): Issue[] => (body as { ruleIssues: Issue[] }).ruleIssues;

  beforeAll(async () => {
    t = await createTestApp({ providers: [fake.provider()] });
    fake.delegateTo(t.app.get(AccessService));
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await publish('same', 'expression', SAME());
    await publish('times_big', 'expression', TIMES(1e15));
    await publish('times_cent', 'expression', TIMES(1.005));
    await publish('code_ok', 'code', CODE('(i) => i.val * 2', 2));
    await publish('code_boom', 'code', CODE("(i) => { if (i.val === 1) return 2; throw new Error('secret 12345'); }", 2));
    table = await makeTable(ws, 'alice', 'rv', [
      colReq('number', { key: 'xv' }),
      colReq('currency', { key: 'xc' }),
      colReq('currency', { key: 'cur' }),
      colReq('currency', { key: 'cur_big' }),
      colReq('number', { key: 'num_int', rules: { integer: true } }),
      colReq('number', { key: 'num_max', rules: { max: 10 } }),
      colReq('number', { key: 'num_prec', options: { precision: 1 } }),
      colReq('number', { key: 'code_ok' }),
      colReq('number', { key: 'code_boom' }),
    ]);
    await setCalc('cur', 'times_cent', { inputs: { val: { column: 'xc' } } });
    await setCalc('cur_big', 'times_big', { inputs: { val: { column: 'xc' } } });
    await setCalc('num_int', 'same');
    await setCalc('num_max', 'same');
    await setCalc('num_prec', 'same');
    await setCalc('code_ok', 'code_ok');
    await setCalc('code_boom', 'code_boom');
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('H1: a failure of the runner aborts the write', () => {
    test('a runner that throws, or a pool that reports a failed worker, is a retryable 503 and the row is not written', async () => {
      const before = await rowCount();
      const pool = t.app.get(FunctionPool);
      const spy = jest.spyOn(pool, 'run').mockRejectedValue(new Error('pool exploded'));
      const a = await create({ xv: 3 });
      expect(a.status).toBe(503);
      expect(a.body).toMatchObject({ code: 'not_ready' });
      spy.mockResolvedValue({ ok: false, error: { code: 'function_error', message: 'Function host is closed', infra: true }, durationMs: 0 });
      const b = await create({ xv: 3 });
      expect(b.status).toBe(503);
      spy.mockResolvedValue({ ok: false, error: { code: 'function_error', message: 'Function worker failed: x', infra: true }, durationMs: 1 });
      expect((await create({ xv: 3 })).status).toBe(503);
      spy.mockRestore();
      expect(await rowCount()).toBe(before);
    });

    test('a hard timeout or a worker crash is the rule own fault: an empty cell and an issue, not a 503', async () => {
      const spy = jest.spyOn(t.app.get(FunctionPool), 'run');
      spy.mockResolvedValue({ ok: false, error: { code: 'function_timeout', message: 'Function exceeded 1000 ms' }, durationMs: 1000 });
      const a = await create({ xv: 3 });
      expect(a.status).toBe(201);
      expect((a.body as { values: Record<string, unknown> }).values.code_ok).toBeNull();
      expect(issues(a.body).find((i) => i.key === 'code_ok')!.code).toBe('code_timeout');
      spy.mockResolvedValue({ ok: false, error: { code: 'function_error', message: 'Function worker failed: out of memory' }, durationMs: 1 });
      const b = await create({ xv: 3 });
      expect(b.status).toBe(201);
      expect((b.body as { values: Record<string, unknown> }).values.code_ok).toBeNull();
      expect(issues(b.body).find((i) => i.key === 'code_ok')!.code).toBe('code_error');
      spy.mockRestore();
    });

    test('an update that cannot be computed leaves the stored row as it was', async () => {
      const row = (await create({ xv: 1 })).body as { id: string; version: number; values: Record<string, unknown> };
      expect(row.values.code_ok).toBe(2);
      const spy = jest.spyOn(t.app.get(FunctionPool), 'run').mockRejectedValue(new Error('down'));
      const r = await patch(row, { xv: 2 });
      expect(r.status).toBe(503);
      spy.mockRestore();
      const again = await as('alice').get(`/v1/tables/${table.id}/rows/${row.id}`);
      expect(JSON.stringify(again.body)).toContain('"xv":1');
      expect(JSON.stringify(again.body)).toContain('"code_ok":2');
    });

    test('the rule own code throwing is an empty cell and a generic issue that does not repeat its message', async () => {
      const r = await create({ xv: 5 });
      expect(r.status).toBe(201);
      expect((r.body as { values: Record<string, unknown> }).values).toMatchObject({ xv: 5, code_ok: 10, code_boom: null });
      const i = issues(r.body).find((x) => x.key === 'code_boom')!;
      expect(i.code).toBe('code_error');
      expect(JSON.stringify(i)).not.toContain('12345');
      expect(JSON.stringify(i)).not.toContain('secret');
    });
  });

  describe('M1: one rounding, the column own validation', () => {
    test('currency rounds once to its scale; integer forces 0 places; precision comes from options', async () => {
      const r = await create({ xv: 2.5, xc: 1 });
      expect((r.body as { values: Record<string, unknown> }).values).toMatchObject({ cur: 1.01, num_int: 3, num_prec: 2.5 });
      const r2 = await create({ xv: 1.25 });
      expect((r2.body as { values: Record<string, unknown> }).values).toMatchObject({ num_prec: 1.3, num_int: 1 });
    });

    test('a value over a max rule, or a currency past numeric(18,2), empties the cell with an issue and the input is still saved', async () => {
      const r = await create({ xv: 20, xc: 20 });
      expect(r.status).toBe(201);
      expect((r.body as { values: Record<string, unknown> }).values).toMatchObject({ xv: 20, num_max: null, cur_big: null });
      const i = issues(r.body);
      expect(i.find((x) => x.key === 'num_max')!.code).toBe('output_type');
      expect(i.find((x) => x.key === 'cur_big')!.code).toBe('output_type');
      expect(JSON.stringify(i)).not.toContain('2e+16');
      const ok = await create({ xv: 4 });
      expect((ok.body as { values: Record<string, unknown> }).values.num_max).toBe(4);
    });
  });

  describe('M2: no binding, no write', () => {
    test('a table with calculated columns is not written while the calc step is unbound', async () => {
      const before = await rowCount();
      const spy = jest.spyOn(CalcStepBinding.prototype, 'impl', 'get').mockReturnValue(null);
      const r = await create({ xv: 1 });
      spy.mockRestore();
      expect(r.status).toBe(503);
      expect(await rowCount()).toBe(before);
    });
  });

  describe('M4 and L6: a calculated column in a write', () => {
    test('the stored value is dropped (a whole-record resend is a no-op); another value is 422 column_calculated, before value validation', async () => {
      const row = (await create({ xv: 2.5 })).body as { id: string; version: number };
      const same = await patch(row, { xv: 2.5, num_int: 3 });
      expect(same.status).toBe(200);
      expect(same.body).toMatchObject({ version: row.version });
      const other = await patch(row, { num_int: 4 });
      expect(other.status).toBe(422);
      expect(other.body).toMatchObject({ code: 'column_calculated', details: { columns: ['num_int'] } });
      const bad = await patch(row, { num_int: 'not a number' });
      expect(bad.status).toBe(422);
      expect(bad.body).toMatchObject({ code: 'column_calculated' });
      const insert = await create({ xv: 1, num_int: 1 });
      expect(insert.status).toBe(422);
      expect(insert.body).toMatchObject({ code: 'column_calculated' });
    });
  });

  describe('S1 and S4: no value oracle before access; null on insert', () => {
    const seen = (r: { status: number; body: unknown }) => ({ status: r.status, body: r.body });
    const carolPatch = (row: { id: string; version: number }, values: object) =>
      as('carol').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values, expectedVersion: row.version });

    test('a caller who cannot see the calculated column gets the same answer for the right and a wrong guess', async () => {
      const row = (await create({ xv: 2.5 })).body as { id: string; version: number; values: Record<string, unknown> };
      expect(row.values.num_int).toBe(3);
      fake.grant('carol', table.id, { actions: ['view', 'create', 'edit'], columns: { num_int: 'hidden' } });
      const right = await carolPatch(row, { num_int: 3 });
      const wrong = await carolPatch(row, { num_int: 4 });
      expect(right.status).toBe(403);
      expect(right.body).toMatchObject({ code: 'column_hidden' });
      expect(seen(right)).toEqual(seen(wrong));
      expect(seen(await carolPatch(row, { num_int: 'not a number' }))).toEqual(seen(right));
      const ins1 = await as('carol').post(`/v1/tables/${table.id}/rows`).send({ values: { xv: 1, num_int: 1 } });
      const ins2 = await as('carol').post(`/v1/tables/${table.id}/rows`).send({ values: { xv: 1, num_int: 99 } });
      expect(ins1.status).toBe(403);
      expect(seen(ins1)).toEqual(seen(ins2));
    });

    test('a row the caller cannot view, or edit, answers the same for the right and a wrong guess', async () => {
      const row = (await create({ xv: 2.5 })).body as { id: string; version: number };
      fake.grant('carol', table.id, { actions: ['view', 'edit'], rowPredicate: { view: { sql: 'false', params: [] }, edit: null } });
      const right = await carolPatch(row, { num_int: 3 });
      expect(right.status).toBe(404);
      expect(seen(await carolPatch(row, { num_int: 4 }))).toEqual(seen(right));
      fake.grant('carol', table.id, { actions: ['view', 'edit'], rowPredicate: { view: null, edit: { sql: 'false', params: [] } } });
      const r2 = await carolPatch(row, { num_int: 3 });
      expect(r2.status).toBe(403);
      expect(r2.body).toMatchObject({ code: 'row_scope' });
      expect(seen(await carolPatch(row, { num_int: 4 }))).toEqual(seen(r2));
    });

    test('a caller with no edit action cannot tell either', async () => {
      const row = (await create({ xv: 2.5 })).body as { id: string; version: number };
      fake.grant('carol', table.id, { actions: ['view'] });
      const right = await carolPatch(row, { num_int: 3 });
      expect(right.status).toBe(403);
      expect(seen(await carolPatch(row, { num_int: 4 }))).toEqual(seen(right));
    });

    test('an insert that sends a calculated key as null is not column_calculated (empty equals empty)', async () => {
      const r = await create({ xv: 1, num_int: null });
      expect(r.status).toBe(201);
      expect((r.body as { values: Record<string, unknown> }).values.num_int).toBe(1);
      expect((await create({ xv: 1, num_int: 5 })).status).toBe(422);
    });
  });

  describe('M6: an insert picks the rule version by the stored created_at', () => {
    test('the database transaction time, not the clock of the Node process', async () => {
      const db = t.app.get(DbService);
      const meta = await db.withTenant(tenant(), (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
      jest.useFakeTimers({ now: new Date('2000-01-01T00:00:00Z'), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      let out;
      try {
        out = await db.withTenant(tenant(), (tx) => t.app.get(RowWriter).write(tx, meta, null, { xv: 1 }, 'api', SYSTEM));
      } finally {
        jest.useRealTimers();
      }
      expect(out.ruleIssues).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: 'not_in_force' })]));
      expect(out.values.num_int).toBe(1);
    });
  });

  describe('L3: a recompute names no values of its own', () => {
    test('a value for a column that is not calculated is refused', async () => {
      const row = (await create({ xv: 1 })).body as { id: string };
      const db = t.app.get(DbService);
      const meta = await db.withTenant(tenant(), (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
      await expect(db.withTenant(tenant(), (tx) => t.app.get(RowWriter).write(tx, meta, row.id, { xv: 9 }, 'recompute', SYSTEM, { calc: 'all' }))).rejects.toMatchObject({ code: 'internal' });
    });
  });
});

describe('[rows] a runtime calc loop (Track R Task 47 review, L2)', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a row whose date picks a version that makes a ring of reads gets calc_loop issues and empty cells', async () => {
    const rule = async (key: string, inputs: object, body: object, from: string): Promise<string> => {
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
      const rid = RuleDetailDTOSchema.parse(c.body).rule.id;
      const def = { inputs, params: {}, body, output: { type: 'number' }, tests: [{ name: 't', input: Object.fromEntries(Object.keys(inputs).map((k) => [k, 1])), expect: 2 }] };
      await as('alice').put(`/v1/workspaces/${ws}/rules/${rid}/draft`).send(def).expect(200);
      const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${rid}/publish`).send({ effectiveFrom: from });
      expect({ status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ status: 201, body: null });
      return rid;
    };
    // la reads b before 2025 and q from 2025; lb always reads a
    const rid = await rule('la', { cb: { type: 'number', required: false } }, { '+': [{ var: 'cb' }, 1] }, PAST);
    const v2 = { inputs: { cq: { type: 'number', required: false } }, params: {}, body: { var: 'cq' }, output: { type: 'number' }, tests: [{ name: 't', input: { cq: 1 }, expect: 1 }] };
    await as('alice').put(`/v1/workspaces/${ws}/rules/${rid}/draft`).send(v2).expect(200);
    // a new version cannot start before today (in the workspace zone): the first attempt names the earliest date
    const first = await as('alice').post(`/v1/workspaces/${ws}/rules/${rid}/publish`).send({ effectiveFrom: '2025-01-01' });
    const min = (first.body as { details?: { min?: string } }).details?.min ?? '2025-01-01';
    const p2 = first.status === 201 ? first : await as('alice').post(`/v1/workspaces/${ws}/rules/${rid}/publish`).send({ effectiveFrom: min });
    expect({ status: p2.status, body: p2.status === 201 ? null : p2.body }).toEqual({ status: 201, body: null });
    await rule('lb', { ca: { type: 'number', required: false } }, { '+': [{ var: 'ca' }, 1] }, PAST);
    const table = await makeTable(ws, 'alice', 'loops', [colReq('date', { key: 'd' }), colReq('number', { key: 'cq' }), colReq('number', { key: 'ca' }), colReq('number', { key: 'cb' })]);
    const cid = (k: string) => table.columns.find((c) => c.key === k)!.id;
    await as('alice').patch(`/v1/columns/${cid('ca')}`).send({ calc: { rule: 'la', pin: null, inputs: {}, asOf: { column: 'd' } } }).expect(200);
    await as('alice').patch(`/v1/columns/${cid('cb')}`).send({ calc: { rule: 'lb', pin: null, inputs: {}, asOf: { column: 'd' } } }).expect(200);
    const old = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { d: '2020-06-01', cq: 5 } });
    expect(old.status).toBe(201);
    const body = old.body as { values: Record<string, unknown>; ruleIssues: { key: string; code: string }[] };
    expect(body.values).toMatchObject({ ca: null, cb: null });
    expect(body.ruleIssues.filter((i) => i.code === 'calc_loop').map((i) => i.key).sort()).toEqual(['ca', 'cb']);
    const fresh = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { d: min, cq: 5 } });
    expect((fresh.body as { values: Record<string, unknown> }).values).toMatchObject({ ca: 5, cb: 6 });
    expect((fresh.body as { ruleIssues: unknown[] }).ruleIssues).toEqual([]);
  });
});


// ---- Task 48: row checks in RowWriter ---------------------------------------------------------------------------------
const VEHICLE_OK = {
  inputs: { year: { type: 'number', required: true }, plan: { type: 'text', required: true } },
  params: {},
  body: { or: [{ '!=': [{ var: 'plan' }, 'PLAN-21'] }, { '>=': [{ var: 'year' }, 2024] }] },
  output: { type: 'boolean' },
  tests: [{ name: 'old on dz', input: { year: 2023, plan: 'PLAN-21' }, expect: false }],
};
const CODE_CHECK = {
  inputs: { year: { type: 'number', required: true } },
  params: {},
  body: { language: 'js', source: '(i) => i.year > 0', },
  output: { type: 'boolean' },
  tests: [{ name: 'pos', input: { year: 1 }, expect: true }],
};

describe('[rules] row checks in RowWriter (Track R Task 48)', () => {
  let t: TestApp;
  let ws: string;
  let table: { id: string; columns: { key: string; id: string }[] };
  const SYSTEM = { kind: 'system' as const, userId: null, roles: [], attributes: {} };
  const tenant = () => ({ workspaceId: ws, actor: SYSTEM, requestId: 'r' });
  const rowCount = async (): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*) n from ${await relOf(adminSql, table.id)}`))[0].n);
  const create = (values: object) => as('alice').post(`/v1/tables/${table.id}/rows`).send({ values });
  const patch = (row: { id: string; version: number }, values: object) => as('alice').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values, expectedVersion: row.version });
  type Issue = { kind: string; key: string; code: string; message: string; severity?: string };
  const issues = (body: unknown): Issue[] => (body as { ruleIssues: Issue[] }).ruleIssues;
  const setChecks = (checks: object[]) => as('alice').patch(`/v1/tables/${table.id}`).send({ checks });
  const BLOCK = { key: 'plan_matches_asset', label: 'Plan matches asset', rule: 'vehicle_ok', pin: null, inputs: { year: { column: 'year' }, plan: { column: 'plan' } }, severity: 'block', message: 'This plan does not take a asset this old', columns: ['plan'] };
  const WARN = { key: 'big_km', label: 'Big km', expression: { '<=': [{ var: 'km' }, 500] }, inputs: { km: { column: 'km' } }, severity: 'warn', message: 'More than 500 km looks wrong', columns: ['km'] };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    for (const [key, kind, body] of [['vehicle_ok', 'expression', VEHICLE_OK], ['code_check', 'code', CODE_CHECK]] as const) {
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind });
      const id = RuleDetailDTOSchema.parse(c.body).rule.id;
      await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
      await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: PAST }).expect(201);
    }
    table = await makeTable(ws, 'alice', 'veh', [colReq('number', { key: 'year' }), colReq('text', { key: 'plan' }), colReq('number', { key: 'km' })]);
    const r = await setChecks([BLOCK, WARN]);
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a block check refuses a 2023 asset on PLAN-21 with the message on the plan column, and nothing is written', async () => {
    const before = await rowCount();
    const r = await create({ year: 2023, plan: 'PLAN-21', km: 10 });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { plan: 'This plan does not take a asset this old' } } });
    expect(await rowCount()).toBe(before);
    expect((await create({ year: 2024, plan: 'PLAN-21', km: 10 })).status).toBe(201);
  });

  test('a block check on update leaves the stored row as it was', async () => {
    const row = (await create({ year: 2024, plan: 'PLAN-21', km: 10 })).body as { id: string; version: number };
    const r = await patch(row, { year: 2020 });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values' });
    expect(JSON.stringify((await as('alice').get(`/v1/tables/${table.id}/rows/${row.id}`)).body)).toContain('"year":2024');
  });

  test('a warn check saves the row, returns the issue and clears it when the row is fixed', async () => {
    const r = await create({ year: 2024, plan: 'PLAN-21', km: 900 });
    expect(r.status).toBe(201);
    expect(issues(r.body)).toMatchObject([{ kind: 'check', key: 'big_km', code: 'check_failed', severity: 'warn', message: 'More than 500 km looks wrong' }]);
    const fixed = await patch(r.body as { id: string; version: number }, { km: 100 });
    expect(fixed.status).toBe(200);
    expect(issues(fixed.body)).toEqual([]);
  });

  test('a check whose evaluation errors fails (a missing required input): a block check refuses the write', async () => {
    const r = await create({ plan: 'PLAN-21', km: 1 });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { plan: expect.any(String) } } });
  });

  test('a recompute never fails on a block check: it writes and records the issue with severity block', async () => {
    const row = (await create({ year: 2024, plan: 'PLAN-21', km: 10 })).body as { id: string; version: number };
    const db = t.app.get(DbService);
    const meta = await db.withTenant(tenant(), (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    await adminSql(`update ${await relOf(adminSql, table.id)} set ${await columnPhysicalOf(adminSql, table.columns.find((c) => c.key === 'year')!.id)} = 2020 where id = $1`, [row.id]);
    const out = await db.withTenant(tenant(), (tx) => t.app.get(RowWriter).write(tx, meta, row.id, {}, 'recompute', SYSTEM, { calc: 'all' }));
    expect(out.ruleIssues).toMatchObject([{ kind: 'check', key: 'plan_matches_asset', severity: 'block', code: 'check_failed' }]);
    // and the next ordinary edit of the bad row is refused
    expect((await patch(out, { km: 11 })).status).toBe(422);
  });

  test('infrastructure failure of a code check aborts the write; the rule own error fails the check', async () => {
    const r = await setChecks([{ key: 'code_ok', label: 'Code', rule: 'code_check', pin: null, inputs: { year: { column: 'year' } }, severity: 'block', message: 'Year must be positive', columns: ['year'] }]);
    expect(r.status).toBe(200);
    const before = await rowCount();
    const spy = jest.spyOn(t.app.get(FunctionPool), 'run').mockRejectedValue(new Error('down'));
    const a = await create({ year: 5, plan: 'x', km: 1 });
    spy.mockRestore();
    expect(a.status).toBe(503);
    expect(a.body).toMatchObject({ code: 'not_ready' });
    expect(await rowCount()).toBe(before);
    expect((await create({ year: 5, plan: 'x', km: 1 })).status).toBe(201);
    expect((await create({ year: -5, plan: 'x', km: 1 })).status).toBe(422);
    await setChecks([BLOCK, WARN]).then((x) => expect(x.status).toBe(200));
  });

  test('a table with checks is not written while the step is unbound', async () => {
    const before = await rowCount();
    const spy = jest.spyOn(CalcStepBinding.prototype, 'impl', 'get').mockReturnValue(null);
    const r = await create({ year: 2024, plan: 'x', km: 1 });
    spy.mockRestore();
    expect(r.status).toBe(503);
    expect(await rowCount()).toBe(before);
  });
});

describe('[rules] row checks: a hidden input bound by name (Track R Task 48 review)', () => {
  let t: TestApp;
  const fake = new FakeRowAccess();
  afterEach(() => fake.reset());
  beforeAll(async () => {
    t = await createTestApp({ providers: [fake.provider()] });
    fake.delegateTo(t.app.get(AccessService));
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a block check whose input is auto-bound to a hidden column gives the generic _value message', async () => {
    const ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'secret_low', name: 'secret_low', kind: 'expression' });
    const rid = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${rid}/draft`).send({
      inputs: { secret: { type: 'number', required: true } },
      params: {},
      body: { '<=': [{ var: 'secret' }, 5] },
      output: { type: 'boolean' },
      tests: [{ name: 'low', input: { secret: 1 }, expect: true }],
    }).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${rid}/publish`).send({ effectiveFrom: PAST }).expect(201);
    const table = await makeTable(ws, 'alice', 'hid', [colReq('text', { key: 'plan' }), colReq('number', { key: 'secret' })]);
    const set = await as('alice').patch(`/v1/tables/${table.id}`).send({
      checks: [{ key: 'low', label: 'Low', rule: 'secret_low', pin: null, severity: 'block', message: 'Secret too high: 99', columns: ['plan'] }],
    });
    expect({ status: set.status, body: set.status === 200 ? null : set.body }).toEqual({ status: 200, body: null });
    fake.grant('carol', table.id, { actions: ['view', 'create', 'edit'], columns: { plan: 'edit', secret: 'hidden' } });
    const r = await as('carol').post(`/v1/tables/${table.id}/rows`).send({ values: { plan: 'x' } });
    expect({ status: r.status, body: r.body }).toMatchObject({ status: 422 });
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { _value: 'This row does not pass a check on this table' } } });
    expect(JSON.stringify(r.body)).not.toContain('Secret too high');
    expect((r.body as { details: { errors: object } }).details.errors).not.toHaveProperty('plan');
  });
});

describe('[rules] the calc_backfill job and calc_status (Track R Task 49)', () => {
  jest.setTimeout(240_000);
  let t: TestApp;
  let ws: string;
  let consumer: CalcBackfillConsumer;
  const hex = (id: string) => id.replace(/-/g, '');

  beforeAll(async () => {
    t = await createTestApp();
    consumer = t.app.get(CalcBackfillConsumer, { strict: false });
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    await publishInc('inc', 1);
    await publishInc('inc10', 10);
  });
  afterEach(() => {
    consumer.config = { pageSize: 5_000, chunkSize: 500 };
    consumer.hooks = {};
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function publishInc(key: string, by: number): Promise<void> {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    const body = {
      inputs: { val: { type: 'number', required: true } },
      params: {},
      body: { '+': [{ var: 'val' }, by] },
      output: { type: 'number' },
      tests: [{ name: 'one', input: { val: 1 }, expect: 1 + by }],
    };
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: PAST }).expect(201);
  }

  const spec = (rule: string) => ({ rule, pin: null, inputs: { val: { column: 'km' } }, asOf: null });
  type T = { id: string; columns: { key: string; id: string }[] };
  const rel = (tbl: T): Promise<string> => relOf(adminSql, tbl.id);
  const phys = (tbl: T, key: string): Promise<string> => columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === key)!.id);

  /** A table with `n` rows of `km = 1..n` seeded by SQL (RowWriter costs ~20 ms a row), and its history cleared. */
  async function seeded(key: string, n: number): Promise<T> {
    const tbl = await makeTable(ws, 'alice', key, [colReq('number', { key: 'km' })]);
    await adminSql(`insert into ${await rel(tbl)} (id, ${await phys(tbl, 'km')}) select gen_random_uuid(), i from generate_series(1, $1::int) i`, [n]);
    await adminSql(`delete from public.row_history where table_id = $1`, [tbl.id]);
    return tbl;
  }
  const addCalc = async (tbl: T, rule = 'inc') => {
    const r = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send(colReq('number', { key: 'plus', calc: spec(rule) }));
    expect({ status: r.status, calcStatus: (r.body as { calcStatus?: string }).calcStatus }).toEqual({ status: 201, calcStatus: 'computing' });
    return (r.body as { id: string }).id;
  };
  const statusOf = async (columnId: string) => (await adminSql<{ s: string | null }>(`select calc_status s from data_columns where id = $1`, [columnId]))[0]?.s;
  const filled = async (tbl: T, columnId: string) => adminSql<{ km: string; v: string | null }>(`select ${await phys(tbl, 'km')}::text km, ${await columnPhysicalOf(adminSql, columnId)}::text v from ${await rel(tbl)} order by ${await phys(tbl, 'km')}`);
  const history = async (tbl: T) => Number((await adminSql<{ n: string }>(`select count(*) n from public.row_history where table_id = $1`, [tbl.id]))[0].n);
  const jobs = (columnId: string) => adminSql<{ status: string; last_error: string | null }>(`select status, last_error from public.jobs where kind = 'calc_backfill' and payload ->> 'columnId' = $1 order by created_at`, [columnId]);
  const audits = (columnId: string, action: string) => adminSql<{ data: { reason?: string } }>(`select data from audit_log where workspace_id = $1 and action = $2 and target_id = $3`, [ws, action, columnId]);

  test('the defaults are 5,000 ids per page in 100-row transactions', () => {
    expect(consumer.config).toEqual({ pageSize: 5_000, chunkSize: 100, budgetMs: 25_000 });
  });

  test('rows fill in pages: one rows.upserted per page, no history, computing then ready', async () => {
    consumer.config = { pageSize: 100, chunkSize: 50 }; // 3 pages of a small table: RowWriter is ~40 ms a row, a page must end inside the visibility timeout
    const tbl = await seeded('bf_pages', 250);
    const publish = jest.spyOn(t.app.get(RowEvents), 'publishPage');
    const colId = await addCalc(tbl);
    expect(await statusOf(colId)).toBe('computing');
    // an unfilled cell reads as computing: null and an issue
    const rows = await as('alice').get(`/v1/tables/${tbl.id}/rows?limit=1`);
    const first = ((rows.body as { rows?: unknown[]; items?: unknown[] }).rows ?? (rows.body as { items: unknown[] }).items)[0] as { values: Record<string, unknown>; ruleIssues: { key: string; code: string }[] };
    expect(first.values.plus).toBeNull();
    expect(first.ruleIssues).toEqual([expect.objectContaining({ kind: 'calc', key: 'plus', code: 'computing' })]);
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    expect(publish).not.toHaveBeenCalled(); // a recompute publishes no page: no automation reacts to it
    expect(await history(tbl)).toBe(0);
    const cells = await filled(tbl, colId);
    expect(cells).toHaveLength(250);
    expect(cells.every((c) => Number(c.v) === Number(c.km) + 1)).toBe(true);
    expect((await jobs(colId)).map((j) => j.status)).toEqual(['done', 'done', 'done']);
    // ready: no more computing issues
    const after = await as('alice').get(`/v1/tables/${tbl.id}/rows?limit=1`);
    const row = ((after.body as { rows?: unknown[]; items?: unknown[] }).rows ?? (after.body as { items: unknown[] }).items)[0] as { ruleIssues: unknown[] };
    expect(row.ruleIssues).toEqual([]);
  });

  test('an empty page ends the run: a table whose rows all vanished is still ready', async () => {
    const tbl = await seeded('bf_vanish', 3);
    const colId = await addCalc(tbl);
    await adminSql(`delete from ${await rel(tbl)}`);
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
  });

  test('writes during the backfill are not lost: an edit, an insert and the shared lock', async () => {
    consumer.config = { pageSize: 100, chunkSize: 10 };
    const tbl = await seeded('bf_concurrent', 40);
    const colId = await addCalc(tbl);
    let edited = false;
    consumer.hooks.beforeChunk = async (ids) => {
      if (edited) return;
      edited = true;
      // a row of a later chunk is edited and a row inserted while the page is part-way
      const last = ids[ids.length - 1]!;
      const target = (await adminSql<{ id: string; version: string }>(`select id, version::text from ${await rel(tbl)} where id > $1 order by id limit 1`, [last]))[0]!;
      const p = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${target.id}`).send({ values: { km: 500 }, expectedVersion: Number(target.version) });
      expect(p.status).toBe(200);
      expect(p.body).toMatchObject({ values: { km: 500, plus: 501 } });
      const c = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { km: 900 } });
      expect(c.status).toBe(201);
      expect(c.body).toMatchObject({ values: { plus: 901 } });
    };
    await runMaintenanceJobs(t);
    expect(edited).toBe(true);
    expect(await statusOf(colId)).toBe('ready');
    const cells = await filled(tbl, colId);
    expect(cells).toHaveLength(41);
    expect(cells.every((c) => Number(c.v) === Number(c.km) + 1)).toBe(true);
    expect(cells.some((c) => c.km === '500')).toBe(true);
  });

  test('the runner being down is not an empty cell: the job retries, the column stays computing, nothing is written', async () => {
    const tbl = await seeded('bf_infra', 5);
    const colId = await addCalc(tbl);
    const step = t.app.get(CalcStep, { strict: false });
    failCalcStepFor(step, tbl.id, new PlatformError('not_ready', 'The rule runner is not available'));
    await runMaintenanceJobs(t, { tolerateErrors: true, maxDeliveries: 1 });
    expect(await statusOf(colId)).toBe('computing');
    expect((await filled(tbl, colId)).every((c) => c.v === null)).toBe(true);
    expect((await jobs(colId))[0]).toMatchObject({ status: 'failed' });
    expect(await audits(colId, 'column.calc_failed')).toHaveLength(0);
    // it comes back: the retry finishes the run
    jest.restoreAllMocks();
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    expect((await filled(tbl, colId)).every((c) => Number(c.v) === Number(c.km) + 1)).toBe(true);
  });

  test('a run that exhausts its attempts fails the column with the reason, and saving the calc again retries it', async () => {
    const tbl = await seeded('bf_dead', 5);
    const colId = await addCalc(tbl);
    const step = t.app.get(CalcStep, { strict: false });
    failCalcStepFor(step, tbl.id, new PlatformError('not_ready', 'The rule runner is not available'));
    await runMaintenanceJobs(t, { tolerateErrors: true, deadAfter: 1 });
    expect(await statusOf(colId)).toBe('failed');
    expect((await filled(tbl, colId)).every((c) => c.v === null)).toBe(true);
    const a = await audits(colId, 'column.calc_failed');
    expect(a).toHaveLength(1);
    expect(a[0].data.reason).toBe('calc_backfill_failed (not_ready)');
    const col = await as('alice').get(`/v1/tables/${tbl.id}`);
    expect((col.body as { columns: { key: string; calcStatus: string }[] }).columns.find((c) => c.key === 'plus')).toMatchObject({ calcStatus: 'failed' });
    jest.restoreAllMocks();
    const again = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: spec('inc') });
    expect(again.body).toMatchObject({ calcStatus: 'computing' });
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
  });

  test('a calc changed mid-run: the old run stops, the new run fills with the new calc', async () => {
    consumer.config = { pageSize: 100, chunkSize: 5 };
    const tbl = await seeded('bf_changed', 20);
    const colId = await addCalc(tbl, 'inc');
    let changed = false;
    consumer.hooks.afterChunk = async () => {
      if (changed) return;
      changed = true;
      const r = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: spec('inc10') });
      expect(r.status).toBe(200);
    };
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    const cells = await filled(tbl, colId);
    expect(cells.every((c) => Number(c.v) === Number(c.km) + 10)).toBe(true);
    expect((await jobs(colId)).map((j) => j.status).every((s) => s === 'done')).toBe(true);
  });

  test('a column deleted mid-run ends the job quietly', async () => {
    consumer.config = { pageSize: 100, chunkSize: 5 };
    const tbl = await seeded('bf_deleted', 20);
    const colId = await addCalc(tbl);
    let deleted = false;
    consumer.hooks.afterChunk = async () => {
      if (deleted) return;
      deleted = true;
      expect((await as('alice').delete(`/v1/columns/${colId}`)).status).toBeLessThan(300);
    };
    await runMaintenanceJobs(t);
    expect((await jobs(colId)).every((j) => j.status === 'done')).toBe(true);
    expect(await audits(colId, 'column.calc_failed')).toHaveLength(0);
  });

  test('a message is scoped to its workspace: another workspace cannot make it write', async () => {
    const tbl = await seeded('bf_tenant', 3);
    const colId = await addCalc(tbl);
    const hash = (await adminSql<{ h: string }>(`select md5(calc::text) h from data_columns where id = $1`, [colId]))[0].h;
    const other = (await makeWorkspace('alice')).id;
    const run = { msgId: 'x', attempt: 1, queue: 'wb_maintenance' as const, requestId: 'foreign', idempotencyKey: 'foreign', signal: new AbortController().signal };
    const msg = { workspaceId: other, kind: 'calc_backfill', jobId: '0199a0b2-7c1e-7d3a-9f00-0000000000aa', idempotencyKey: 'foreign', depth: 0, rootRunId: null, payload: { tableId: tbl.id, columnId: colId, runId: '0199a0b2-7c1e-7d3a-9f00-0000000000bb', calcHash: hash, afterId: null } };
    await consumer.perform({ requestHash: 'x', idempotent: true, msg }, run);
    expect(await statusOf(colId)).toBe('computing');
    expect((await filled(tbl, colId)).every((c) => c.v === null)).toBe(true);
  });

  test('a redelivered page finds its work done and the run still completes once', async () => {
    consumer.config = { pageSize: 100, chunkSize: 5 };
    const tbl = await seeded('bf_redeliver', 12);
    const colId = await addCalc(tbl);
    const [job] = await adminSql<{ payload: unknown; idempotency_key: string }>(`select payload, idempotency_key from public.jobs where kind = 'calc_backfill' and payload ->> 'columnId' = $1`, [colId]);
    const msg = { workspaceId: ws, kind: 'calc_backfill', jobId: '0199a0b2-7c1e-7d3a-9f00-0000000000cc', idempotencyKey: job!.idempotency_key, depth: 0, rootRunId: null, payload: job!.payload };
    const run = { msgId: 'x', attempt: 1, queue: 'wb_maintenance' as const, requestId: 'redo', idempotencyKey: 'redo', signal: new AbortController().signal };
    await consumer.perform({ requestHash: 'x', idempotent: true, msg }, run);
    expect(await statusOf(colId)).toBe('ready');
    await consumer.perform({ requestHash: 'x', idempotent: true, msg }, run); // no longer computing: nothing to do
    expect(await history(tbl)).toBe(0);
    expect((await filled(tbl, colId)).every((c) => Number(c.v) === Number(c.km) + 1)).toBe(true);
  });
});

// ---- Task 51: calculated columns inherit their inputs' access --------------------------------------------------------
const DIFF = (names: [string, string]) => ({
  inputs: { [names[0]]: { type: 'number', required: true }, [names[1]]: { type: 'number', required: true } },
  params: {},
  body: { '-': [{ var: names[0] }, { var: names[1] }] },
  output: { type: 'number' },
  tests: [{ name: 'd', input: { [names[0]]: 3, [names[1]]: 1 }, expect: 2 }],
});

describe('[security] calculated columns inherit their inputs access (Track R Task 51)', () => {
  jest.setTimeout(240_000);
  let t: TestApp;
  let ws: string;
  let tbl: Awaited<ReturnType<typeof makeTable>>;
  const standin = new StandinCalcSource();
  const colId = (k: string) => tbl.columns.find((c) => c.key === k)!.id;
  const publish = async (key: string, body: object): Promise<void> => {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: PAST });
    expect({ key, status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ key, status: 201, body: null });
  };
  const setCalc = async (key: string, spec: object): Promise<void> => {
    const r = await as('alice').patch(`/v1/columns/${colId(key)}`).send({ calc: spec });
    expect({ key, status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ key, status: 200, body: null });
  };
  const hide = (key: string, level: 'hidden' | 'edit' = 'hidden') => setColumnLevel(ws, tbl.id, key, 'member', level);
  const rowsOf = async (user: 'alice' | 'carol', extra: Record<string, string> = {}) => {
    const r = await as(user).get(`/v1/tables/${tbl.id}/rows`).query(extra);
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
    return (r.body as { rows: { values: Record<string, unknown> }[] }).rows;
  };
  const keysSeen = async (): Promise<string[]> => Object.keys((await rowsOf('carol'))[0].values);
  afterEach(async () => {
    await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2`, [ws, tbl.id]);
    await adminSql(`update public.data_columns set calc_hidden_override = false where workspace_id = $1 and table_id = $2`, [ws, tbl.id]);
  });
  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: CALC_SOURCE, useValue: standin }] });
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await publish('diff_ab', DIFF(['lhs', 'rhs']));
    await publish('diff_pc', DIFF(['price', 'cost']));
    await publish('same_val', SAME());
    tbl = await makeTable(ws, 'alice', 'prods', [
      colReq('number', { key: 'price' }),
      colReq('number', { key: 'cost' }),
      colReq('date', { key: 'day' }),
      colReq('number', { key: 'margin' }),
      colReq('number', { key: 'margin2' }),
      colReq('number', { key: 'auto' }),
      colReq('number', { key: 'dated' }),
    ]);
    await setCalc('margin', { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null });
    await setCalc('margin2', { rule: 'same_val', pin: null, inputs: { val: { column: 'margin' } }, asOf: null });
    await setCalc('auto', { rule: 'diff_pc', pin: null, inputs: {}, asOf: null });
    await setCalc('dated', { rule: 'same_val', pin: null, inputs: { val: { column: 'price' } }, asOf: { column: 'day' } });
    // Explain, impact and GET /rules read calculated columns through the CalcSource port
    standin.setColumn(tbl.id, 'margin', { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null }, 'number');
    standin.setColumn(tbl.id, 'auto', { rule: 'diff_pc', pin: null, inputs: {}, asOf: null }, 'number');
    await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { price: 10, cost: 4, day: '2026-01-05' } }).expect(201);
  });
  afterAll(async () => {
    standin.clear();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('cost visible: margin is visible; cost hidden: margin, the calc of margin and the auto-bound calc are hidden in reads', async () => {
    expect(await keysSeen()).toEqual(expect.arrayContaining(['cost', 'margin', 'margin2', 'auto']));
    await hide('cost');
    const seen = await keysSeen();
    expect(seen).toEqual(expect.arrayContaining(['price', 'dated']));
    for (const k of ['cost', 'margin', 'margin2', 'auto']) expect(seen).not.toContain(k);
    expect(JSON.stringify(await rowsOf('carol'))).not.toMatch(/"(margin|margin2|auto)"|:6\b/);
    // a non-user actor and the owner are unchanged
    expect(Object.keys((await rowsOf('alice'))[0].values)).toEqual(expect.arrayContaining(['cost', 'margin', 'auto']));
  });

  test('an asOf column that is hidden hides the calc', async () => {
    await hide('day');
    const seen = await keysSeen();
    expect(seen).not.toContain('dated');
    expect(seen).toEqual(expect.arrayContaining(['margin', 'auto']));
  });

  test('filter, sort, facet, export and a saved view on a hidden calc column are refused', async () => {
    await hide('cost');
    const f = (await import('@wb/types')).encodeFilters([{ column: 'margin', op: 'gt', value: 1 }]);
    const refused = [
      await as('carol').get(`/v1/tables/${tbl.id}/rows`).query({ filters: f }),
      await as('carol').get(`/v1/tables/${tbl.id}/rows`).query({ sort: 'margin:asc' }),
      await as('carol').get(`/v1/tables/${tbl.id}/facets/${colId('margin')}`),
      await as('carol').post(`/v1/tables/${tbl.id}/views`).send({ name: 'V', scope: 'personal', filters: [{ column: 'auto', op: 'gt', value: 1 }], sort: null, search: null, columns: [] }),
    ];
    expect(refused.map((r) => r.status)).toEqual([422, 422, 422, 422]);
    expect(refused.map((r) => (r.body as { code?: string }).code)).toEqual(Array(4).fill('hidden_column'));
    // export (needs the export action, granted here for the test)
    const [orig] = await adminSql<{ actions: string[] }>(`select actions from public.table_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [ws, tbl.id]);
    await setGrant(ws, tbl.id, 'member', [...new Set([...(orig?.actions ?? ['view']), 'view', 'export'])] as never);
    try {
      const ex = await as('carol').get(`/v1/tables/${tbl.id}/export`).query({ filters: f });
      expect([ex.status, (ex.body as { code?: string }).code]).toEqual([422, 'hidden_column']);
    } finally {
      if (orig) await setGrant(ws, tbl.id, 'member', orig.actions as never);
      else await adminSql(`delete from public.table_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [ws, tbl.id]);
    }
    // the same asks work for the owner
    expect((await as('alice').get(`/v1/tables/${tbl.id}/rows`).query({ filters: f, sort: 'margin:asc' })).status).toBe(200);
    // an existing view's hidden clause is stripped on read
    const saved = await as('alice').post(`/v1/tables/${tbl.id}/views`).send({ name: 'Shared', scope: 'shared', filters: [{ column: 'margin', op: 'gt', value: 1 }, { column: 'price', op: 'gt', value: 1 }], sort: null, search: null, columns: [] });
    expect(saved.status).toBe(201);
    const list = (await as('carol').get(`/v1/tables/${tbl.id}/views`)).body as { id: string; filters: unknown[]; columns: string[] }[];
    const mine = list.find((v) => v.id === saved.body.id)!;
    expect(JSON.stringify(mine)).not.toContain('margin');
  });

  test('GET /v1/tables/:id/rules and the table itself leave out a hidden calc column and its rule', async () => {
    const before = (await as('carol').get(`/v1/tables/${tbl.id}/rules`)).body as { rules: { key: string }[] };
    expect(before.rules.map((r) => r.key)).toEqual(expect.arrayContaining(['diff_ab', 'diff_pc']));
    await hide('cost');
    const hiddenRules = (await as('carol').get(`/v1/tables/${tbl.id}/rules`)).body as { rules: { key: string }[] };
    expect(hiddenRules.rules.map((r) => r.key)).not.toContain('diff_ab');
    expect(hiddenRules.rules.map((r) => r.key)).not.toContain('diff_pc');
    const tableDto = (await as('carol').get(`/v1/tables/${tbl.id}`)).body as { columns: { key: string }[] };
    expect(tableDto.columns.map((c) => c.key)).not.toContain('margin');
    // explain on a hidden calc column is refused like a hidden column, and never values the hidden input
    const rid = ((await as('alice').get(`/v1/tables/${tbl.id}/rows`)).body as { rows: { id: string }[] }).rows[0].id;
    const ex = await as('carol').post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: tbl.id, rowId: rid, columnKey: 'margin' });
    expect([ex.status, (ex.body as { code?: string }).code]).toEqual([422, 'hidden_column']);
    expect(JSON.stringify(ex.body)).not.toMatch(/"value":4\b/);
  });

  test('the override makes the calc visible again and audits column.calc_hidden_override; only a table manager may set it', async () => {
    await hide('cost');
    expect((await as('carol').patch(`/v1/columns/${colId('margin')}`).send({ calcHiddenOverride: true })).status).toBe(403);
    expect(await keysSeen()).not.toContain('margin');
    const ok = await as('alice').patch(`/v1/columns/${colId('margin')}`).send({ calcHiddenOverride: true });
    expect(ok.status).toBe(200);
    expect(await keysSeen()).toEqual(expect.arrayContaining(['margin', 'margin2']));
    expect(await keysSeen()).not.toContain('cost');
    const audit = await adminSql<{ data: { columnKey: string; enabled: boolean } }>(
      `select data from public.audit_log where workspace_id = $1 and target_id = $2 and action = 'column.calc_hidden_override'`,
      [ws, colId('margin')],
    );
    expect(audit.map((a) => a.data)).toEqual([expect.objectContaining({ columnKey: 'margin', enabled: true })]);
  });

  test('a non-user actor keeps edit-or-read on every column', async () => {
    await hide('cost');
    const access = await t.app.get(AccessService).effectiveAccess({ workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'r51' } as never, tbl.id);
    expect(access.columns).toMatchObject({ cost: 'edit', margin: 'edit', margin2: 'edit', auto: 'edit' });
  });
});
