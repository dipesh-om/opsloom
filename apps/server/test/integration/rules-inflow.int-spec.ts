import { RuleDetailDTOSchema, type InflowSync, type TableDTO } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { InflowLimits, DEFAULT_INFLOW_LIMITS } from '../../src/modules/inflow/runtime/http';
import { signBody } from '../../src/modules/inflow/webhook/webhook-auth';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { makeConnection, makeSync } from '../support/inflow';

// Track R Task 53: rule filters, rule and expression transforms and the sync evaluation date, through the webhook route
// (the same mapping the page worker uses), with a calculated column on the target.

const PAST = '2020-01-01';
// A later version cannot start before today (spec 5.6), so the dates the tests need are relative to the day they run: `LATER` is
// tomorrow in UTC, valid for the UTC and Kolkata workspaces these specs use; the others are offsets from one fixed clock reading, so
// a run that crosses midnight UTC keeps the same relationship between records and the version boundary.
const NOW = Date.now();
const dayAt = (offset: number): string => new Date(NOW + offset * 86_400_000).toISOString().slice(0, 10);
const LATER = dayAt(1);
const IS_SITE_VISIT = {
  inputs: { service_uuid: { type: 'text', required: true } },
  params: { rentals: { type: { list: 'text' }, value: ['svc-rental'] } },
  body: { in: [{ var: 'service_uuid' }, { param: 'rentals' }] },
  output: { type: 'boolean' },
  tests: [{ name: 'rental', input: { service_uuid: 'svc-rental' }, expect: true }],
};
const BUSINESS_DAY = {
  inputs: { at: { type: 'datetime', required: true } },
  params: { zone: { type: 'text', value: 'Asia/Kolkata' }, cutoff_minutes: { type: 'number', value: 240 } },
  body: { local_date: [{ add_minutes: [{ var: 'at' }, { '-': [0, { param: 'cutoff_minutes' }] }] }, { param: 'zone' }] },
  output: { type: 'date' },
  tests: [{ name: '02:30 IST', input: { at: '2026-09-10T21:00:00.000Z' }, asOf: '2026-09-10', expect: '2026-09-10' }],
};
const rate = (times: number) => ({
  inputs: { value: { type: 'number', required: true } },
  params: {},
  body: { '*': [{ var: 'value' }, times] },
  output: { type: 'number' },
  tests: [{ name: 'x', input: { value: 1 }, expect: times }],
});
const POSITIVE = {
  inputs: { val: { type: 'number', required: true } },
  params: {},
  body: { '>': [{ var: 'val' }, 0] },
  output: { type: 'boolean' },
  tests: [{ name: 'one', input: { val: 1 }, expect: true }],
};
const BELOW_CAP = { ...POSITIVE, body: { '<': [{ var: 'val' }, 100000] }, tests: [{ name: 'one', input: { val: 1 }, expect: true }] };
const AS_TEXT = {
  inputs: { value: { type: 'number', required: true } },
  params: {},
  body: { cat: [{ var: 'value' }, ''] },
  output: { type: 'text' },
  tests: [{ name: 'x', input: { value: 1 }, expect: '1' }],
};

