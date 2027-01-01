// Q19: a birthday rule is configured per scheme on the person's table (settings.birthdayRule, off by default). A daily system tick posts
// one waiver entry in the ledger (actor: system, key per person and year) and queues one CE-I1 message in the same transaction.
// Every choice (accounts, bucket, amount, columns, timezone, Feb 29) is config; nothing here names a Acme value.
import { type RowDTO, type TableDTO } from '@wb/types';
import { BirthdayRuleService } from '../../src/modules/birthday/birthday-rule.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

jest.setTimeout(120_000);

let t: TestApp;
let svc: BirthdayRuleService;
let ws: string;
let n = 0;
beforeAll(async () => {
  t = await createTestApp();
  svc = t.app.get(BirthdayRuleService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'dues','Dues')`, [ws]);
  await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@waiver_pool','Pool',true)`, [ws]);
});

const scheme = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  waiver: { account: 'driver:{{rowId}}', counterAccount: '@waiver_pool', bucket: 'dues', amount: { kind: 'fixed', minor: '5000' }, ensureAccounts: true },
  message: { channel: 'sms', body: 'Happy birthday {{name}}!' },
  ...over,
});
const rule = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  dobColumn: 'dob',
  schemeColumn: 'scheme',
  contactColumn: 'phone',
  nameColumn: 'name',
  eligible: [{ column: 'status', op: 'neq', value: 'closed' }],
  schemes: { gold: scheme(), silver: scheme({ waiver: { account: 'driver:{{rowId}}', counterAccount: '@waiver_pool', bucket: 'dues', amount: { kind: 'days', days: 2, dailyRateMinor: '1500' }, ensureAccounts: true } }) },
  ...over,
});

async function fixture(ruleOver: Record<string, unknown> | null = {}) {
  const table = await makeTable(ws, 'bob', `drivers_q19_${++n}`, [
    colReq('text', { key: 'name' }),
    colReq('date', { key: 'dob' }),
    colReq('text', { key: 'scheme' }),
    colReq('phone', { key: 'phone' }),
    colReq('email', { key: 'email' }),
    colReq('text', { key: 'status' }),
  ]);
  const add = async (name: string, dob: string, schemeKey: string, extra: Record<string, unknown> = {}) =>
    (await as('bob').post(`/v1/tables/${table.id}/rows`).send({ values: { name, dob, scheme: schemeKey, phone: '+919000000008', status: 'active', ...extra } })).body as RowDTO;
  const save = (r: unknown, user: 'bob' | 'carol' = 'bob') => as(user).patch(`/v1/tables/${table.id}`).send({ settings: { birthdayRule: r } });
  if (ruleOver !== null) expect((await save(rule(ruleOver))).status).toBe(200);
  return { table, add, save };
}

const entries = () => adminSql<{ idempotency_key: string; posted_by: string | null; source: Record<string, unknown> }>(`select idempotency_key, posted_by, source from ledger_entries where workspace_id = $1 order by seq`, [ws]);
const credit = async (rowId: string): Promise<string> =>
  (await adminSql<{ b: string }>(`select coalesce(sum(l.amount_minor), 0)::text b from ledger_lines l join ledger_accounts a on a.id = l.account_id where l.workspace_id = $1 and a.key = $2`, [ws, `driver:${rowId}`]))[0]!.b;
const deliveries = () => adminSql<{ idempotency_key: string; purpose: string; channel: string }>(`select idempotency_key, purpose, channel from notification_deliveries where workspace_id = $1 order by created_at`, [ws]);

// 2026-03-14 11:30 in Asia/Kolkata
const DAY = new Date('2026-03-14T06:00:00Z');

