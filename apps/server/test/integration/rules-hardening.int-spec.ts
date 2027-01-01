import { RuleDetailDTOSchema, RuleUsageDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { RuleCallerChecks } from '../../src/modules/rules/caller-checks';
import { adminClient, adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const FUEL = {
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: 15 }, rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  tests: [{ name: '185 km', input: { visit_km: 185 }, expect: 1000 }],
};
const PAST = '2020-01-01';
const FUTURE = '2030-01-01';
type U = 'alice' | 'bob' | 'carol' | 'erin' | 'dave';

describe('[rules] hardening (PR #79 follow-up): four-eyes over every editor', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  beforeAll(async () => {
    t = await createTestApp();
    // alice owner; bob manage_rules only; carol and erin manage and publish; dave in another workspace
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', erin: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'rules_editor', ['manage_rules']);
    await grantPermissionRole(ws, 'carol', 'rules_pub', ['manage_rules', 'publish_rules']);
    await grantPermissionRole(ws, 'erin', 'rules_pub2', ['manage_rules', 'publish_rules']);
    other = (await makeWorkspace('dave')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const url = (id: string, tail = '') => `/v1/workspaces/${ws}/rules/${id}${tail}`;
  const create = async (key: string, user: U = 'alice') => {
    const r = await as(user).post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
    expect(r.status).toBe(201);
    return RuleDetailDTOSchema.parse(r.body).rule.id;
  };
  const save = (id: string, user: U, body: object = FUEL) => as(user).put(url(id, '/draft')).send(body);
  const publish = (id: string, user: U, from = PAST) => as(user).post(url(id, '/publish')).send({ effectiveFrom: from });
  const editors = async (id: string) =>
    (await adminSql<{ editors: string[] }>(`select editors from rule_versions where rule_id = $1 and status = 'draft'`, [id]))[0]?.editors ?? [];
  const uid = async (name: U) => SEED.users[name];
  const setting = (on: boolean) =>
    adminSql(on ? `update workspaces set settings = jsonb_set(coalesce(settings, '{}'), '{rules}', '{"publisherMustDiffer": true}') where id = $1` : `update workspaces set settings = settings - 'rules' where id = $1`, [ws]);

  test('every editor is refused, not just the last: A edits, B edits, A publishes -> 403', async () => {
    await setting(true);
    try {
      const id = await create('fe_two');
      await save(id, 'alice').expect(200);
      await save(id, 'carol', { ...FUEL, tests: [...FUEL.tests, { name: 'zero', input: { visit_km: 0 }, expect: 75 }] }).expect(200);
      expect((await editors(id)).length).toBe(2);
      const a = await publish(id, 'alice');
      expect(a.status).toBe(403);
      expect(a.body.code).toBe('four_eyes');
      expect((await publish(id, 'carol')).status).toBe(403);
      expect((await publish(id, 'erin')).status).toBe(201); // never edited
    } finally {
      await setting(false);
    }
  });

  test('a save that changes nothing adds no editor: B re-saves unchanged, B may still publish; A may not', async () => {
    await setting(true);
    try {
      const id = await create('fe_nochange');
      await save(id, 'alice').expect(200);
      const before = await adminSql<{ edited_by: string; edited_at: string }>(`select edited_by, edited_at from rule_versions where rule_id = $1 and status = 'draft'`, [id]);
      const again = await save(id, 'carol'); // the same body, params, tests, output; same name (not sent)
      expect(again.status).toBe(200);
      const same = await save(id, 'carol', { ...FUEL, name: 'fe_nochange' }); // same name sent again
      expect(same.status).toBe(200);
      expect(await editors(id)).toEqual([await uid('alice')]);
      const after = await adminSql<{ edited_by: string; edited_at: string }>(`select edited_by, edited_at from rule_versions where rule_id = $1 and status = 'draft'`, [id]);
      expect(after).toEqual(before); // the row was not touched
      expect(again.body.draft.editedBy).toBe(before[0].edited_by);
      expect((await publish(id, 'alice')).status).toBe(403);
      expect((await publish(id, 'carol')).status).toBe(201);
    } finally {
      await setting(false);
    }
  });

  test('a changed name or description is an edit (the rule header is part of what a save changes)', async () => {
    await setting(true);
    try {
      const id = await create('fe_name');
      await save(id, 'alice').expect(200);
      await save(id, 'carol', { ...FUEL, name: 'A new name' }).expect(200);
      expect((await editors(id)).length).toBe(2);
      expect((await publish(id, 'carol')).status).toBe(403);
      expect((await publish(id, 'erin')).status).toBe(201);
    } finally {
      await setting(false);
    }
  });

  test('re-saving by the same editor adds nobody twice; a different body by an editor keeps the set', async () => {
    const id = await create('fe_set');
    await save(id, 'alice', { ...FUEL, params: { ...FUEL.params, rate_per_km: { type: 'currency', value: 6 } } }).expect(200);
    await save(id, 'alice').expect(200);
    await save(id, 'bob', { ...FUEL, tests: [] }).expect(200);
    await save(id, 'alice').expect(200);
    expect((await editors(id)).sort()).toEqual([await uid('alice'), await uid('bob')].sort());
  });

  test('a new draft starts over: editors reset after a publish; the old publisher may publish the next one', async () => {
    await setting(true);
    try {
      const id = await create('fe_reset');
      await save(id, 'alice').expect(200);
      expect((await publish(id, 'erin')).status).toBe(201);
      expect(await editors(id)).toEqual([]); // no draft yet
      await save(id, 'carol').expect(200);
      expect(await editors(id)).toEqual([await uid('carol')]);
      expect((await publish(id, 'carol', FUTURE)).status).toBe(403);
      expect((await publish(id, 'erin', FUTURE)).status).toBe(201); // erin published v1 but never edited this draft
    } finally {
      await setting(false);
    }
  });

  test('setting off: anyone may publish, whoever edited', async () => {
    const id = await create('fe_off');
    await save(id, 'alice').expect(200);
    await save(id, 'carol', { ...FUEL, tests: [...FUEL.tests, { name: 'zero', input: { visit_km: 0 }, expect: 75 }] }).expect(200);
    expect((await publish(id, 'alice')).status).toBe(201);
  });

  test('audit keeps no bodies and counts the editors; the published version keeps its editors frozen', async () => {
    const id = await create('fe_audit');
    await save(id, 'alice').expect(200);
    await save(id, 'carol', { ...FUEL, tests: [...FUEL.tests, { name: 'zero', input: { visit_km: 0 }, expect: 75 }] }).expect(200);
    expect((await publish(id, 'erin')).status).toBe(201);
    const a = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and target_id = $2 and action = 'rule.published'`, [ws, id]);
    expect(a[0].data).toMatchObject({ key: 'fe_audit', versionNo: 1, editorCount: 2 });
    expect(JSON.stringify(a[0].data)).not.toContain('visit_km');
    const v = await adminSql<{ editors: string[] }>(`select editors from rule_versions where rule_id = $1 and status = 'published'`, [id]);
    expect(v[0].editors.length).toBe(2);
    await expect(adminSql(`update rule_versions set editors = '{}' where rule_id = $1 and status = 'published'`, [id])).rejects.toThrow(/not_draft/);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Retire re-checks the callers and enqueues the recompute (spec §6.4/§6.6)
  // ---------------------------------------------------------------------------------------------------------------
  const BONUS_DEF = {
    ...FUEL,
    inputs: { ...FUEL.inputs, bonus: { type: 'currency', required: false, default: 0 } },
    body: { '+': [FUEL.body, { var: 'bonus' }] },
    tests: [{ name: 'bonus', input: { visit_km: 185, bonus: 5 }, expect: 1005 }],
  };
  const callerDef = (callee: string, args: Record<string, unknown>, expected = 1000) => ({
    inputs: { km: { type: 'number', required: true } },
    params: {},
    body: { rule: [callee, args] },
    output: { type: 'currency' },
    tests: [{ name: 'calls', input: { km: 185 }, expect: expected }],
  });
  const retire = (id: string, no: number, user: U = 'alice') => as(user).post(url(id, `/versions/${no}/retire`)).send({});
  const rjobs = (key: string) =>
    adminSql<{ payload: Record<string, unknown>; idempotency_key: string }>(`select payload, idempotency_key from jobs where workspace_id = $1 and kind = 'calc_recompute' and payload->>'ruleKey' = $2 order by idempotency_key`, [ws, key]);
  const statusOf = async (id: string, no: number) => (await adminSql<{ status: string }>(`select status from rule_versions where rule_id = $1 and version_no = $2`, [id, no]))[0].status;

  /** callee `key`: v1 from PAST, v2 (adds an optional input `bonus`) from FUTURE. */
  const twoVersions = async (key: string) => {
    const id = await create(key);
    await save(id, 'alice').expect(200);
    expect((await publish(id, 'alice')).status).toBe(201);
    await save(id, 'alice', BONUS_DEF).expect(200);
    expect((await publish(id, 'alice', FUTURE)).status).toBe(201);
    return id;
  };

  test('retire: a caller that was published against the retired version and would break is refused with 422 rule_callers_break, and nothing changes', async () => {
    const callee = await twoVersions('rt_callee');
    const caller = await create('rt_caller');
    // the caller uses the new input, so it can only take effect from the day v2 does
    await save(caller, 'alice', callerDef('rt_callee', { visit_km: { var: 'km' }, bonus: 5 }, 1005)).expect(200);
    expect((await publish(caller, 'alice', FUTURE)).status).toBe(201);
    const r = await retire(callee, 2);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('rule_callers_break');
    const breaks = (r.body.details as { callers: { kind: string; id: string; path: string; problems: { code: string }[] }[] }).callers;
    expect(breaks).toEqual([expect.objectContaining({ kind: 'rule', id: caller, path: 'v1', problems: [expect.objectContaining({ code: 'unknown_input' })] })]);
    expect(await statusOf(callee, 2)).toBe('published');
    const audit = await adminSql(`select 1 from audit_log where workspace_id = $1 and target_id = $2 and action = 'rule.retired'`, [ws, callee]);
    expect(audit).toHaveLength(0);
    // the caller itself can be retired first (it is not yet in force); then the callee may go
    expect((await retire(caller, 1)).status).toBe(200);
    expect((await retire(callee, 2)).status).toBe(200);
    expect(await statusOf(callee, 2)).toBe('retired');
  });

  test('retire: a caller that does not depend on the retired version does not block it', async () => {
    const callee = await twoVersions('rt_ok_callee');
    const caller = await create('rt_ok_caller');
    await save(caller, 'alice', callerDef('rt_ok_callee', { visit_km: { var: 'km' } })).expect(200);
    expect((await publish(caller, 'alice', PAST)).status).toBe(201);
    const r = await retire(callee, 2);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'retired', versionNo: 2 });
  });

  test('retire: no version left in force from that day, with a follower, is refused too (fail closed); with none it is allowed', async () => {
    const lonely = await create('rt_lonely');
    await save(lonely, 'alice').expect(200);
    expect((await publish(lonely, 'alice', FUTURE)).status).toBe(201); // the first version may take any date
    const caller = await create('rt_lonely_caller');
    await save(caller, 'alice', callerDef('rt_lonely', { visit_km: { var: 'km' } })).expect(200);
    expect((await publish(caller, 'alice', FUTURE)).status).toBe(201);
    const r = await retire(lonely, 1);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('rule_callers_break');
    expect((r.body.details as { callers: { id: string; problems: { code: string }[] }[] }).callers).toEqual([expect.objectContaining({ id: caller, problems: [expect.objectContaining({ code: 'no_version_in_force' })] })]);
    expect((await retire(caller, 1)).status).toBe(200);
    expect((await retire(lonely, 1)).status).toBe(200);
  });

  test('retire: a consumer kind with no registered check fails closed (unchecked); once it registers, the retire enqueues calc_recompute from the retired date', async () => {
    const km = await twoVersions('rt_km');
    const fuel = await create('rt_fuel');
    await save(fuel, 'alice', callerDef('rt_km', { visit_km: { var: 'km' } })).expect(200);
    expect((await publish(fuel, 'alice')).status).toBe(201);
    const table = await makeTable(ws, 'alice', 'rt_trips', [colReq('currency', { key: 'via_rule' }), colReq('currency', { key: 'direct' }), colReq('currency', { key: 'pinned' })]);
    const foreign = await makeTable(other, 'dave', 'rt_foreign', [colReq('currency', { key: 'theirs' })]);
    const colId = async (tableId: string, key: string) => (await adminSql<{ id: string }>(`select id from data_columns where table_id = $1 and key = $2`, [tableId, key]))[0].id;
    const use = (consumer: string, rule: string, pin: number | null) =>
      adminSql(`insert into rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows, pinned_version_no) values ($1, $2, 'column', $3, 'calc', $4, $5)`, [ws, rule, consumer, pin === null, pin]);
    await use(await colId(table.id, 'via_rule'), fuel, null);
    await use(await colId(table.id, 'direct'), km, null);
    await use(await colId(table.id, 'pinned'), km, 1);
    await use(await colId(foreign.id, 'theirs'), km, null); // a forged/stale id of another workspace's column

    // `column` has a registered check now (the calc module's), so the fail-closed kind is `sync`, which nothing registers yet
    const [syncUsage] = await adminSql<{ id: string }>(
      `insert into rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows, pinned_version_no) values ($1, $2, 'sync', gen_random_uuid(), 'mapping[0].transform', true, null) returning id`,
      [ws, km],
    );
    try {
      const blocked = await retire(km, 2);
      expect(blocked.status).toBe(422);
      expect(blocked.body.code).toBe('rule_callers_break');
      const kinds = (blocked.body.details as { callers: { kind: string; problems: { code: string }[] }[] }).callers;
      expect(kinds.filter((b) => b.kind === 'sync').map((b) => b.problems[0].code)).toEqual(['unchecked']);
      expect(await statusOf(km, 2)).toBe('published');
      expect(await rjobs('rt_km')).toHaveLength(0);
    } finally {
      await adminSql(`delete from rule_usages where id = $1`, [syncUsage!.id]);
    }

    const unregister = t.app.get(RuleCallerChecks, { strict: false }).register('column', async () => []);
    try {
      expect((await retire(km, 2, 'bob')).status).toBe(403);
      expect(await rjobs('rt_km')).toHaveLength(0);
      const ok = await retire(km, 2);
      expect(ok.status).toBe(200);
      const rows = await rjobs('rt_km');
      // the two following columns (directly and through rt_fuel); the pinned and the foreign column get nothing
      expect(rows.map((r) => r.payload.columnKey).sort()).toEqual(['direct', 'via_rule']);
      for (const r of rows) {
        // from the day the retired version would have taken effect; versionNo is the version now in force from then on
        expect(r.payload).toMatchObject({ tableId: table.id, fromDate: FUTURE, ruleKey: 'rt_km', versionNo: 1 });
        expect(r.idempotency_key).toBe(`calc_recompute:${table.id}:${r.payload.columnKey}:${km}:1:retire:2`);
      }
      expect((await rjobs('rt_km')).length).toBe(2);
      expect(await adminSql(`select 1 from jobs where workspace_id = $1 and kind = 'calc_recompute' and payload->>'tableId' = $2`, [other, foreign.id])).toHaveLength(0);
      const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and target_id = $2 and action = 'rule.retired'`, [ws, km]);
      expect(audit).toHaveLength(1);
      expect(audit[0].data).toMatchObject({ key: 'rt_km', versionNo: 2, effectiveFrom: FUTURE });
    } finally {
      unregister();
    }
  });

  test('retire: more than 1,000 following columns is 409 too_many_columns and the retire rolls back', async () => {
    const unregister = t.app.get(RuleCallerChecks, { strict: false }).register('column', async () => []);
    try {
      const id = await twoVersions('rt_wide');
      await adminSql(`insert into rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows) select $1, $2, 'column', gen_random_uuid(), 'calc', true from generate_series(1, 1001)`, [ws, id]);
      const r = await retire(id, 2);
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'conflict', details: { reason: 'too_many_columns' } });
      expect(await statusOf(id, 2)).toBe('published');
      expect(await adminSql(`select 1 from audit_log where workspace_id = $1 and target_id = $2 and action = 'rule.retired'`, [ws, id])).toHaveLength(0);
    } finally {
      unregister();
    }
  });

  test('retire: the existing refusals still come first and keep their codes (in force, pinned, not published, foreign)', async () => {
    const id = await twoVersions('rt_codes');
    expect((await retire(id, 1)).body.details).toMatchObject({ reason: 'in_force' });
    expect((await as('dave').post(`/v1/workspaces/${ws}/rules/${id}/versions/2/retire`).send({})).status).toBe(404);
    expect((await as('dave').post(`/v1/workspaces/${other}/rules/${id}/versions/2/retire`).send({})).status).toBe(404);
    expect((await retire(id, 7)).status).toBe(404);
    expect((await retire(id, 2)).status).toBe(200);
    expect((await retire(id, 2)).body.details).toMatchObject({ reason: 'not_published' });
  });

  test('retire locks the rules the retired and remaining versions call, like publish does (it waits for a change of the callee)', async () => {
    const y = await create('rt_lock_y');
    await save(y, 'alice').expect(200);
    expect((await publish(y, 'alice')).status).toBe(201);
    const id = await create('rt_lock_x');
    await save(id, 'alice', callerDef('rt_lock_y', { visit_km: { var: 'km' } })).expect(200);
    expect((await publish(id, 'alice')).status).toBe(201);
    await save(id, 'alice', callerDef('rt_lock_y', { visit_km: { var: 'km' } })).expect(200);
    expect((await publish(id, 'alice', FUTURE)).status).toBe(201);
    const c = await adminClient();
    let done = false;
    try {
      await c.query('begin');
      await c.query('update rules set archived_at = now() where id = $1', [y]);
      const pending = retire(id, 2).then((r) => {
        done = true;
        return r;
      });
      await new Promise((res) => setTimeout(res, 1000));
      expect(done).toBe(false);
      await c.query('commit');
      expect((await pending).status).toBe(200);
    } finally {
      await c.query('rollback').catch(() => undefined);
      c.release();
    }
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Usages hide what the viewer cannot see (hardening 3)
  // ---------------------------------------------------------------------------------------------------------------
  test('usages: a column or table the viewer cannot see keeps its entry but has no label, no owner and hidden: true', async () => {
    const id = await create('us_rule');
    await save(id, 'alice').expect(200);
    expect((await publish(id, 'alice')).status).toBe(201);
    const open = await makeTable(ws, 'alice', 'us_open', [colReq('currency', { key: 'shown' }), colReq('currency', { key: 'secret' })]);
    const closed = await makeTable(ws, 'alice', 'us_closed', [colReq('currency', { key: 'anyval' })]);
    const colId = async (tableId: string, key: string) => (await adminSql<{ id: string }>(`select id from data_columns where table_id = $1 and key = $2`, [tableId, key]))[0].id;
    for (const [tableId, key] of [[open.id, 'shown'], [open.id, 'secret'], [closed.id, 'anyval']] as const) {
      await adminSql(`insert into rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows) values ($1, $2, 'column', $3, 'calc', true)`, [ws, id, await colId(tableId, key)]);
    }
    const roles = ['member', 'rules_editor'];
    const list = async (user: U) => {
      const r = await as(user).get(url(id, '/usages'));
      expect(r.status).toBe(200);
      return RuleUsageDTOSchema.array().parse(r.body);
    };
    const byLabel = (rows: Awaited<ReturnType<typeof list>>) => rows.map((r) => r.label).sort((a, b) => String(a).localeCompare(String(b)));
    const seeAll = await list('bob');
    expect(seeAll).toHaveLength(3);
    expect(seeAll.every((r) => r.hidden === undefined && r.owner !== undefined && r.label !== null)).toBe(true);

    for (const role of roles) await setColumnLevel(ws, open.id, 'secret', role, 'hidden');
    for (const role of roles) await setGrant(ws, closed.id, role, []);
    try {
      const rows = await list('bob');
      expect(rows).toHaveLength(3); // the entries stay
      const hidden = rows.filter((r) => r.hidden === true);
      expect(hidden).toHaveLength(2);
      for (const h of hidden) {
        expect(h.label).toBeNull();
        expect(h.owner).toBeUndefined();
        expect(h.consumerPath).toBe('');
        expect(Object.keys(h).sort()).toEqual(['consumerId', 'consumerKind', 'consumerPath', 'follows', 'hidden', 'label', 'pinnedVersionNo']);
      }
      const shown = rows.filter((r) => r.hidden === undefined);
      expect(shown).toHaveLength(1);
      expect(shown[0].owner).toMatchObject({ tableId: open.id, columnKey: 'shown' });
      expect(byLabel(rows).filter((l) => l !== null)).toHaveLength(1);
      const text = JSON.stringify(rows);
      expect(text).not.toContain(closed.id);
      expect(text).not.toContain('secret');
      // someone who sees everything still gets everything
      expect((await list('alice')).every((r) => r.hidden === undefined && r.label !== null && r.owner !== undefined)).toBe(true);
    } finally {
      for (const role of roles) await setColumnLevel(ws, open.id, 'secret', role, 'edit');
      await adminSql(`delete from table_access where table_id = $1`, [closed.id]);
    }
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Regression: the effective date stays required, also when every version is retired (hardening 5)
  // ---------------------------------------------------------------------------------------------------------------
  test('an effective date is required to publish even when every version is retired; the date is then free (nothing is published)', async () => {
    const id = await create('ed_all_retired');
    await save(id, 'alice').expect(200);
    expect((await publish(id, 'alice', FUTURE)).status).toBe(201);
    expect((await retire(id, 1)).status).toBe(200); // the only version, not in force yet, nobody follows it
    expect(await adminSql(`select 1 from rule_versions where rule_id = $1 and status = 'published'`, [id])).toHaveLength(0);
    await save(id, 'alice', { ...FUEL, tests: [...FUEL.tests, { name: 'zero', input: { visit_km: 0 }, expect: 75 }] }).expect(200);
    for (const body of [{}, { effectiveFrom: null }, { effectiveFrom: '' }, { effectiveFrom: 'soon' }]) {
      const r = await as('alice').post(url(id, '/publish')).send(body);
      expect(r.status).toBe(422);
    }
    expect(await adminSql(`select 1 from rule_versions where rule_id = $1 and status = 'published'`, [id])).toHaveLength(0);
    const ok = await publish(id, 'alice', PAST);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ versionNo: 2, effectiveFrom: PAST });
  });
});