describe('[rules] inflow filters, transforms and the sync evaluation date', () => {
  let t: TestApp;
  let ws: string;
  let conn: string;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, webhookIpPerMinute: 1_000_000 } }] });
    ws = (await makeWorkspace('alice')).id;
    conn = (await makeConnection(ws, { connectorKey: 'webhook', name: 'Hook', config: {} }, { by: 'alice' })).id;
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
    await publishRule('is_site_visit', IS_SITE_VISIT);
    await publishRule('business_day', BUSINESS_DAY);
    await publishRule('as_text', AS_TEXT);
    await publishRule('fare_positive', POSITIVE);
    await publishRule('fare_below_cap', BELOW_CAP);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function publishRule(key: string, body: object, from = PAST, existing?: string): Promise<string> {
    let id = existing;
    if (!id) {
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
      expect(c.status).toBe(201);
      id = RuleDetailDTOSchema.parse(c.body).rule.id;
    }
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: from });
    expect({ status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ status: 201, body: null });
    return id;
  }

  /** A table, a webhook sync over it and its secret. */
  async function setup(name: string, columns: ReturnType<typeof colReq>[], sync: (cols: Record<string, string>) => Partial<Parameters<typeof makeSync>[2]>): Promise<{ table: TableDTO; s: InflowSync; secret: string; rows: () => Promise<Record<string, unknown>[]> }> {
    const table = await makeTable(ws, 'alice', name, [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }), ...columns]);
    const cols = Object.fromEntries(table.columns.map((c) => [c.key, c.id]));
    const s = await makeSync(table.id, conn, { name: `Hook ${++seq}`, stream: 'payload', trigger: 'webhook', mode: 'incremental', upsertKeyColumnId: cols.ext_id!, ...sync(cols) }, { by: 'alice' });
    const secret = ((await as('alice').post(`/v1/inflow/syncs/${s.id}/webhook-secret`).expect(201)).body as { secret: string }).secret;
    const meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    const phys = (k: string): string => `"${meta.columnsByKey.get(k)!.physicalName}"`;
    const keys = table.columns.map((c) => c.key);
    const rows = () => adminSql<Record<string, unknown>>(`select ${keys.map((k) => `${phys(k)}::text as "${k}"`).join(', ')} from ${meta.schema}.${meta.physicalName} order by 1`);
    return { table, s, secret, rows };
  }
  const post = (s: InflowSync, secret: string, records: object[]) => {
    const body = JSON.stringify(records);
    return http().post(`/v1/inflow/webhooks/${s.id}`).set('content-type', 'application/json').set('x-wb-signature', `sha256=${signBody(Buffer.from(body), secret)}`).send(body);
  };
  const usages = (syncId: string) => adminSql<{ consumer_path: string; key: string }>(`select u.consumer_path, r.key from rule_usages u join rules r on r.id = u.rule_id where u.workspace_id = $1 and u.consumer_kind = 'sync' and u.consumer_id = $2 order by 1`, [ws, syncId]);

  test('[rules] an is_site_visit filter skips non-rental records and the sync is a recorded usage of the rule', async () => {
    const f = await setup('rentals', [], (c) => ({
      filters: { rule: ['is_site_visit', { service_uuid: { var: 'service' } }] },
      mapping: [{ source: '$.id', columnId: c.ext_id! }],
    }));
    expect(await usages(f.s.id)).toEqual([{ consumer_path: 'filters', key: 'is_site_visit' }]);
    const r = await post(f.s, f.secret, [{ id: 'a', service: 'svc-rental' }, { id: 'b', service: 'svc-go' }, { id: 'c', service: 'svc-rental' }]).expect(202);
    expect(r.body).toEqual({ inserted: 2, updated: 0, unchanged: 0, failed: 0 });
    expect((await f.rows()).map((x) => x.ext_id)).toEqual(['a', 'c']);
  });

  test('[rules] an expression transform turns the negative cash_collected into a positive one', async () => {
    const f = await setup('cash', [colReq('number', { key: 'cash_collected', label: 'Cash' })], (c) => ({
      mapping: [{ source: '$.id', columnId: c.ext_id! }, { source: '$.cash', columnId: c.cash_collected!, transform: { expression: { '-': [0, { var: 'value' }] } } }],
    }));
    const r = await post(f.s, f.secret, [{ id: 'a', cash: -250 }, { id: 'b', cash: -0.5 }]).expect(202);
    expect(r.body).toEqual({ inserted: 2, updated: 0, unchanged: 0, failed: 0 });
    expect((await f.rows()).map((x) => [x.ext_id, x.cash_collected])).toEqual([['a', '250'], ['b', '0.5']]);
  });

  test('[rules] a business_day calc column puts a 02:30 IST trip on the previous day', async () => {
    const f = await setup('trips', [colReq('datetime', { key: 'at', label: 'At' }), colReq('date', { key: 'day', label: 'Day', calc: { rule: 'business_day', pin: null, inputs: { at: { column: 'at' } }, asOf: null } })], (c) => ({
      mapping: [{ source: '$.id', columnId: c.ext_id! }, { source: '$.at', columnId: c.at! }],
    }));
    const r = await post(f.s, f.secret, [{ id: 'a', at: '2026-09-10T21:00:00.000Z' }, { id: 'b', at: '2026-09-10T12:00:00.000Z' }]).expect(202);
    expect(r.body).toMatchObject({ inserted: 2, failed: 0 });
    expect((await f.rows()).map((x) => [x.ext_id, x.day])).toEqual([['a', '2026-09-10'], ['b', '2026-09-10']]);
  });

  test('[rules] the sync asOf picks the rule version in force on each record date, a datetime read in the workspace zone', async () => {
    await adminSql(`update workspaces set settings = settings || jsonb_build_object('timezone', 'Asia/Kolkata'::text) where id = $1`, [ws]);
    const id = await publishRule('rate', rate(1), PAST);
    await publishRule('rate', rate(2), LATER, id);
    const f = await setup('rates', [colReq('number', { key: 'amount', label: 'Amount' })], (c) => ({
      asOf: '$.at',
      mapping: [{ source: '$.id', columnId: c.ext_id! }, { source: '$.n', columnId: c.amount!, transform: { rule: 'rate' } }],
    }));
    expect(f.s.asOf).toBe('$.at');
    // 20:00 UTC the day before LATER is 01:30 on LATER in Kolkata: version 2 applies
    const r = await post(f.s, f.secret, [
      { id: 'a', n: 10, at: `${dayAt(0)}T20:00:00.000Z` },
      { id: 'b', n: 10, at: `${dayAt(0)}T10:00:00.000Z` },
      { id: 'c', n: 10, at: dayAt(15) },
      { id: 'd', n: 10, at: dayAt(-16) },
    ]).expect(202);
    expect(r.body).toEqual({ inserted: 4, updated: 0, unchanged: 0, failed: 0 });
    expect((await f.rows()).map((x) => [x.ext_id, x.amount])).toEqual([['a', '20'], ['b', '10'], ['c', '20'], ['d', '10']]);
    expect(await usages(f.s.id)).toEqual([{ consumer_path: 'mapping[1].transform', key: 'rate' }]);
    await adminSql(`update workspaces set settings = settings - 'timezone' where id = $1`, [ws]);
  });

  test('[rules] a transform error is a per-column record error and the run is partial', async () => {
    const f = await setup('errs', [colReq('number', { key: 'amount', label: 'Amount' })], (c) => ({
      mapping: [{ source: '$.id', columnId: c.ext_id! }, { source: '$.n', columnId: c.amount!, transform: { expression: { '/': [1, { var: 'value' }] } } }],
    }));
    const r = await post(f.s, f.secret, [{ id: 'a', n: 4 }, { id: 'b', n: 0 }]).expect(202);
    expect(r.body).toMatchObject({ inserted: 1, failed: 1 });
  });

  test('[rules] saving refuses an unknown rule, a rule whose output does not fit the column, and a bad asOf path', async () => {
    const table = await makeTable(ws, 'alice', 'refused', [colReq('text', { key: 'ext_id', unique: true }), colReq('number', { key: 'amount' })]);
    const id = (k: string) => table.columns.find((c) => c.key === k)!.id;
    const body = (over: object) => ({ connectionId: conn, name: `bad ${++seq}`, stream: 'payload', params: {}, filters: null, trigger: 'webhook', scheduleCron: null, mode: 'incremental', cursorField: null, onDelete: 'keep', enabled: true, upsertKeyColumnId: id('ext_id'), mapping: [], ...over });
    const save = (over: object) => as('alice').post(`/v1/tables/${table.id}/inflow/syncs`).send(body(over));
    const unknown = await save({ mapping: [{ source: '$.n', columnId: id('amount'), transform: { rule: 'nope' } }] });
    expect(unknown.status).toBe(422);
    const mismatch = await save({ mapping: [{ source: '$.n', columnId: id('amount'), transform: { rule: 'as_text', inputs: { value: { input: 'value' } } } }] });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body).toMatchObject({ code: 'type_mismatch' });
    const path = await save({ asOf: 'at' });
    expect(path.status).toBe(422);
    const filter = await save({ filters: { rule: ['nope', {}] } });
    expect(filter.status).toBe(422);
    const noSyncs = await adminSql<{ n: string }>(`select count(*) n from inflow_syncs where table_id = $1`, [table.id]);
    expect(noSyncs[0]!.n).toBe('0');
  });

  test('[rules] a filter whose rule has no version in force on the record date is a record error and the page still lands', async () => {
    await publishRule('later_rule', IS_SITE_VISIT, LATER);
    const f = await setup('unresolvable', [colReq('date', { key: 'day', label: 'Day' })], (c) => ({
      asOf: '$.day',
      filters: { rule: ['later_rule', { service_uuid: { var: 'service' } }] },
      mapping: [{ source: '$.id', columnId: c.ext_id! }],
    }));
    const r = await post(f.s, f.secret, [{ id: 'a', service: 'svc-rental', day: dayAt(10) }, { id: 'b', service: 'svc-rental', day: dayAt(-60) }, { id: 'c', service: 'svc-go', day: dayAt(10) }]).expect(202);
    expect(r.body).toEqual({ inserted: 1, updated: 0, unchanged: 0, failed: 1 });
    expect((await f.rows()).map((x) => x.ext_id)).toEqual(['a']);
  });

  test('[rules] rule calls in a rule transform input expr are recorded as usages, and a code rule there is refused at save and in a preview override', async () => {
    await publishRule('twice', rate(2));
    const f = await setup('exprusage', [colReq('number', { key: 'amount', label: 'Amount' })], (c) => ({
      mapping: [{ source: '$.id', columnId: c.ext_id! }, { source: '$.n', columnId: c.amount!, transform: { rule: 'rate', inputs: { value: { expr: { rule: ['twice', { value: { var: 'value' } }] } } } } }],
    }));
    // one usage row per consumer path and rule: the transform's own rule and the one its input expression calls
    expect((await usages(f.s.id)).map((u) => u.key).sort()).toEqual(['rate', 'twice']);
    const codeId = await publishRule('code_like', rate(1));
    await adminSql(`update rules set kind = 'code' where workspace_id = $1 and id = $2`, [ws, codeId]);
    const via = { source: '$.n', columnId: f.table.columns.find((c) => c.key === 'amount')!.id, transform: { rule: 'rate', inputs: { value: { expr: { rule: ['code_like', { value: { var: 'value' } }] } } } } };
    const idOf = f.table.columns.find((c) => c.key === 'ext_id')!.id;
    const patch = await as('alice').patch(`/v1/inflow/syncs/${f.s.id}`).send({ mapping: [{ source: '$.id', columnId: idOf }, via] });
    expect(patch.status).toBe(422);
    const prev = await as('alice').post(`/v1/inflow/syncs/${f.s.id}/preview`).send({ overrides: { mapping: [{ source: '$.id', columnId: idOf }, via] } });
    expect(prev.status).toBe(422);
    const badPath = await as('alice').post(`/v1/inflow/syncs/${f.s.id}/preview`).send({ overrides: { asOf: 'at' } });
    expect(badPath.status).toBe(422);
  });

  test('[rules] a rule transform pinned to a since-retired version does not fail an unrelated PATCH, and a number rule may feed a text column', async () => {
    const id = await publishRule('retire_me', rate(3));
    await publishRule('retire_me', rate(4), LATER, id);
    const f = await setup('retired', [colReq('number', { key: 'amount', label: 'Amount' }), colReq('text', { key: 'label', label: 'Label' })], (c) => ({
      mapping: [{ source: '$.id', columnId: c.ext_id! }, { source: '$.n', columnId: c.amount!, transform: { rule: 'retire_me', pin: 1 } }, { source: '$.n', columnId: c.label!, transform: { rule: 'rate' } }],
    }));
    // the API refuses to retire a pinned version (409), so the retired state is set directly: it is what a sync meets after the pin outlives its version
    await adminSql(`update rule_versions set status = 'retired' where workspace_id = $1 and rule_id = $2 and version_no = 1`, [ws, id]);
    await as('alice').patch(`/v1/inflow/syncs/${f.s.id}`).send({ name: 'renamed' }).expect(200);
    const r = await post(f.s, f.secret, [{ id: 'a', n: 2 }]).expect(202);
    expect(r.body).toMatchObject({ inserted: 0, failed: 1 }); // the retired pin is a record error at run time
  });

  test('[rules] the preview of a trip record shows business_day and a failing warn check, and writes nothing', async () => {
    const f = await setup('trip_preview', [colReq('datetime', { key: 'at', label: 'At' }), colReq('number', { key: 'fare', label: 'Fare' }), colReq('date', { key: 'day', label: 'Day', calc: { rule: 'business_day', pin: null, inputs: { at: { column: 'at' } }, asOf: null } })], (c) => ({
      mapping: [{ source: '$.id', columnId: c.ext_id! }, { source: '$.at', columnId: c.at! }, { source: '$.fare', columnId: c.fare! }],
    }));
    await as('alice').patch(`/v1/tables/${f.table.id}`).send({ checks: [{ key: 'fare_positive', label: 'Fare positive', rule: 'fare_positive', inputs: { val: { column: 'fare' } }, severity: 'warn', message: 'Fare is not positive', columns: ['fare'] }] }).expect(200);
    const r = await as('alice').post(`/v1/inflow/syncs/${f.s.id}/preview`).send({ sample: [{ id: 'a', at: '2026-09-10T21:00:00.000Z', fare: 0 }, { id: 'b', at: '2026-09-10T12:00:00.000Z', fare: 90 }] }).expect(201);
    const rows = (r.body as { rows: { calc: Record<string, unknown>; checks: unknown[] }[] }).rows;
    expect(rows[0]!.calc).toEqual({ day: '2026-09-10' });
    expect(rows[0]!.checks).toEqual([{ key: 'fare_positive', ok: false, severity: 'warn', message: 'Fare is not positive' }]);
    expect(rows[1]!.checks).toEqual([{ key: 'fare_positive', ok: true, severity: 'warn', message: 'Fare is not positive' }]);
    expect(await f.rows()).toEqual([]);
  });

  test('[rules] a warn check lands the row (an exception, not an error) and a block check makes the record an error of a real run', async () => {
    const f = await setup('trip_checks', [colReq('number', { key: 'fare', label: 'Fare' })], (c) => ({
      mapping: [{ source: '$.id', columnId: c.ext_id! }, { source: '$.fare', columnId: c.fare! }],
    }));
    await as('alice')
      .patch(`/v1/tables/${f.table.id}`)
      .send({
        checks: [
          { key: 'fare_set', label: 'Fare set', rule: 'fare_positive', inputs: { val: { column: 'fare' } }, severity: 'warn', message: 'Fare is not positive', columns: ['fare'] },
          { key: 'fare_sane', label: 'Fare sane', rule: 'fare_below_cap', inputs: { val: { column: 'fare' } }, severity: 'block', message: 'Fare is absurd', columns: ['fare'] },
        ],
      })
      .expect(200);
    const r = await post(f.s, f.secret, [{ id: 'a', fare: 0 }, { id: 'b', fare: 500000 }, { id: 'c', fare: 80 }]).expect(202);
    expect(r.body).toEqual({ inserted: 2, updated: 0, unchanged: 0, failed: 1, exceptions: 1 });
    expect((await f.rows()).map((x) => x.ext_id)).toEqual(['a', 'c']);
  });

  test('[rules] deleting a sync removes its rule usages', async () => {
    const f = await setup('gone', [], (c) => ({ filters: { rule: ['is_site_visit', { service_uuid: { var: 'service' } }] }, mapping: [{ source: '$.id', columnId: c.ext_id! }] }));
    expect(await usages(f.s.id)).toHaveLength(1);
    await as('alice').delete(`/v1/inflow/syncs/${f.s.id}`).expect(204);
    expect(await usages(f.s.id)).toHaveLength(0);
  });
});
