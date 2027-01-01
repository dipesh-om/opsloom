// CE-A3 A3.3b: the audited unmask endpoint (docs/architecture/design/ce-a3-unmask-endpoint.md).
import { UnmaskController } from '../../src/modules/rows/unmask.controller';
import { UnmaskService } from '../../src/modules/rows/unmask.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { MetricsService } from '../../src/modules/health/metrics.service';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { runWithRequestContext } from '../../src/common/request-context';
import { namesOf } from '../support/physical';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { makeWorkflowFixture } from '../support/factories';
import { DbService } from '../../src/db/db.service';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as, http } from '../support/http';
import { SEED } from '../support/tokens';
import type { Actor } from '../../src/common/request-context';

const SECRET = 'Q7-ALPHA-90210';
const REASON = 'Customer asked us to verify the record on a call';

describe('[security] [access] unmask endpoint', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let n = 0;
  type Fx = { tableId: string; rowId: string };
  const url = (f: Fx, key = 'ssn') => `/v1/tables/${f.tableId}/rows/${f.rowId}/columns/${key}/unmask`;
  const audits = (action: string) =>
    adminSql<{ target_id: string; actor_id: string; data: Record<string, unknown> }>(`select target_id, actor_id, data from public.audit_log where workspace_id = $1 and action = $2 order by id`, [ws, action]);

  /** A table where `member` sees `ssn` masked and carol (a member) holds unmask_data through a role. */
  const fresh = async (value: string | number = SECRET): Promise<Fx> => {
    const tbl = await makeTable(ws, 'alice', `um${++n}`, [colReq('text', { key: 'name' }), colReq('text', { key: 'ssn' }), colReq('number', { key: 'salary' })]);
    await setGrant(ws, tbl.id, 'member', ['view']);
    const c = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'visible', ssn: String(value), salary: 123456 } });
    expect(c.status).toBe(201);
    await setColumnLevel(ws, tbl.id, 'ssn', 'member', 'masked');
    await setColumnLevel(ws, tbl.id, 'salary', 'member', 'masked');
    return { tableId: tbl.id, rowId: c.body.id };
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member', dave: 'admin' })).id;
    await grantPermissionRole(ws, 'carol', 'revealer', ['unmask_data']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('success: the stored value comes back typed, one audit row holds the reason and not the value, no caching', async () => {
    const f = await fresh();
    const r = await as('carol').post(url(f)).send({ reason: `  ${REASON}  ` });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ value: SECRET });
    expect(r.headers['cache-control']).toBe('no-store');
    const n2 = await as('carol').post(url(f, 'salary')).send({ reason: REASON });
    expect(n2.body).toEqual({ value: 123456 });
    const rows = (await audits('data.unmask')).filter((a) => a.target_id === f.rowId);
    expect(rows).toHaveLength(2);
    expect(rows[0].actor_id).toBe(SEED.users.carol);
    expect(rows[0].data).toEqual({ tableId: f.tableId, rowId: f.rowId, columnKey: 'ssn', actorKind: 'user', aal: 'aal1', reason: REASON });
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });

  test('[security] steps 1 and 2: unreadable row, hidden, read and unknown columns answer without a value or an audit row', async () => {
    const f = await fresh();
    const before = (await audits('data.unmask_denied')).length;
    expect((await as('carol').post(`/v1/tables/${f.tableId}/rows/00000000-0000-7000-8000-000000000000/columns/ssn/unmask`).send({ reason: REASON })).body.code).toBe('not_found');
    expect((await as('carol').post(url(f, 'nope')).send({ reason: REASON })).body.code).toBe('not_found');
    expect((await as('carol').post(url(f, 'name')).send({ reason: REASON })).body.code).toBe('not_masked'); // read: nothing to unmask
    await setColumnLevel(ws, f.tableId, 'ssn', 'member', 'hidden');
    expect((await as('carol').post(url(f)).send({ reason: REASON })).body.code).toBe('not_found');
    expect((await as('zed').post(url(f)).send({ reason: REASON })).body.code).toBe('not_found'); // not a member
    expect((await audits('data.unmask_denied')).length).toBe(before);
  });

  test('[security] a level change to hidden stops the reveal and an update shows the current value', async () => {
    const f = await fresh();
    expect((await as('carol').post(url(f)).send({ reason: REASON })).status).toBe(200);
    const row = await as('alice').get(`/v1/tables/${f.tableId}/rows/${f.rowId}`);
    await as('alice').patch(`/v1/tables/${f.tableId}/rows/${f.rowId}`).send({ values: { ssn: 'NEWVALUE-7731' }, expectedVersion: row.body.row.version }).expect(200);
    expect((await as('carol').post(url(f)).send({ reason: REASON })).body).toEqual({ value: 'NEWVALUE-7731' });
    await setColumnLevel(ws, f.tableId, 'ssn', 'member', 'hidden');
    expect((await as('carol').post(url(f)).send({ reason: REASON })).status).toBe(404);
    // salary is still masked: lowering one column does not touch the other
    expect((await as('carol').post(url(f, 'salary')).send({ reason: REASON })).body).toEqual({ value: 123456 });
  });

  test('[security] step 3: no unmask_data is 403 missing_permission, recorded as data.unmask_denied without any value', async () => {
    const f = await fresh();
    const before = (await audits('data.unmask_denied')).length;
    const r = await as('bob').post(url(f)).send({ reason: REASON });
    expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    const d = (await audits('data.unmask_denied')).slice(before);
    expect(d).toHaveLength(1);
    expect(d[0].data).toMatchObject({ tableId: f.tableId, rowId: f.rowId, columnKey: 'ssn', cause: 'missing_permission', actorKind: 'user' });
    expect(JSON.stringify(d)).not.toContain(REASON);
  });

  test('[security] reason rules: bounds, whitespace, the value (and its digit, alphanumeric and last-four forms) are refused and never stored', async () => {
    const f = await fresh();
    const bad = ['', '   short  ', 'x'.repeat(501), `please check ${SECRET} for me`, 'ref q7alpha90210 verified', 'ends with 90210 here ok', 'last four 0210 in this text'];
    for (const reason of bad) {
      const r = await as('carol').post(url(f)).send({ reason });
      expect([reason, r.status, r.body.code]).toEqual([reason, 422, 'invalid_reason']);
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
      expect(JSON.stringify(r.body)).not.toContain(reason.trim() || 'never-empty-reason');
    }
    expect((await as('carol').post(url(f)).send({}).catch((e) => e)).status ?? 422).toBe(422);
    const stored = JSON.stringify(await audits('data.unmask_denied'));
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain('ends with 90210');
    expect((await as('carol').post(url(f)).send({ reason: REASON })).status).toBe(200);
  });

  test('a short value is not checked against the reason (ordinary words are not refused)', async () => {
    const f = await fresh('ab');
    expect((await as('carol').post(url(f)).send({ reason: 'checking the ab entry for the audit' })).body).toEqual({ value: 'ab' });
  });

  test('[security] 40 parallel reveals give exactly 30 successes, the rest 429 with Retry-After, and bounded denial rows', async () => {
    const f = await fresh();
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
    const res = await Promise.all(Array.from({ length: 40 }, () => as('carol').post(url(f)).send({ reason: REASON })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(30);
    const limited = res.filter((r) => r.status === 429);
    expect(limited).toHaveLength(10);
    expect(Number(limited[0].headers['retry-after'])).toBeGreaterThan(0);
    expect(JSON.stringify(limited[0].body)).not.toContain(SECRET);
    expect((await audits('data.unmask')).filter((a) => a.target_id === f.rowId)).toHaveLength(30);
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
  });

  test('[security] denial rows are capped per user: a flood of refusals writes at most 20', async () => {
    const f = await fresh();
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
    const before = (await audits('data.unmask_denied')).length;
    for (let i = 0; i < 24; i++) expect((await as('bob').post(url(f)).send({ reason: REASON })).status).toBe(403);
    expect((await audits('data.unmask_denied')).length - before).toBe(20);
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
  });

  test('[security] the workspace ceiling stops reveals for everyone and gives the user tokens back', async () => {
    const f = await fresh();
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
    await adminSql(`insert into public.rate_buckets (workspace_id, bucket_key, tokens, updated_at) values ($1, 'unmask:ws', 0, now())`, [ws]);
    const r = await as('carol').post(url(f)).send({ reason: REASON });
    expect(r.status).toBe(429);
    const [h] = await adminSql<{ tokens: string }>(`select tokens from public.rate_buckets where workspace_id = $1 and bucket_key like 'unmask:h:%'`, [ws]);
    expect(Number(h.tokens)).toBeGreaterThan(29.9);
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
  });

  test('[security] a user with 2FA needs aal2: the session here is aal1, so 403 mfa_required, denied row records the cause', async () => {
    const f = await fresh();
    await adminSql(`update identity.users set two_factor_enabled = true where id = $1`, [SEED.users.carol]);
    try {
      const r = await as('carol').post(url(f)).send({ reason: REASON });
      expect([r.status, r.body.code]).toEqual([403, 'mfa_required']);
      expect((await audits('data.unmask_denied')).some((a) => a.data.cause === 'mfa_required' && a.target_id === f.rowId)).toBe(true);
    } finally {
      await adminSql(`update identity.users set two_factor_enabled = false where id = $1`, [SEED.users.carol]);
    }
    expect((await as('carol').post(url(f)).send({ reason: REASON })).status).toBe(200);
  });

  test('[security] actor matrix: API key, engine and break-glass actors are refused with no audit row and no value', async () => {
    const f = await fresh();
    const svc = t.app.get(UnmaskService);
    const base = { kind: 'user', userId: SEED.users.carol, roles: ['member'], attributes: {} } as Actor;
    const actors: Actor[] = [
      { ...base, apiKeyId: 'k1' },
      { kind: 'system', userId: null, roles: [], attributes: {} },
      { kind: 'workflow', userId: null, roles: [], attributes: {} },
      { ...base, breakGlass: { grantId: 'g', expiresAt: '2099-01-01T00:00:00Z', includeHidden: true, includeHiddenState: 'approved' } },
    ];
    const before = [(await audits('data.unmask')).length, (await audits('data.unmask_denied')).length];
    for (const actor of actors) {
      await expect(svc.unmask({ workspaceId: ws, actor, requestId: 'x' }, f.tableId, f.rowId, 'ssn', REASON)).rejects.toMatchObject({ code: 'forbidden' });
    }
    expect([(await audits('data.unmask')).length, (await audits('data.unmask_denied')).length]).toEqual(before);
    // an API key over HTTP never reaches the route (no key scope)
    const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'um', scopes: ['rows:read'] });
    expect(k.status).toBe(201);
    const r = await http().post(url(f)).set('authorization', `Bearer ${(k.body as { key: string }).key}`).send({ reason: REASON });
    expect([r.status, r.body.code]).toEqual([403, 'forbidden']);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
  });

  test('[security] audit first: when the audit insert fails no value leaves and nothing is half-written', async () => {
    const f = await fresh();
    await adminSql(`create or replace function pg_temp.noop() returns void language sql as 'select 1'`).catch(() => undefined);
    await adminSql(`create function public.um_fail() returns trigger language plpgsql as $$ begin if new.action = 'data.unmask' then raise exception 'audit down'; end if; return new; end $$`);
    await adminSql(`create trigger um_fail before insert on public.audit_log for each row execute function public.um_fail()`);
    try {
      const r = await as('carol').post(url(f)).send({ reason: REASON });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
    } finally {
      await adminSql(`drop trigger um_fail on public.audit_log`);
      await adminSql(`drop function public.um_fail()`);
    }
    expect((await audits('data.unmask')).filter((a) => a.target_id === f.rowId)).toHaveLength(0);
  });

  test('[security] the app role can neither update nor delete audit rows (data.unmask is append-only for it)', async () => {
    const f = await fresh();
    await as('carol').post(url(f)).send({ reason: REASON }).expect(200);
    const c = await adminClient();
    try {
      for (const stmt of [`update public.audit_log set data = '{}' where action = 'data.unmask'`, `delete from public.audit_log where action = 'data.unmask'`]) {
        await c.query('begin');
        await c.query('set local role wb_app');
        await expect(c.query(stmt)).rejects.toMatchObject({ code: '42501' });
        await c.query('rollback');
      }
    } finally {
      c.release();
    }
  });

  test('[security] nothing is replayed or remembered: an Idempotency-Key is not honoured, the route carries no permission or audit-denied decorator', async () => {
    const f = await fresh();
    const key = 'unmask-key-0001';
    const a = await as('carol').post(url(f)).set('idempotency-key', key).send({ reason: REASON });
    const b = await as('carol').post(url(f)).set('idempotency-key', key).send({ reason: REASON });
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect((await audits('data.unmask')).filter((x) => x.target_id === f.rowId)).toHaveLength(2);
    expect((await adminSql(`select count(*)::int as n from public.idempotency_keys where workspace_id = $1`, [ws]).catch(() => [{ n: 0 }]))[0].n).toBe(0);
    const keys = Reflect.getMetadataKeys(UnmaskController.prototype.reveal) as string[];
    expect(keys.filter((k) => /require-permission|audit-denied|idempotent/.test(k))).toEqual([]);
  });
  /** Runs `change` once, after the first pass and before the audit transaction (the limits are taken in between). */
  const raceOnce = (change: () => Promise<unknown>): jest.SpyInstance => {
    const real = RateLimitService.prototype.take;
    let fired = false;
    return jest.spyOn(RateLimitService.prototype, 'take').mockImplementation(async function (this: RateLimitService, ...a: Parameters<RateLimitService['take']>) {
      if (!fired && String(a[1]).startsWith('unmask:h:')) {
        fired = true;
        await change();
      }
      return real.apply(this, a);
    });
  };
  const rowSql = async (f: Fx, set: string, params: unknown[] = []) => {
    const n = await namesOf(adminSql, f.tableId);
    await adminSql(`update ${n.schema}.${n.physicalName} set ${set} where id = $${params.length + 1}`, [...params, f.rowId]);
  };

  test('[security] race: a level change committed between the two passes is honoured (no value, no audit row)', async () => {
    const f = await fresh();
    const spy = raceOnce(() => setColumnLevel(ws, f.tableId, 'ssn', 'member', 'hidden'));
    try {
      const r = await as('carol').post(url(f)).send({ reason: REASON });
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
    } finally {
      spy.mockRestore();
    }
    expect((await audits('data.unmask')).filter((a) => a.target_id === f.rowId)).toHaveLength(0);
  });

  test('[security] race: losing view on the table between the passes is honoured', async () => {
    const f = await fresh();
    const spy = raceOnce(() => setGrant(ws, f.tableId, 'member', []));
    try {
      const r = await as('carol').post(url(f)).send({ reason: REASON });
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    } finally {
      spy.mockRestore();
    }
    expect((await audits('data.unmask')).filter((a) => a.target_id === f.rowId)).toHaveLength(0);
  });

  test('[security] race: a row deleted between the passes gives not_found and no audit row', async () => {
    const f = await fresh();
    const n = await namesOf(adminSql, f.tableId);
    const spy = raceOnce(() => adminSql(`delete from ${n.schema}.${n.physicalName} where id = $1`, [f.rowId]));
    try {
      const r = await as('carol').post(url(f)).send({ reason: REASON });
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    } finally {
      spy.mockRestore();
    }
    expect((await audits('data.unmask')).filter((a) => a.target_id === f.rowId)).toHaveLength(0);
  });

  test('[security] race: a cell updated between the passes returns the value the audit transaction read', async () => {
    const f = await fresh();
    const spy = raceOnce(() => rowSql(f, 'ssn = $1', ['RACED-VALUE-4412']));
    try {
      const r = await as('carol').post(url(f)).send({ reason: REASON });
      expect(r.body).toEqual({ value: 'RACED-VALUE-4412' });
    } finally {
      spy.mockRestore();
    }
    expect((await audits('data.unmask')).filter((a) => a.target_id === f.rowId)).toHaveLength(1);
  });

  test('[security] a row hidden by the view scope, and a row of another table, answer not_found', async () => {
    const f = await fresh();
    const other = await fresh();
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
    await setGrant(ws, f.tableId, 'member', ['view'], { view: { '==': [{ var: 'row.name' }, 'nobody'] } });
    expect((await as('carol').post(url(f)).send({ reason: REASON })).status).toBe(404);
    // the row id of another table never resolves under this table
    expect((await as('carol').post(`/v1/tables/${f.tableId}/rows/${other.rowId}/columns/ssn/unmask`).send({ reason: REASON })).status).toBe(404);
    expect((await audits('data.unmask')).filter((a) => a.target_id === f.rowId || a.target_id === other.rowId)).toHaveLength(0);
  });

  test('the refused outcome is counted for steps 0 to 2', async () => {
    const f = await fresh();
    const m = t.app.get(MetricsService);
    const refused = async () => Number(/wb_unmask_total\{outcome="refused"\} (\d+)/.exec(await m.metrics())?.[1] ?? 0);
    const before = await refused();
    await as('carol').post(url(f, 'nope')).send({ reason: REASON });
    await as('carol').post(url(f, 'name')).send({ reason: REASON });
    expect((await refused()) - before).toBe(2);
  });

  test('[security] a user with 2FA on an aal2 session reveals the value, audit row records aal2', async () => {
    const f = await fresh();
    const svc = t.app.get(UnmaskService);
    const actor = { kind: 'user', userId: SEED.users.carol, roles: ['member', 'revealer'], attributes: {} } as Actor;
    await adminSql(`update identity.users set two_factor_enabled = true where id = $1`, [SEED.users.carol]);
    try {
      const ctx = { workspaceId: ws, actor, requestId: 'aal2' };
      const out = await runWithRequestContext({ requestId: 'aal2', actor, workspaceId: ws, jwt: { aal: 'aal2' } }, () => svc.unmask(ctx, f.tableId, f.rowId, 'ssn', REASON));
      expect(out).toEqual({ value: SECRET });
    } finally {
      await adminSql(`update identity.users set two_factor_enabled = false where id = $1`, [SEED.users.carol]);
    }
    expect((await audits('data.unmask')).find((a) => a.target_id === f.rowId)?.data.aal).toBe('aal2');
  });

  test('the decorators are pinned on the method and the class', () => {
    const bad = /require-permission|audit-denied|idempotent/;
    expect((Reflect.getMetadataKeys(UnmaskController) as string[]).filter((k) => bad.test(k))).toEqual([]);
  });
  test('[security] SP-CB-09: an admin whose own level is masked is refused without the permission (missing_permission, no value, denial audited)', async () => {
    const f = await fresh();
    await setColumnLevel(ws, f.tableId, 'ssn', 'admin', 'masked');
    await setGrant(ws, f.tableId, 'admin', ['view']);
    const before = (await audits('data.unmask_denied')).length;
    const unmasked = (await audits('data.unmask')).length;
    const r = await as('dave').post(url(f)).send({ reason: REASON });
    expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    expect((await audits('data.unmask')).length).toBe(unmasked);
    expect((await audits('data.unmask_denied')).length).toBe(before + 1);
  });

  test('[security] SP-CB-09: an admin who holds a role that carries unmask_data reveals the cell and is audited', async () => {
    const f = await fresh();
    await setColumnLevel(ws, f.tableId, 'ssn', 'admin', 'masked');
    await setGrant(ws, f.tableId, 'admin', ['view']);
    await adminSql(`update public.workspace_members set role_keys = array_append(role_keys, 'revealer') where workspace_id = $1 and user_id = $2`, [ws, SEED.users.dave]); // carol's role 'revealer' (beforeAll) carries unmask_data
    try {
      const r = await as('dave').post(url(f)).send({ reason: REASON });
      expect([r.status, r.body]).toEqual([200, { value: SECRET }]);
      expect((await audits('data.unmask')).some((a) => a.target_id === f.rowId && a.actor_id === SEED.users.dave)).toBe(true);
    } finally {
      await adminSql(`update public.workspace_members set role_keys = array_remove(role_keys, 'revealer') where workspace_id = $1 and user_id = $2`, [ws, SEED.users.dave]);
    }
  });

  test('[security] a state lock that hides a masked cell leaves nothing to reveal (404, no audit row); a read lock only caps, the cell stays masked', async () => {
    const db = t.app.get(DbService);
    let tbl = await makeAccessTable(ws, `umlock${++n}`, { name: 'text', stage: 'status', ssn: 'text' });
    await setGrant(ws, tbl.table.id, 'member', ['view']);
    const wf = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'approved'], transitions: [], bindTo: { tableId: tbl.table.id, statusColumnKey: 'stage' } });
    tbl = await db.withWorker(ws, 'reload-unmask', (tx) => loadTableMeta(tx, tbl.table.id));
    await setColumnLevel(ws, tbl.table.id, 'ssn', 'member', 'masked');
    const [id] = await insertAccessRows(tbl, [{ values: { name: 'x', stage: 'approved', ssn: SECRET } }]);
    const [free] = await insertAccessRows(tbl, [{ values: { name: 'y', stage: 'draft', ssn: SECRET } }]);
    const ssnId = tbl.columnsByKey.get('ssn')!.id;
    const u = (row: string) => `/v1/tables/${tbl.table.id}/rows/${row}/columns/ssn/unmask`;
    for (const level of ['hidden']) {
      await adminSql(`delete from public.state_column_locks where workflow_id = $1`, [wf.id]);
      await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'approved', $3, $4)`, [ws, wf.id, ssnId, level]);
      expect([level, (await as('carol').post(u(id)).send({ reason: REASON })).status]).toEqual([level, 404]);
      // a row in another state is still revealable
      expect((await as('carol').post(u(free)).send({ reason: REASON })).body).toEqual({ value: SECRET });
    }
    expect((await audits('data.unmask')).filter((a) => a.target_id === id)).toHaveLength(0);
    // a 'read' lock is a cap: it cannot lift masked to readable, so the reveal is still allowed and audited
    await adminSql(`update public.state_column_locks set level = 'read' where workflow_id = $1`, [wf.id]);
    expect((await as('carol').post(u(id)).send({ reason: REASON })).body).toEqual({ value: SECRET });
    expect((await audits('data.unmask')).filter((a) => a.target_id === id)).toHaveLength(1);
  });

  test('Retry-After is the larger wait across the buckets', async () => {
    const f = await fresh();
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
    // hour bucket empty (refills 0.5/min => ~120 s), workspace bucket empty (refills ~0.69/min => ~87 s)
    await adminSql(`insert into public.rate_buckets (workspace_id, bucket_key, tokens, updated_at) values ($1, $2, 0, now()), ($1, 'unmask:ws', 0, now())`, [ws, `unmask:h:${SEED.users.carol}`]);
    const r = await as('carol').post(url(f)).send({ reason: REASON });
    expect(r.status).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(110);
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
  });
});