describe('[rows] [ledger] birthday rule: settings are validated on save and are private to managers', () => {
  test('a good rule is stored and a manager reads it back; a member neither saves nor sees it; it is off unless enabled', async () => {
    const f = await fixture(null);
    expect((await f.save(rule(), 'carol')).status).toBe(403);
    const ok = await f.save(rule());
    expect([ok.status, ok.body.settings.birthdayRule.enabled, ok.body.settings.birthdayRule.timezone, ok.body.settings.birthdayRule.feb29]).toEqual([200, true, undefined, 'feb28']);
    const bare = await f.save({ ...rule(), enabled: undefined });
    expect(bare.body.settings.birthdayRule.enabled).toBe(false);
  });

  test('refused with 422: unknown columns, a dob that is not a date, a system account written through a template, a bad timezone', async () => {
    const f = await fixture(null);
    const cases: [string, Record<string, unknown>][] = [
      ['unknown dob column', rule({ dobColumn: 'nope' })],
      ['a disabled rule is checked too', rule({ enabled: false, dobColumn: 'nope' })],
      ['dob is not a date', rule({ dobColumn: 'name' })],
      ['unknown contact column', rule({ contactColumn: 'nope' })],
      ['unknown eligible column', rule({ eligible: [{ column: 'nope', op: 'eq', value: 'x' }] })],
      ['templated system account', rule({ schemes: { gold: scheme({ waiver: { account: '@{{rowId}}', counterAccount: '@waiver_pool', bucket: 'dues', amount: { kind: 'fixed', minor: '5' } } }) } })],
      ['bad timezone', rule({ timezone: 'Mars/Base' })],
      ['email without a subject', rule({ contactColumn: 'email', schemes: { gold: scheme({ message: { channel: 'email', body: 'Hi' } }) } })],
      ['sms to an email column', rule({ contactColumn: 'email' })],
      ['a placeholder other than rowId in the account', rule({ schemes: { gold: scheme({ waiver: { account: 'driver:{{name}}', counterAccount: '@waiver_pool', bucket: 'dues', amount: { kind: 'fixed', minor: '5' } } }) } })],
      ['an sms body over the cap', rule({ schemes: { gold: scheme({ message: { channel: 'sms', body: 'x'.repeat(1_000) + '{{name}}'.repeat(80) } }) } })],
      ['zero amount', rule({ schemes: { gold: scheme({ waiver: { account: 'a', counterAccount: 'b', bucket: 'dues', amount: { kind: 'fixed', minor: '0' } } }) } })],
    ];
    for (const [what, body] of cases) {
      const r = await f.save(body);
      expect([what, r.status, r.body.code]).toEqual([what, 422, expect.stringMatching(/validation_failed|unknown_column/)]);
    }
  });

  test('a member reading the table gets no birthdayRule', async () => {
    const f = await fixture();
    const body = (await as('carol').get(`/v1/tables/${f.table.id}`)).body as TableDTO;
    expect(JSON.stringify(body.settings)).not.toContain('birthdayRule');
    expect((await as('bob').get(`/v1/tables/${f.table.id}`)).body.settings.birthdayRule).toBeDefined();
  });
});

describe('[rows] [ledger] [security] birthday rule: who may turn it on', () => {
  const audit = () => adminSql<{ data: { old: unknown; new: { enabled: boolean } | null } }>(`select data from audit_log where workspace_id = $1 and action = 'birthday_rule.update' order by created_at`, [ws]);

  test('manage_tables alone cannot enable or change a rule (403); with ledger_post and manage_integrations it can; each change is audited with old and new', async () => {
    const f = await fixture(null);
    await as('bob').patch(`/v1/tables/${f.table.id}`).send({ settings: {} });
    await grantPermissionRole(ws, 'carol', 'schema', ['manage_tables']);
    const denied = await f.save(rule(), 'carol');
    expect([denied.status, denied.body.code]).toEqual([403, 'missing_permission']);
    await grantPermissionRole(ws, 'carol', 'poster', ['ledger_post']);
    expect((await f.save(rule(), 'carol')).status).toBe(403); // the channels need manage_integrations as well
    expect(await audit()).toHaveLength(0);
    await grantPermissionRole(ws, 'carol', 'channels', ['manage_integrations']);
    const ok = await f.save(rule(), 'carol');
    expect(ok.status).toBe(200);
    const [first] = await audit();
    expect([first!.data.old, first!.data.new?.enabled]).toEqual([null, true]);
    // saving the same rule again is no change; switching it off needs only manage_tables
    await f.save(rule(), 'carol');
    expect(await audit()).toHaveLength(1);
    await adminSql(`update workspace_members set role_keys = '{schema}' where workspace_id = $1 and user_id = $2`, [ws, (await adminSql<{ id: string }>(`select user_id::text id from workspace_members where workspace_id = $1 and role_keys @> '{schema}'`, [ws]))[0]!.id]);
    expect((await f.save(rule({ enabled: false }), 'carol')).status).toBe(200);
    expect(await audit()).toHaveLength(2);
  });
});

