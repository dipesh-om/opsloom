import { RuleDetailDTOSchema, RuleDTOSchema, RuleDraftSaveDTOSchema } from '@wb/types';
import type { Transaction } from 'kysely';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import { RuleResolver } from '../../src/modules/rules/rule-resolver';
import { SEED } from '../support/tokens';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const FUEL = {
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: 15 }, rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  tests: [{ name: '185 km', input: { visit_km: 185 }, expect: 1000 }],
};

describe('[rules] RulesModule crud', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  beforeAll(async () => {
    t = await createTestApp();
    // carol: plain member (no rules permission); bob: member with manage_rules only
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'rules_editor', ['manage_rules']);
    other = (await makeWorkspace('dave')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const create = async (key: string, kind = 'expression') => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind });
    expect(r.status).toBe(201);
    return RuleDetailDTOSchema.parse(r.body);
  };

  test('create, get, list; key rules', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'travel_allowance', name: 'Fuel', kind: 'expression' }).expect(201);
    const d = RuleDetailDTOSchema.parse(r.body);
    expect(d.draft?.status).toBe('draft');
    expect(d.draft?.versionNo).toBeNull();
    expect(d.versions).toEqual([]);
    expect(d.rule).toMatchObject({ key: 'travel_allowance', kind: 'expression', workspaceId: ws, inForce: null, latest: null, usageCount: 0 });
    expect(d.rule.draft).toMatchObject({ id: d.draft?.id });

    const dup = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'travel_allowance', name: 'x', kind: 'expression' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('duplicate_key');
    for (const key of ['Fuel', 'a', 'has space', '1abc']) {
      const bad = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: 'x', kind: 'expression' });
      expect(bad.status).toBe(422);
      expect(bad.body.code).toBe('invalid_key');
    }
    expect((await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'k_kind', name: 'x', kind: 'sheet' })).body.code).toBe('validation_failed');

    const got = await as('carol').get(`/v1/workspaces/${ws}/rules/${d.rule.id}`).expect(200);
    expect(RuleDetailDTOSchema.parse(got.body).rule.id).toBe(d.rule.id);

    await create('billable_km', 'decision_table');
    await create('tip_split', 'term_list');
    await create('score_code', 'code');
    const all = z.array(RuleDTOSchema).parse((await as('carol').get(`/v1/workspaces/${ws}/rules`).expect(200)).body);
    expect(all.map((x) => x.key)).toEqual(['billable_km', 'score_code', 'tip_split', 'travel_allowance']);
    const tables = z.array(RuleDTOSchema).parse((await as('carol').get(`/v1/workspaces/${ws}/rules?kind=decision_table`)).body);
    expect(tables.map((x) => x.key)).toEqual(['billable_km']);
    const found = z.array(RuleDTOSchema).parse((await as('carol').get(`/v1/workspaces/${ws}/rules?q=TIP`)).body);
    expect(found.map((x) => x.key)).toEqual(['tip_split']);
    expect((await as('carol').get(`/v1/workspaces/${ws}/rules?kind=nonsense`)).status).toBe(422);
  });

  test('each kind starts with a draft that has no problems', async () => {
    for (const kind of ['expression', 'decision_table', 'term_list', 'code']) {
      const d = await create(`start_${kind}`, kind);
      expect(d.rule.draft?.problems).toBe(0);
      expect(d.draft?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test('draft autosave returns problems, last edit wins', async () => {
    const d = await create('autosave');
    const first = await as('alice').put(`/v1/workspaces/${ws}/rules/${d.rule.id}/draft`).send({ ...FUEL, name: 'Fuel v1' }).expect(200);
    const saved = RuleDraftSaveDTOSchema.parse(first.body);
    expect(saved.draft.id).toBe(d.draft?.id);
    expect(saved.problems).toEqual([]);
    const hash1 = saved.draft.contentHash;

    // a broken body saves anyway, with problems
    const broken = await as('alice').put(`/v1/workspaces/${ws}/rules/${d.rule.id}/draft`).send({ ...FUEL, body: { eval: [] } }).expect(200);
    const b = RuleDraftSaveDTOSchema.parse(broken.body);
    expect(b.problems.length).toBeGreaterThan(0);
    expect(b.draft.contentHash).not.toBe(hash1);

    await as('alice').put(`/v1/workspaces/${ws}/rules/${d.rule.id}/draft`).send({ ...FUEL, description: 'second' }).expect(200);
    const got = RuleDetailDTOSchema.parse((await as('alice').get(`/v1/workspaces/${ws}/rules/${d.rule.id}`)).body);
    expect(got.draft?.body).toEqual(FUEL.body);
    expect(got.draft?.contentHash).toBe(hash1);
    expect(got.rule.description).toBe('second');
    expect(got.rule.name).toBe('Fuel v1');
    expect(got.rule.draft?.problems).toBe(0);
    expect(got.rule.testsCount).toBe(1);
    // still one draft row
    const n = await adminSql<{ n: string }>(`select count(*) n from rule_versions where rule_id = $1`, [d.rule.id]);
    expect(n[0].n).toBe('1');

    expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${d.rule.id}/draft`).send({ inputs: {} })).status).toBe(422);
  });

  test('a draft is created from the latest published version when there is none', async () => {
    const d = await create('republish');
    const hash = 'h'.repeat(64);
    await adminSql(`delete from rule_versions where rule_id = $1`, [d.rule.id]);
    await adminSql(
      `insert into rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at)
       values ($1, $2, 1, 'published', '2026-01-01', $3, $4, $5, $6, $7, $8, now())`,
      [ws, d.rule.id, JSON.stringify(FUEL.inputs), JSON.stringify(FUEL.params), JSON.stringify(FUEL.body), JSON.stringify(FUEL.output), JSON.stringify(FUEL.tests), hash],
    );
    const before = RuleDetailDTOSchema.parse((await as('alice').get(`/v1/workspaces/${ws}/rules/${d.rule.id}`)).body);
    expect(before.draft).toBeNull();
    expect(before.versions.map((v) => v.versionNo)).toEqual([1]);
    expect(before.rule.inForce).toEqual({ versionNo: 1, effectiveFrom: '2026-01-01' });
    expect(before.rule.latest).toEqual({ versionNo: 1, effectiveFrom: '2026-01-01' });
    const saved = RuleDraftSaveDTOSchema.parse((await as('alice').put(`/v1/workspaces/${ws}/rules/${d.rule.id}/draft`).send({ ...FUEL, params: { ...FUEL.params, base_km_per_day: { type: 'number', value: 20 } } })).body);
    expect(saved.draft.versionNo).toBeNull();
    expect(saved.draft.status).toBe('draft');
    const after = RuleDetailDTOSchema.parse((await as('alice').get(`/v1/workspaces/${ws}/rules/${d.rule.id}`)).body);
    expect(after.versions).toHaveLength(1);
    expect(after.versions[0].params).toEqual(FUEL.params); // the published one is untouched
  });

  test('manage_rules is required; denied attempts are audited', async () => {
    const r = await as('carol').post(`/v1/workspaces/${ws}/rules`).send({ key: 'carols_rule', name: 'C', kind: 'expression' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_rules' } });
    const audit = await adminSql<{ action: string }>(`select action from audit_log where workspace_id = $1 and action = 'denied.rule.create'`, [ws]);
    expect(audit.length).toBeGreaterThanOrEqual(1);

    const d = await create('guarded');
    const put = await as('carol').put(`/v1/workspaces/${ws}/rules/${d.rule.id}/draft`).send(FUEL);
    expect(put.status).toBe(403);
    expect(put.body.code).toBe('missing_permission');
    expect((await as('carol').post(`/v1/workspaces/${ws}/rules/${d.rule.id}/archive`)).status).toBe(403);
    // bob holds manage_rules (not publish_rules) and can create and edit
    const b = await as('bob').post(`/v1/workspaces/${ws}/rules`).send({ key: 'bobs_rule', name: 'B', kind: 'expression' });
    expect(b.status).toBe(201);
    expect((await as('bob').put(`/v1/workspaces/${ws}/rules/${b.body.rule.id}/draft`).send(FUEL)).status).toBe(200);
  });

  test('audit rule.created and rule.archived; archive refused while in use', async () => {
    const d = await create('to_archive');
    const used = await create('in_use');
    await adminSql(
      `insert into rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows) values ($1, $2, 'column', $3, 'calc', true)`,
      [ws, used.rule.id, randomUUID()],
    );
    const refused = await as('alice').post(`/v1/workspaces/${ws}/rules/${used.rule.id}/archive`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('conflict');
    expect(RuleDetailDTOSchema.parse((await as('alice').get(`/v1/workspaces/${ws}/rules/${used.rule.id}`)).body).rule.usageCount).toBe(1);

    const ok = await as('alice').post(`/v1/workspaces/${ws}/rules/${d.rule.id}/archive`).expect(200);
    expect(RuleDTOSchema.parse(ok.body).archivedAt).not.toBeNull();
    const events = await adminSql<{ action: string; data: unknown }>(
      `select action, data from audit_log where workspace_id = $1 and target_id = $2 order by created_at`, [ws, d.rule.id]);
    expect(events.map((e) => e.action)).toEqual(['rule.created', 'rule.archived']);
    expect(events[0].data).toMatchObject({ key: 'to_archive', kind: 'expression' });
  });

  test('a hostile draft body (very deep, or huge) is refused or saved without blocking the server', async () => {
    const d = await create('hostile');
    // raw JSON text: the test client could not stringify these either
    const { body: _b, tests: _t, ...rest } = FUEL;
    const head = JSON.stringify(rest).slice(0, -1);
    const deepBody = `${head},"tests":[],"body":${'['.repeat(100_000)}1${']'.repeat(100_000)}}`;
    expect(deepBody.length).toBeGreaterThan(200_000);
    const t0 = Date.now();
    const put = (raw: string) =>
      as('alice').put(`/v1/workspaces/${ws}/rules/${d.rule.id}/draft`).set('content-type', 'application/json').send(raw);
    const r = await put(deepBody);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
    const deepTests = `${head},"body":1,"tests":[{"name":"x","input":{"x":${'{"a":'.repeat(100_000)}1${'}'.repeat(100_000)}},"expect":1}]}`;
    expect(deepTests.length).toBeGreaterThan(500_000);
    const r2 = await put(deepTests);
    expect(r2.status).toBe(422);
    // wide but shallow: 60k nodes saves, with a size problem, in reasonable time
    const wide = { '+': Array.from({ length: 60_000 }, (_, i) => i) };
    const r3 = await as('alice').put(`/v1/workspaces/${ws}/rules/${d.rule.id}/draft`).send({ ...FUEL, body: wide });
    expect(r3.status).toBe(200);
    expect(RuleDraftSaveDTOSchema.parse(r3.body).problems.length).toBeGreaterThan(0);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect((await as('alice').get(`/v1/workspaces/${ws}/rules/${d.rule.id}`)).status).toBe(200);
  });

  test('the version in force in a rule list is the one of today in the workspace time zone', async () => {
    const d = await create('zoned');
    await adminSql(`delete from rule_versions where rule_id = $1`, [d.rule.id]);
    // a zone whose date differs from UTC's right now: +14 after 10:00 UTC, -12 before 12:00 UTC
    const now = new Date();
    const tz = now.getUTCHours() >= 12 ? 'Pacific/Kiritimati' : 'Etc/GMT+12';
    const day = (z: string) => new Intl.DateTimeFormat('en-CA', { timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    const local = day(tz);
    const utc = day('UTC');
    expect(local).not.toBe(utc);
    const second = local > utc ? local : utc; // v2 starts on the later of the two dates
    for (const [no, from] of [[1, '2026-01-01'], [2, second]] as const) {
      await adminSql(
        `insert into rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at)
         values ($1, $2, $3, 'published', $4, '{}', '{}', '1', '{"type":"number"}', '[]', $5, now())`,
        [ws, d.rule.id, no, from, `zoned-${no}`],
      );
    }
    const prev = await adminSql<{ settings: unknown }>(`select settings from workspaces where id = $1`, [ws]);
    await adminSql(`update workspaces set settings = settings || jsonb_build_object('timezone', $2::text) where id = $1`, [ws, tz]);
    try {
      const got = RuleDetailDTOSchema.parse((await as('alice').get(`/v1/workspaces/${ws}/rules/${d.rule.id}`)).body);
      expect(got.rule.inForce?.versionNo).toBe(second <= local ? 2 : 1);
    } finally {
      await adminSql(`update workspaces set settings = $2 where id = $1`, [ws, JSON.stringify(prev[0].settings)]);
    }
  });

  test('another workspace never sees a rule; ids that are not UUIDs are 404', async () => {
    const d = await create('walled');
    expect((await as('dave').get(`/v1/workspaces/${other}/rules/${d.rule.id}`)).status).toBe(404);
    expect((await as('dave').put(`/v1/workspaces/${other}/rules/${d.rule.id}/draft`).send(FUEL)).status).toBe(404);
    expect((await as('dave').post(`/v1/workspaces/${other}/rules/${d.rule.id}/archive`)).status).toBe(404);
    expect((await as('dave').get(`/v1/workspaces/${other}/rules`)).body).toEqual([]);
    expect((await as('dave').get(`/v1/workspaces/${ws}/rules/${d.rule.id}`)).status).toBe(404);
    expect((await as('alice').get(`/v1/workspaces/${ws}/rules/not-a-uuid`)).status).toBe(404);
    expect((await as('alice').get(`/v1/workspaces/${ws}/rules/${randomUUID()}`)).status).toBe(404);
    // the same key is free in the other workspace
    expect((await as('dave').post(`/v1/workspaces/${other}/rules`).send({ key: 'walled', name: 'W', kind: 'expression' })).status).toBe(201);
  });
});

describe('[rules] RuleResolver', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let db: DbService;
  let resolver: RuleResolver;
  const ctxOf = (workspaceId: string, user: 'alice' | 'dave'): TenantContext => ({
    workspaceId,
    actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} },
    requestId: `req-${user}`,
  });
  const inTx = <T>(workspaceId: string, user: 'alice' | 'dave', fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> =>
    db.withTenant(ctxOf(workspaceId, user), fn);

  /** A rule with published versions given as [versionNo, effectiveFrom, status, body]. */
  async function seed(workspaceId: string, key: string, versions: [number, string, string, unknown][]): Promise<string> {
    const [{ id }] = await adminSql<{ id: string }>(
      `insert into rules (workspace_id, key, name, kind) values ($1, $2, $2, 'expression') returning id`, [workspaceId, key]);
    for (const [no, from, status, body] of versions) {
      await adminSql(
        `insert into rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at)
         values ($1, $2, $3, $4, $5, '{}', '{}', $6, '{"type":"number"}', '[]', $7, now())`,
        [workspaceId, id, no, status, from, JSON.stringify(body), `${key}-${no}`]);
    }
    return id;
  }

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    resolver = t.app.get(RuleResolver);
    ws = (await makeWorkspace('alice')).id;
    other = (await makeWorkspace('dave')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('latest effective date on or before D; ties to the higher version; retired ignored', async () => {
    await seed(ws, 'travel_allowance', [
      [1, '2026-01-01', 'published', 1],
      [2, '2026-10-02', 'published', { '+': [1, 1] }],
      [3, '2026-10-02', 'published', { '+': [1, 2] }],
      [4, '2026-11-01', 'retired', { '+': [1, 3] }],
    ]);
    const at = (d: string) => inTx(ws, 'alice', (tx) => resolver.versionInForce(tx, ws, 'travel_allowance', d));
    expect((await at('2026-09-30'))?.versionNo).toBe(1);
    const third = await at('2026-10-02');
    expect(third).toMatchObject({ versionNo: 3, key: 'travel_allowance', effectiveFrom: '2026-10-02' });
    expect(third?.definition.kind).toBe('expression');
    expect((await at('2026-12-01'))?.versionNo).toBe(3);
    expect(await at('2025-12-31')).toBeNull();
    expect(await inTx(ws, 'alice', (tx) => resolver.versionInForce(tx, ws, 'no_such_rule', '2026-12-01'))).toBeNull();
  });

  test('pins ignore later versions; an archived rule still resolves; callees preload for a sync source', async () => {
    const leaf = await seed(ws, 'leaf', [
      [1, '2026-01-01', 'published', 10],
      [2, '2026-06-01', 'published', 20],
    ]);
    await seed(ws, 'mid', [[1, '2026-01-01', 'published', { rule: ['leaf', {}] }]]);
    await seed(ws, 'top', [[1, '2026-01-01', 'published', { '+': [{ rule: ['mid', {}] }, { rule: ['leaf', {}, { version: 1 }] }] }]]);
    await adminSql(`update rules set archived_at = now() where id = $1`, [leaf]);
    await inTx(ws, 'alice', async (tx) => {
      expect((await resolver.pinned(tx, ws, 'leaf', 1))?.versionNo).toBe(1);
      expect(await resolver.pinned(tx, ws, 'leaf', 9)).toBeNull();
      expect((await resolver.resolve(tx, ws, { key: 'leaf', version: 1 }, '2026-12-01'))?.versionNo).toBe(1);
      expect((await resolver.resolve(tx, ws, { key: 'leaf' }, '2026-12-01'))?.versionNo).toBe(2);
      const src = await resolver.sourceFor(tx, ws, [{ ref: { key: 'top' }, asOf: '2026-12-01' }]);
      expect(src.resolve('top', { asOf: '2026-12-01' })?.versionNo).toBe(1);
      expect(src.resolve('mid', { asOf: '2026-12-01' })?.key).toBe('mid');
      expect(src.resolve('leaf', { asOf: '2026-12-01' })?.versionNo).toBe(2);
      expect(src.resolve('leaf', { asOf: '2026-12-01', version: 1 })?.versionNo).toBe(1);
      expect(src.resolve('leaf', { asOf: '2026-02-01' })).toBeNull(); // not preloaded for that date
      expect(src.exists?.('leaf')).toBe(true);
      expect(src.exists?.('ghost')).toBe(false);
    });
  });

  test('hostile call graphs: loops, self calls, unknown keys and another workspace\'s key all preload and stop', async () => {
    await seed(ws, 'loop_a', [[1, '2026-01-01', 'published', { rule: ['loop_b', {}] }]]);
    await seed(ws, 'loop_b', [[1, '2026-01-01', 'published', { '+': [{ rule: ['loop_a', {}] }, { rule: ['loop_b', {}] }, { rule: ['ghost_rule', {}] }, { rule: ['dave_only', {}] }] }]]);
    await seed(other, 'dave_only', [[1, '2026-01-01', 'published', 1]]);
    await inTx(ws, 'alice', async (tx) => {
      const src = await resolver.sourceFor(tx, ws, [{ ref: { key: 'loop_a' }, asOf: '2026-12-01' }]);
      expect(src.resolve('loop_a', { asOf: '2026-12-01' })?.key).toBe('loop_a');
      expect(src.resolve('loop_b', { asOf: '2026-12-01' })?.key).toBe('loop_b');
      expect(src.resolve('ghost_rule', { asOf: '2026-12-01' })).toBeNull();
      expect(src.resolve('dave_only', { asOf: '2026-12-01' })).toBeNull();
      expect(src.exists?.('dave_only')).toBe(false);
    });
  });

  test('another workspace never resolves', async () => {
    await seed(ws, 'private_rule', [[1, '2026-01-01', 'published', 1]]);
    await inTx(other, 'dave', async (tx) => {
      expect(await resolver.versionInForce(tx, other, 'private_rule', '2026-12-01')).toBeNull();
      expect(await resolver.pinned(tx, other, 'private_rule', 1)).toBeNull();
      // even naming the other workspace's id: the tenant wall hides it
      expect(await resolver.versionInForce(tx, ws, 'private_rule', '2026-12-01')).toBeNull();
    });
  });

  test('a transaction asks the database once per key and date', async () => {
    await seed(ws, 'cached_rule', [[1, '2026-01-01', 'published', 1]]);
    await inTx(ws, 'alice', async (tx) => {
      const a = await resolver.versionInForce(tx, ws, 'cached_rule', '2026-12-01');
      await adminSql(`update rule_versions set status = 'retired' where rule_id = (select id from rules where key = 'cached_rule' and workspace_id = $1)`, [ws]);
      const b = await resolver.versionInForce(tx, ws, 'cached_rule', '2026-12-01');
      expect(b).toBe(a); // same transaction: memoized
    });
    await inTx(ws, 'alice', async (tx) => {
      expect(await resolver.versionInForce(tx, ws, 'cached_rule', '2026-12-01')).toBeNull(); // new transaction sees the retirement
    });
  });
});
