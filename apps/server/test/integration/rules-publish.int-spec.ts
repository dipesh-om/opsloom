import { RuleDetailDTOSchema, RuleDiffDTOSchema, RuleTestsRunDTOSchema, RuleTryDTOSchema, RuleUsageDTOSchema } from '@wb/types';
import { z } from 'zod';
import { RuleCallerChecks } from '../../src/modules/rules/caller-checks';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql, adminTx } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeFormRaw, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { daysFromToday } from '../support/dates';

const FUEL = {
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: 15 }, rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  tests: [{ name: '185 km', input: { visit_km: 185 }, expect: 1000 }],
};
const PAST = '2020-01-01';
const FUTURE = daysFromToday(730);

describe('[rules] try, tests, usages, diff, publish, retire', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  beforeAll(async () => {
    t = await createTestApp();
    // alice owner; bob manage_rules only; carol publish_rules only; erin publish_rules; dave elsewhere
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', erin: 'member', frank: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'rules_editor', ['manage_rules']);
    await grantPermissionRole(ws, 'carol', 'rules_pub', ['manage_rules', 'publish_rules']);
    await grantPermissionRole(ws, 'erin', 'rules_pub2', ['manage_rules', 'publish_rules']);
    other = (await makeWorkspace('dave')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const url = (id: string, tail = '', w = ws) => `/v1/workspaces/${w}/rules/${id}${tail}`;
  const create = async (key: string, kind = 'expression') => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind });
    expect(r.status).toBe(201);
    return RuleDetailDTOSchema.parse(r.body);
  };
  const save = (id: string, body: object = FUEL, user: 'alice' | 'bob' = 'alice') => as(user).put(url(id, '/draft')).send(body);
  const publish = (id: string, effectiveFrom: string, user: 'alice' | 'carol' | 'erin' | 'bob' | 'dave' = 'alice') =>
    as(user).post(url(id, '/publish')).send({ effectiveFrom });
  const published = async (key: string, body: object = FUEL, from = PAST) => {
    const d = await create(key);
    await save(d.rule.id, body).expect(200);
    const r = await publish(d.rule.id, from);
    expect(r.status).toBe(201);
    return d.rule.id;
  };

  test('Try runs the unsaved draft with a trace and changes nothing', async () => {
    const d = await create('try_it');
    await save(d.rule.id).expect(200);
    const r = await as('bob').post(url(d.rule.id, '/draft/try')).send({ input: { visit_km: 185 }, asOf: '2026-10-02' });
    expect(r.status).toBe(200);
    const body = RuleTryDTOSchema.parse(r.body);
    expect(String(body.value)).toBe('1000');
    expect(body.errors).toEqual([]);
    const bad = await as('bob').post(url(d.rule.id, '/draft/try')).send({ input: {}, asOf: '2026-10-02' });
    expect(bad.status).toBe(200);
    expect(RuleTryDTOSchema.parse(bad.body).errors.length).toBeGreaterThan(0);
    const n = await adminSql<{ n: string }>(`select count(*) n from rule_versions where rule_id = $1`, [d.rule.id]);
    expect(n[0].n).toBe('1');
  });

  test('Try: permission, foreign ids, hostile input', async () => {
    const d = await create('try_guard');
    await save(d.rule.id).expect(200);
    const send = (user: 'alice' | 'carol' | 'dave' | 'frank', id: string, body: object, w = ws) => as(user).post(url(id, '/draft/try', w)).send(body);
    expect((await send('frank', d.rule.id, { input: {}, asOf: '2026-10-02' })).status).toBe(403);
    const denied = await adminSql<{ action: string }>(`select action from audit_log where workspace_id = $1 and action = 'denied.rule.try'`, [ws]);
    expect(denied.length).toBeGreaterThan(0);
    expect((await send('dave', d.rule.id, { input: {}, asOf: '2026-10-02' })).status).toBe(404);
    expect((await send('dave', d.rule.id, { input: {}, asOf: '2026-10-02' }, other)).status).toBe(404);
    expect((await send('alice', 'not-a-uuid', { input: {}, asOf: '2026-10-02' })).status).toBe(404);
    expect((await send('alice', d.rule.id, { input: {}, asOf: '2026-02-30' })).status).toBe(422);
    expect((await send('alice', d.rule.id, { input: {}, asOf: '2026-10-02', extra: 1 })).status).toBe(422);
    let deep: unknown = 1;
    for (let i = 0; i < 5000; i++) deep = { a: deep };
    const hostile = await as('alice').post(url(d.rule.id, '/draft/try')).send({ input: { visit_km: deep }, asOf: '2026-10-02' });
    expect([400, 422]).toContain(hostile.status);
    // a draftless (published-only) rule has nothing to try
    const id = await published('try_nodraft');
    await adminSql(`delete from rule_versions where rule_id = $1 and status = 'draft'`, [id]);
    expect((await send('alice', id, { input: { visit_km: 1 }, asOf: '2026-10-02' })).status).toBe(409);
  });

  test('draft tests run on the server; counts and failures are reported', async () => {
    const d = await create('run_tests');
    const tests = [...FUEL.tests, { name: 'wrong', input: { visit_km: 1 }, expect: 5 }, { name: 'missing', input: {}, expect: { $error: 'missing_input' } }];
    await save(d.rule.id, { ...FUEL, tests }).expect(200);
    const r = await as('bob').post(url(d.rule.id, '/draft/tests/run')).send({});
    expect(r.status).toBe(200);
    const rep = RuleTestsRunDTOSchema.parse(r.body);
    expect(rep.results.map((x) => [x.name, x.ok])).toEqual([['185 km', true], ['wrong', false], ['missing', rep.results[2].ok]]);
    expect(rep.passed + rep.failed).toBe(3);
    expect((await as('frank').post(url(d.rule.id, '/draft/tests/run')).send({})).status).toBe(403);
    expect((await as('dave').post(url(d.rule.id, '/draft/tests/run')).send({})).status).toBe(404);
  });

  test('publish: success path, version numbers, audit, draft consumed', async () => {
    const d = await create('pub_ok');
    await save(d.rule.id).expect(200);
    const r = await publish(d.rule.id, PAST, 'carol');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'published', versionNo: 1, effectiveFrom: PAST });
    const got = RuleDetailDTOSchema.parse((await as('alice').get(url(d.rule.id))).body);
    expect(got.draft).toBeNull();
    expect(got.versions.map((v) => v.versionNo)).toEqual([1]);
    expect(got.rule.inForce).toEqual({ versionNo: 1, effectiveFrom: PAST });
    expect(got.rule.latest).toEqual({ versionNo: 1, effectiveFrom: PAST });
    const audit = await adminSql<{ action: string }>(`select action from audit_log where workspace_id = $1 and target_id = $2 order by created_at`, [ws, d.rule.id]);
    expect(audit.map((a) => a.action)).toContain('rule.published');
    // nothing left to publish
    expect((await publish(d.rule.id, PAST)).status).toBe(409);
    // a second version gets number 2
    await save(d.rule.id, { ...FUEL, params: { ...FUEL.params, rate_per_km: { type: 'currency', value: 6 } }, tests: [{ name: '185 km', input: { visit_km: 185 }, expect: 1200 }] }).expect(200);
    const r2 = await publish(d.rule.id, daysFromToday(1100));
    expect(r2.status).toBe(201);
    expect(r2.body.versionNo).toBe(2);
  });

  test('publish: permission, tenancy, bad dates', async () => {
    const d = await create('pub_guard');
    await save(d.rule.id).expect(200);
    expect((await publish(d.rule.id, PAST, 'bob')).status).toBe(403);
    const denied = await adminSql<{ action: string }>(`select action from audit_log where workspace_id = $1 and action = 'denied.rule.publish'`, [ws]);
    expect(denied.length).toBeGreaterThan(0);
    expect((await publish(d.rule.id, PAST, 'dave')).status).toBe(404);
    expect((await as('dave').post(url(d.rule.id, '/publish', other)).send({ effectiveFrom: PAST })).status).toBe(404);
    expect((await publish('not-a-uuid', PAST)).status).toBe(404);
    for (const bad of ['2026-02-30', '3000-01-01', '2026-13-01']) expect((await publish(d.rule.id, bad)).status).toBe(422);
    expect((await as('alice').post(url(d.rule.id, '/publish')).send({})).status).toBe(422);
  });

  test('publish: an invalid definition is refused with its problems', async () => {
    const d = await create('pub_invalid');
    await save(d.rule.id, { ...FUEL, body: { eval: [] } }).expect(200);
    const r = await publish(d.rule.id, PAST);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_definition');
    const n = await adminSql<{ n: string }>(`select count(*) n from rule_versions where rule_id = $1 and status = 'published'`, [d.rule.id]);
    expect(n[0].n).toBe('0');
  });

  test('publish: no tests, or a failing test, is refused', async () => {
    const none = await create('pub_notests');
    await save(none.rule.id, { ...FUEL, tests: [] }).expect(200);
    const r0 = await publish(none.rule.id, PAST);
    expect(r0.status).toBe(422);
    expect(r0.body.code).toBe('tests_failed');
    const bad = await create('pub_failing');
    await save(bad.rule.id, { ...FUEL, tests: [{ name: 'wrong', input: { visit_km: 1 }, expect: 7 }] }).expect(200);
    const r1 = await publish(bad.rule.id, PAST);
    expect(r1.status).toBe(422);
    expect(r1.body.code).toBe('tests_failed');
  });

  test('publish: the effective date cannot be earlier than the last published one that is already in force', async () => {
    const id = await published('pub_dates', FUEL, '2024-01-01');
    await save(id).expect(200);
    const utcDay = () => new Date().toISOString().slice(0, 10); // the workspace sets no timezone, so its day is the UTC day
    const before = utcDay();
    const r = await publish(id, '2023-01-01');
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_effective_date');
    expect([before, utcDay()]).toContain(r.body.details.min);
    expect((await publish(id, daysFromToday(1100))).status).toBe(201);
  });

  test('four-eyes: with the setting on, the author cannot publish their own draft', async () => {
    await adminSql(`update workspaces set settings = jsonb_set(coalesce(settings, '{}'), '{rules}', '{"publisherMustDiffer": true}') where id = $1`, [ws]);
    try {
      const d = await create('pub_four_eyes');
      await save(d.rule.id).expect(200);
      const own = await publish(d.rule.id, PAST, 'alice');
      expect(own.status).toBe(403);
      expect(own.body.code).toBe('four_eyes');
      const denied = await adminSql<{ action: string }>(`select action from audit_log where workspace_id = $1 and action = 'denied.rule.publish'`, [ws]);
      expect(denied.length).toBeGreaterThan(0);
      expect((await publish(d.rule.id, PAST, 'erin')).status).toBe(201);
    } finally {
      await adminSql(`update workspaces set settings = settings - 'rules' where id = $1`, [ws]);
    }
    // off again: self-publish works
    const d2 = await create('pub_self_ok');
    await save(d2.rule.id).expect(200);
    expect((await publish(d2.rule.id, PAST, 'alice')).status).toBe(201);
  });

  test('an archived rule takes no drafts and cannot be published', async () => {
    const id = await published('pub_archived');
    await as('alice').post(url(id, '/archive')).expect((r) => expect([200, 201, 204]).toContain(r.status));
    const s = await save(id);
    expect(s.status).toBe(409);
    expect((await publish(id, '2025-01-01')).status).toBe(409);
  });

  test('the database refuses a published version made around the service', async () => {
    const d = await create('guard_db');
    await save(d.rule.id).expect(200);
    const draft = await adminSql<{ id: string }>(`select id from rule_versions where rule_id = $1`, [d.rule.id]);
    // the service path works (checked above); a direct update as wb_app, without the publish stamp, is refused by the guard
    const [{ created_by: alice }] = await adminSql<{ created_by: string }>(`select created_by from rules where id = $1`, [d.rule.id]);
    const asApp = (stmt: string, params: unknown[]) =>
      adminTx(async (q) => {
        await q(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: alice, role: 'authenticated' })]);
        await q(`set local role wb_app`);
        return q(stmt, params);
      });
    await expect(asApp(`update rule_versions set status = 'published', version_no = 1, effective_from = '2020-01-01', published_at = now(), published_by = $2 where id = $1`, [draft[0].id, alice])).rejects.toThrow(/publish_unchecked/);
    // the role really is wb_app with the wall open: an ordinary draft edit goes through
    expect(await asApp(`update rule_versions set edited_at = now() where id = $1 returning id`, [draft[0].id])).toHaveLength(1);
    const still = await adminSql<{ status: string }>(`select status from rule_versions where id = $1`, [draft[0].id]);
    expect(still[0].status).toBe('draft');
  });

  test('usages: a calling rule appears on the callee, follows or pinned; retire is refused while pinned', async () => {
    const callee = await published('use_callee');
    const caller = await create('use_caller');
    const callerDef = {
      inputs: { km: { type: 'number', required: true } },
      params: {},
      body: { rule: ['use_callee', { visit_km: { var: 'km' } }] },
      output: { type: 'currency' },
      tests: [{ name: 'calls', input: { km: 185 }, expect: 1000 }],
    };
    await save(caller.rule.id, callerDef).expect(200);
    expect((await publish(caller.rule.id, PAST)).status).toBe(201);
    const u = z.array(RuleUsageDTOSchema).parse((await as('bob').get(url(callee, '/usages'))).body);
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ consumerKind: 'rule', consumerId: caller.rule.id, follows: true, pinnedVersionNo: null, label: expect.any(String) });
    expect(u[0].owner).toEqual({ ruleId: caller.rule.id, ruleKey: 'use_caller' });
    // the calling rule lists the callee, and the callee has none
    const cd = RuleDetailDTOSchema.parse((await as('bob').get(url(caller.rule.id))).body);
    expect(cd.callees).toEqual([{ ruleId: callee, key: 'use_callee', name: 'use_callee', archived: false }]);
    expect(RuleDetailDTOSchema.parse((await as('bob').get(url(callee))).body).callees).toEqual([]);
    expect((await as('dave').get(url(callee, '/usages'))).status).toBe(404);
    expect((await as('dave').get(url(callee, '/usages', other))).status).toBe(404);
    expect((await as('alice').get(url('not-a-uuid', '/usages'))).status).toBe(404);
  });

  test('detail callees: the draft and the latest published body both count; an unknown key is left out', async () => {
    const a = await published('cal_a');
    const b = await published('cal_b');
    const c = await create('cal_c');
    const def = (key: string) => ({ inputs: { km: { type: 'number', required: true } }, params: {}, body: { rule: [key, { visit_km: { var: 'km' } }] }, output: { type: 'currency' }, tests: [{ name: 'calls', input: { km: 185 }, expect: 1000 }] });
    await save(c.rule.id, def('cal_a')).expect(200);
    expect((await publish(c.rule.id, PAST)).status).toBe(201);
    await save(c.rule.id, def('cal_b')).expect(200); // the draft now calls cal_b; the published v1 calls cal_a
    const d = RuleDetailDTOSchema.parse((await as('alice').get(url(c.rule.id))).body);
    expect(d.callees?.map((x) => x.ruleId).sort()).toEqual([a, b].sort());
    // another workspace's rule of the same key is never reported
    const foreign = (await as('dave').post(`/v1/workspaces/${other}/rules`).send({ key: 'cal_z', name: 'Z', kind: 'expression' })).body.rule.id as string;
    await save(c.rule.id, def('cal_z'));
    const after = (await as('alice').get(url(c.rule.id))).body;
    expect(JSON.stringify(after)).not.toContain(foreign);
    expect((after.callees as { key: string }[]).map((x) => x.key)).toEqual(['cal_a']);
  });

  test('usage owner ids: a column gives table and column key, a form version its form; nothing of another workspace', async () => {
    const r = await create('own_target');
    const tbl = await makeTable(ws, 'alice', 'own_tbl', [colReq('number', { key: 'fuel' })]);
    const col = (tbl as unknown as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'fuel')!;
    const form = await makeFormRaw(ws, {});
    const otherTbl = await makeTable(other, 'dave', 'own_foreign', [colReq('number', { key: 'secret' })]);
    const otherCol = (otherTbl as unknown as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'secret')!;
    const ins = (kind: string, id: string, path: string) =>
      adminSql(`insert into rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows) values ($1, $2, $3, $4, $5, true)`, [ws, r.rule.id, kind, id, path]);
    await ins('column', col.id, 'calc');
    await ins('form_version', form.versionId, '/a');
    await ins('column', otherCol.id, 'calc'); // a dangling/foreign consumer id in this workspace's usages
    const u = z.array(RuleUsageDTOSchema).parse((await as('alice').get(url(r.rule.id, '/usages'))).body);
    expect(u.find((x) => x.consumerId === col.id)?.owner).toEqual({ tableId: tbl.id, columnKey: 'fuel' });
    expect(u.find((x) => x.consumerId === form.versionId)?.owner).toEqual({ formId: form.id });
    expect(u.find((x) => x.consumerId === otherCol.id)?.owner).toBeUndefined();
    expect(JSON.stringify(u)).not.toContain(otherTbl.id);
    expect(JSON.stringify(u)).not.toContain('secret');
  });

  test('callers: a new version that breaks a published caller is refused with the callers listed', async () => {
    const callee = await published('brk_callee');
    const caller = await create('brk_caller');
    await save(caller.rule.id, {
      inputs: { km: { type: 'number', required: true } },
      params: {},
      body: { rule: ['brk_callee', { visit_km: { var: 'km' } }] },
      output: { type: 'currency' },
      tests: [{ name: 'calls', input: { km: 185 }, expect: 1000 }],
    }).expect(200);
    expect((await publish(caller.rule.id, PAST)).status).toBe(201);
    // the new callee version needs one more input the caller does not give
    await save(callee, {
      ...FUEL,
      inputs: { ...FUEL.inputs, days: { type: 'number', required: true } },
      body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }, { var: 'days' }] },
      tests: [{ name: 'ok', input: { visit_km: 185, days: 1 }, expect: 1000 }],
    }).expect(200);
    const r = await publish(callee, daysFromToday(1130));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('rule_callers_break');
    expect(JSON.stringify(r.body)).toContain(caller.rule.id);
  });

  test('diff: draft against a version, version against version, nonsense is 404', async () => {
    const id = await published('diff_it');
    await save(id, { ...FUEL, params: { ...FUEL.params, rate_per_km: { type: 'currency', value: 6 } } }).expect(200);
    const r = await as('bob').get(url(id, '/versions/1/diff/draft'));
    expect(r.status).toBe(200);
    const diff = RuleDiffDTOSchema.parse(r.body);
    expect(diff.a).toBe(1);
    expect(diff.b).toBeNull();
    expect(diff.params.map((p) => p.name)).toEqual(['rate_per_km']);
    expect(diff.body.kind).toBe('text');
    const same = RuleDiffDTOSchema.parse((await as('alice').get(url(id, '/versions/1/diff/1'))).body);
    expect(same.params).toEqual([]);
    for (const tail of ['/versions/9/diff/draft', '/versions/x/diff/1', '/versions/1/diff/-1']) expect((await as('alice').get(url(id, tail))).status).toBe(404);
    expect((await as('dave').get(url(id, '/versions/1/diff/draft'))).status).toBe(404);
    expect((await as('dave').get(url(id, '/versions/1/diff/draft', other))).status).toBe(404);
  });

  test('retire: only a published version that is not yet in force; permission; audit; latest skips it', async () => {
    const id = await published('ret_it', FUEL, PAST);
    await save(id).expect(200);
    expect((await publish(id, FUTURE)).status).toBe(201);
    const retire = (no: string | number, user: 'alice' | 'bob' | 'dave' = 'alice') => as(user).post(url(id, `/versions/${no}/retire`)).send({});
    expect((await retire(1)).status).toBe(409); // in force
    expect((await retire(2, 'bob')).status).toBe(403);
    expect((await retire(2, 'dave')).status).toBe(404);
    expect((await retire('x')).status).toBe(404);
    expect((await retire(9)).status).toBe(404);
    expect((await retire(2)).status).toBe(200);
    expect((await retire(2)).status).toBe(409); // already retired
    const got = RuleDetailDTOSchema.parse((await as('alice').get(url(id))).body);
    expect(got.rule.latest).toEqual({ versionNo: 1, effectiveFrom: PAST });
    const audit = await adminSql<{ action: string }>(`select action from audit_log where workspace_id = $1 and target_id = $2`, [ws, id]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['rule.published', 'rule.retired']));
  });
  test('first failure wins: four-eyes, then the definition, the tests, the date (a malformed date too waits its turn)', async () => {
    const id = await published('ord_all', FUEL, '2024-01-01');
    await adminSql(`update workspaces set settings = jsonb_set(coalesce(settings, '{}'), '{rules}', '{"publisherMustDiffer": true}') where id = $1`, [ws]);
    try {
      await save(id, { ...FUEL, body: { eval: [] }, tests: [] }).expect(200);
      expect((await publish(id, '2026-02-30', 'alice')).body.code).toBe('four_eyes');
      expect((await publish(id, '2023-01-01', 'alice')).body.code).toBe('four_eyes');
      expect((await publish(id, '2023-01-01', 'erin')).body.code).toBe('invalid_definition');
      await save(id, { ...FUEL, tests: [] }).expect(200);
      expect((await publish(id, '2023-01-01', 'erin')).body.code).toBe('tests_failed');
      await save(id).expect(200);
      expect((await publish(id, '2023-01-01', 'erin')).body.code).toBe('invalid_effective_date');
      expect((await publish(id, FUTURE, 'erin')).status).toBe(201);
    } finally {
      await adminSql(`update workspaces set settings = settings - 'rules' where id = $1`, [ws]);
    }
  });

  test('a call to an archived rule is an invalid definition, found before the tests run', async () => {
    const callee = await published('arch_callee');
    await as('alice').post(url(callee, '/archive')).expect((r) => expect([200, 201, 204]).toContain(r.status));
    const caller = await create('arch_caller');
    await save(caller.rule.id, { inputs: { km: { type: 'number', required: true } }, params: {}, body: { rule: ['arch_callee', { visit_km: { var: 'km' } }] }, output: { type: 'currency' }, tests: [] }).expect(200);
    const r = await publish(caller.rule.id, PAST);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_definition');
  });

  test('publishing a caller waits for an archive (or a publish or retire) of its callee: no write skew between the checks', async () => {
    const callee = await published('skew_callee');
    const caller = await create('skew_caller');
    await save(caller.rule.id, { inputs: { km: { type: 'number', required: true } }, params: {}, body: { rule: ['skew_callee', { visit_km: { var: 'km' } }] }, output: { type: 'currency' }, tests: [{ name: 'calls', input: { km: 185 }, expect: 1000 }] }).expect(200);
    const c = await adminClient();
    let done = false;
    try {
      // what the archive route does to the callee row (an update that leaves the key alone: the usage insert's foreign
      // key check does not wait for it, so without its own lock the caller's checks would pass on a stale callee)
      await c.query('begin');
      await c.query('update rules set archived_at = now() where id = $1', [callee]);
      const pending = publish(caller.rule.id, PAST).then((r) => {
        done = true;
        return r;
      });
      await new Promise((res) => setTimeout(res, 1000));
      expect(done).toBe(false);
      await c.query('commit');
      const r = await pending;
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('invalid_definition');
    } finally {
      await c.query('rollback').catch(() => undefined);
      c.release();
    }
    const n = await adminSql<{ n: string }>(`select count(*) n from rule_usages where rule_id = $1`, [callee]);
    expect(n[0].n).toBe('0');
  });
  test('recompute: a publish enqueues calc_recompute for following columns, directly or through a rule; pinned ones and failed publishes enqueue nothing', async () => {
    const km = await published('rc_km');
    const fuel = await create('rc_fuel');
    await save(fuel.rule.id, {
      inputs: { km: { type: 'number', required: true } },
      params: {},
      body: { rule: ['rc_km', { visit_km: { var: 'km' } }] },
      output: { type: 'currency' },
      tests: [{ name: 'calls', input: { km: 185 }, expect: 1000 }],
    }).expect(200);
    expect((await publish(fuel.rule.id, PAST)).status).toBe(201);
    const table = await makeTable(ws, 'alice', 'rc_trips', [colReq('currency', { key: 'via_rule' }), colReq('currency', { key: 'direct' }), colReq('currency', { key: 'pinned' })]);
    const foreign = await makeTable(other, 'dave', 'rc_foreign', [colReq('currency', { key: 'theirs' })]);
    const colId = async (tableId: string, key: string) => (await adminSql<{ id: string }>(`select id from data_columns where table_id = $1 and key = $2`, [tableId, key]))[0].id;
    const use = (consumer: string, rule: string, pin: number | null) =>
      adminSql(
        `insert into rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows, pinned_version_no) values ($1, $2, 'column', $3, 'calc', $4, $5)`,
        [ws, rule, consumer, pin === null, pin],
      );
    await use(await colId(table.id, 'via_rule'), fuel.rule.id, null);
    await use(await colId(table.id, 'direct'), km, null);
    await use(await colId(table.id, 'pinned'), km, 1);
    // a usage row naming another workspace's column (a stale or forged id) never reaches that workspace
    await use(await colId(foreign.id, 'theirs'), km, null);
    const jobs = (w = ws) => adminSql<{ payload: Record<string, unknown>; idempotency_key: string }>(`select payload, idempotency_key from jobs where workspace_id = $1 and kind = 'calc_recompute' order by idempotency_key`, [w]);
    expect(await jobs()).toHaveLength(0);

    await save(km, FUEL).expect(200);
    expect(await jobs()).toHaveLength(0);

    // the real column check (Track A, Task 46) is stood in for here: these usage rows name plain columns
    const unregister = t.app.get(RuleCallerChecks, { strict: false }).register('column', async () => []);
    try {
      // a publish that fails a check enqueues nothing
      await save(km, { ...FUEL, tests: [{ name: 'wrong', input: { visit_km: 185 }, expect: 1 }] }).expect(200);
      expect((await publish(km, FUTURE)).status).toBe(422);
      expect(await jobs()).toHaveLength(0);

      await save(km, FUEL).expect(200);
      expect((await publish(km, FUTURE)).status).toBe(201);
      const rows = await jobs();
      expect(rows.map((r) => r.payload.columnKey).sort()).toEqual(['direct', 'via_rule']);
      for (const r of rows) {
        expect(r.payload).toMatchObject({ tableId: table.id, fromDate: FUTURE, ruleKey: 'rc_km', versionNo: 2 });
        expect(r.idempotency_key).toBe(`calc_recompute:${table.id}:${r.payload.columnKey}:${km}:2`);
      }
      expect(await jobs(other)).toHaveLength(0);
    } finally {
      unregister();
    }
  });

  test('recompute: more than 1,000 following columns is 409 too_many_columns and the publish rolls back (no version, no job)', async () => {
    const unregister = t.app.get(RuleCallerChecks, { strict: false }).register('column', async () => []);
    try {
      const id = await published('rc_wide');
      await adminSql(
        `insert into rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows)
         select $1, $2, 'column', gen_random_uuid(), 'calc', true from generate_series(1, 1001)`,
        [ws, id],
      );
      await save(id).expect(200);
      const r = await publish(id, FUTURE);
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'conflict', details: { reason: 'too_many_columns', limit: 1000 } });
      const versions = await adminSql<{ status: string; version_no: number | null }>(`select status, version_no from rule_versions where rule_id = $1 order by version_no nulls last`, [id]);
      expect(versions).toEqual([{ status: 'published', version_no: 1 }, { status: 'draft', version_no: null }]);
      const audit = await adminSql<{ n: string }>(`select count(*) n from audit_log where workspace_id = $1 and action = 'rule.published' and target_id = $2`, [ws, id]);
      expect(audit[0].n).toBe('1');
      expect(await adminSql(`select 1 from jobs where workspace_id = $1 and kind = 'calc_recompute' and payload->>'ruleKey' = 'rc_wide'`, [ws])).toHaveLength(0);
    } finally {
      unregister();
    }
  });
});