describe('[rows] [ledger] [inflow] birthday rule: the daily tick', () => {
  test('on the day: one system waiver per eligible person of a scheme (fixed, and N days of the rate) and one message each; nothing for others', async () => {
    const f = await fixture();
    const a = await f.add('Asha', '1990-03-14', 'gold');
    const b = await f.add('Bala', '1991-03-14', 'silver');
    await f.add('Chitra', '1990-03-15', 'gold'); // another day
    await f.add('Dev', '1990-03-14', 'unknown'); // a scheme without the rule
    await f.add('Esha', '1990-03-14', 'gold', { status: 'closed' }); // not eligible
    const r = await svc.runTable(ws, f.table.id, DAY);
    expect(r).toMatchObject({ posted: 2, messaged: 2, skipped: 0, failed: 0 });
    expect(await credit(a.id)).toBe('5000');
    expect(await credit(b.id)).toBe('3000');
    const es = await entries();
    expect(es).toHaveLength(2);
    expect(es.every((e) => e.posted_by === null && JSON.stringify(e.source).includes('birthday'))).toBe(true);
    const ds = await deliveries();
    expect(ds).toHaveLength(2);
    expect(ds.every((d) => d.purpose === 'birthday' && d.channel === 'sms')).toBe(true);
  });

  test('a rerun, a second tick the same day and a retry post nothing more (key per person and year)', async () => {
    const f = await fixture();
    const a = await f.add('Asha', '1990-03-14', 'gold');
    await svc.runTable(ws, f.table.id, DAY);
    const again = await svc.runTable(ws, f.table.id, new Date(DAY.getTime() + 3_600_000));
    expect(again).toMatchObject({ posted: 0, messaged: 0, skipped: 1 });
    expect(await credit(a.id)).toBe('5000');
    expect(await entries()).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);
    // the next year is a new birthday
    await svc.runTable(ws, f.table.id, new Date('2027-03-14T06:00:00Z'));
    expect(await credit(a.id)).toBe('10000');
    expect(await deliveries()).toHaveLength(2);
  });

  test('the rule is off by default: enabled false, or no rule, posts and sends nothing', async () => {
    const off = await fixture({ enabled: false });
    await off.add('Asha', '1990-03-14', 'gold');
    expect(await svc.runTable(ws, off.table.id, DAY)).toMatchObject({ posted: 0, messaged: 0 });
    const none = await fixture(null);
    await none.add('Bala', '1990-03-14', 'gold');
    expect(await svc.runTable(ws, none.table.id, DAY)).toMatchObject({ posted: 0, messaged: 0 });
    const gold = await fixture({ schemes: { gold: scheme({ enabled: false }) } });
    await gold.add('Chitra', '1990-03-14', 'gold');
    expect(await svc.runTable(ws, gold.table.id, DAY)).toMatchObject({ posted: 0, messaged: 0 });
    expect(await entries()).toHaveLength(0);
    expect(await deliveries()).toHaveLength(0);
  });

  test('the day is the rule timezone\'s: 01:30 in Kolkata is still the 13th in UTC', async () => {
    const f = await fixture();
    await f.add('Asha', '1990-03-14', 'gold');
    expect(await svc.runTable(ws, f.table.id, new Date('2026-03-13T20:00:00Z'))).toMatchObject({ posted: 1 });
    const utc = await fixture({ timezone: 'UTC' });
    await utc.add('Bala', '1990-03-14', 'gold');
    expect(await svc.runTable(ws, utc.table.id, new Date('2026-03-13T20:00:00Z'))).toMatchObject({ posted: 0 });
  });

  test('without a timezone in the rule, the workspace timezone applies, else Asia/Kolkata', async () => {
    const f = await fixture({ timezone: undefined });
    await f.add('Asha', '1990-03-14', 'gold');
    const at = new Date('2026-03-13T20:00:00Z'); // the 14th in Kolkata, the 13th in UTC
    await adminSql(`update workspaces set settings = settings || '{"timezone":"UTC"}'::jsonb where id = $1`, [ws]);
    expect(await svc.runTable(ws, f.table.id, at)).toMatchObject({ posted: 0 });
    await adminSql(`update workspaces set settings = settings || '{"timezone":"Not/AZone"}'::jsonb where id = $1`, [ws]);
    expect(await svc.runTable(ws, f.table.id, at)).toMatchObject({ posted: 1 });
  });

  test('a config change after the waiver, and two runs at once, are skips and a single entry, never a failure', async () => {
    const f = await fixture();
    await f.add('Asha', '1990-03-14', 'gold');
    await Promise.all([svc.runTable(ws, f.table.id, DAY), svc.runTable(ws, f.table.id, DAY)]);
    expect(await entries()).toHaveLength(1);
    expect((await f.save(rule({ schemes: { gold: scheme({ waiver: { account: 'driver:{{rowId}}', counterAccount: '@waiver_pool', bucket: 'dues', amount: { kind: 'fixed', minor: '9000' }, ensureAccounts: true } }) } }))).status).toBe(200);
    expect(await svc.runTable(ws, f.table.id, DAY)).toMatchObject({ posted: 0, skipped: 1, failed: 0 });
  });

  test('Feb 29: Feb 28 in a common year by default, Mar 1 when configured, the 29th in a leap year', async () => {
    const f = await fixture();
    const p = await f.add('Leap', '2000-02-29', 'gold');
    expect(await svc.runTable(ws, f.table.id, new Date('2027-02-28T06:00:00Z'))).toMatchObject({ posted: 1 });
    expect(await credit(p.id)).toBe('5000');
    const g = await fixture({ feb29: 'mar1' });
    await g.add('Leap', '2000-02-29', 'gold');
    expect(await svc.runTable(ws, g.table.id, new Date('2027-02-28T06:00:00Z'))).toMatchObject({ posted: 0 });
    expect(await svc.runTable(ws, g.table.id, new Date('2027-03-01T06:00:00Z'))).toMatchObject({ posted: 1 });
    const h = await fixture();
    await h.add('Leap', '2000-02-29', 'gold');
    expect(await svc.runTable(ws, h.table.id, new Date('2028-02-28T06:00:00Z'))).toMatchObject({ posted: 0 });
    expect(await svc.runTable(ws, h.table.id, new Date('2028-02-29T06:00:00Z'))).toMatchObject({ posted: 1 });
  });

  test('a person with no usable contact still gets the waiver, with no message; the counts hold no personal data', async () => {
    const f = await fixture();
    const a = await f.add('Asha', '1990-03-14', 'gold', { phone: null });
    const r = await svc.runTable(ws, f.table.id, DAY);
    expect(r).toMatchObject({ posted: 1, messaged: 0, noContact: 1 });
    expect(Object.values(r).every((v) => typeof v === 'number')).toBe(true);
    expect(await credit(a.id)).toBe('5000');
    expect(await deliveries()).toHaveLength(0);
  });

  test('a waiver the ledger refuses (unknown bucket) rolls back with its message: nothing is posted, nothing is sent, and the run goes on', async () => {
    const f = await fixture({ schemes: { gold: scheme({ waiver: { account: 'driver:{{rowId}}', counterAccount: '@waiver_pool', bucket: 'nope', amount: { kind: 'fixed', minor: '5000' }, ensureAccounts: true } }), silver: scheme() } });
    await f.add('Asha', '1990-03-14', 'gold');
    const b = await f.add('Bala', '1990-03-14', 'silver');
    const r = await svc.runTable(ws, f.table.id, DAY);
    expect(r).toMatchObject({ posted: 1, failed: 1 });
    expect(await entries()).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);
    expect(await credit(b.id)).toBe('5000');
  });

  test('the tick pages over every table with an enabled rule in every workspace (page of 1), each with its own rule and balance', async () => {
    const f = await fixture();
    const a = await f.add('Asha', '1990-03-14', 'gold');
    const mine = ws;
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'dues','Dues')`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@waiver_pool','Pool',true)`, [ws]);
    const g = await fixture({ schemes: { gold: scheme({ waiver: { account: 'driver:{{rowId}}', counterAccount: '@waiver_pool', bucket: 'dues', amount: { kind: 'fixed', minor: '700' }, ensureAccounts: true } }) } });
    const b = await g.add('Bala', '1990-03-14', 'gold');
    const r = await svc.tick(DAY, 1);
    expect(r.posted).toBeGreaterThanOrEqual(2);
    expect(await credit(b.id)).toBe('700');
    ws = mine;
    expect(await credit(a.id)).toBe('5000');
    expect(await credit(b.id)).toBe('0');
  });

  test('the ledger entry and the audit trail carry ids and keys only, never a name, phone or date of birth', async () => {
    const f = await fixture();
    await f.add('Asha Verma', '1990-03-14', 'gold', { phone: '+919000000017' });
    await svc.runTable(ws, f.table.id, DAY);
    const dump = JSON.stringify([await entries(), await adminSql(`select action, data from audit_log where workspace_id = $1`, [ws])]);
    for (const secret of ['Asha', 'Verma', '9000000017', '1990-03-14']) expect(dump).not.toContain(secret);
  });
});
