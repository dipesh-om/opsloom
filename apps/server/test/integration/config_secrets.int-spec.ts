// Workspace configuration as code, task 15: named secrets (`PUT/GET /config/secrets`, `NamedSecretsService`). Fictional data only.
// Every value here is built at run time and obviously fake; no assertion message ever prints one (a failing check says "value leaked", not the value).
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { ApiKeyScope as Scope } from '@wb/types';
import request from 'supertest';
import { DbService } from '../../src/db/db.service';
import type { TenantContext } from '../../src/common/request-context';
import { InternalTokenService } from '../../src/modules/auth/internal-token.service';
import { SecretBox } from '../../src/common/secrets/secret-box';
import { NamedSecretsService } from '../../src/modules/config/secrets/named-secrets.service';
import { SecretsService } from '../../src/modules/integrations/secrets.service';
import { InflowSecretStore } from '../../src/modules/inflow/connections/secret-store';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeConnector, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { makeConnection } from '../support/inflow';
import { readSecret } from '../support/secrets';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);
process.env.LOG_LEVEL = 'debug';

const fake = (tag: string): string => `fake-${tag}-${randomBytes(9).toString('hex')}`;
let t: TestApp;
let ws: string;
let other: string;
const http = () => request(t.app.getHttpServer());
const url = (inWs = ws, name?: string) => `/v1/workspaces/${inWs}/config/secrets${name ? `/${name}` : ''}`;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const ctxFor = (inWs: string, user: keyof typeof SEED.users = 'alice', extra: Partial<TenantContext['actor']> = {}): TenantContext => ({
  workspaceId: inWs,
  actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {}, ...extra },
  requestId: `req-config-secrets-${Math.random().toString(36).slice(2, 8)}`,
});
const mint = async (scopes: Scope[], inWs = ws): Promise<{ id: string; key: string }> => {
  const r = await as('alice').post(`/v1/workspaces/${inWs}/api-keys`).send({ name: `k-${Math.random().toString(36).slice(2, 8)}`, scopes });
  expect(r.status).toBe(201);
  return r.body as { id: string; key: string };
};
const audit = (inWs = ws) => adminSql<{ actor_id: string; action: string; target_type: string | null; target_id: string | null; data: Record<string, unknown> }>(`select actor_id, action, target_type, target_id, data from public.audit_log where workspace_id = $1 and action like 'config.secret%' order by created_at`, [inWs]);

// everything written to a log sink while a test runs (Nest logger, console, stdout/stderr and the file descriptors pino writes to)
let logged: string[] = [];
const restore: Array<() => void> = [];
const captureLogs = (): void => {
  logged = [];
  const push = (...a: unknown[]): void => void logged.push(a.map((x) => (typeof x === 'string' ? x : Buffer.isBuffer(x) ? x.toString('utf8') : JSON.stringify(x))).join(' '));
  for (const m of ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const) {
    const s = jest.spyOn(Logger.prototype, m).mockImplementation(push);
    restore.push(() => s.mockRestore());
  }
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const s = jest.spyOn(console, m).mockImplementation(push);
    restore.push(() => s.mockRestore());
  }
  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write.bind(stream);
    const s = jest.spyOn(stream, 'write').mockImplementation(((c: unknown, ...rest: unknown[]) => (push(c), (orig as (...x: unknown[]) => boolean)(c, ...rest))) as never);
    restore.push(() => s.mockRestore());
  }
  for (const fn of ['write', 'writeSync'] as const) {
    const orig = fs[fn] as (...x: unknown[]) => unknown;
    const s = jest.spyOn(fs, fn).mockImplementation(((fd: unknown, data: unknown, ...rest: unknown[]) => {
      if (fd === 1 || fd === 2) push(data);
      return orig(fd, data, ...rest);
    }) as never);
    restore.push(() => s.mockRestore());
  }
};
const stopLogs = (): string => {
  while (restore.length) restore.pop()!();
  return logged.join('\n');
};

let svc: NamedSecretsService;
let db: DbService;

beforeAll(async () => {
  t = await createTestApp();
  svc = t.app.get(NamedSecretsService, { strict: false });
  db = t.app.get(DbService);
  ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member' })).id;
  other = (await makeWorkspace('bob')).id;
  await grantPermissionRole(ws, 'carol', 'tabler', ['manage_tables']);
  await grantPermissionRole(ws, 'dave', 'wsman', ['manage_workspace']);
});
// the config routes share one bucket per caller and workspace; each test starts with it full (the rate limit has its own test)
beforeEach(async () => {
  await adminSql(`delete from public.rate_buckets where workspace_id = any($1::uuid[])`, [[ws, other]]);
});
afterAll(async () => {
  stopLogs();
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] [security] config named secrets', () => {
  test('set then list shows set:true and never the value', async () => {
    const value = fake('v');
    const put = await as('alice').put(url(ws, 'LSQ_KEY')).send({ value });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ name: 'LSQ_KEY', set: true, updatedBy: SEED.users.alice });
    expect(JSON.stringify(put.body).includes(value)).toBe(false);
    const list = await as('alice').get(url());
    expect(list.status).toBe(200);
    const body = list.body as { name: string; set: boolean; updatedBy: string | null; updatedAt: string | null }[];
    const row = body.find((s) => s.name === 'LSQ_KEY');
    expect(row).toEqual({ name: 'LSQ_KEY', set: true, updatedBy: SEED.users.alice, updatedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(Object.keys(row!).sort()).toEqual(['name', 'set', 'updatedAt', 'updatedBy']);
    expect(JSON.stringify(list.body).includes(value)).toBe(false);
    // sealed at rest under the named AAD: the stored value is what was sent, and only the store can say so
    expect((await readSecret(`named:${ws}:LSQ_KEY`)) === value).toBe(true);
  });

  test('the value never appears in the audit entry, the response, or server logs captured during the test', async () => {
    const value = fake('leak');
    captureLogs();
    const responses: string[] = [];
    const ok = await as('alice').put(url(ws, 'LEAK_PROBE')).send({ value });
    responses.push(JSON.stringify([ok.status, ok.body, ok.headers]));
    // refusals that carry the value in the request: bad name, extra field, wrong type next to it, bad JSON, too many bytes
    for (const [name, body] of [['lower_case', { value }], ['LEAK_PROBE', { value, extra: value }], ['LEAK_PROBE', { value: [value] }], ['LEAK_PROBE', { value: value + 'é'.repeat(9000) }]] as const) {
      const r = await as('alice').put(url(ws, name)).send(body);
      expect([422, 413]).toContain(r.status);
      responses.push(JSON.stringify([r.status, r.body]));
    }
    const bad = await as('alice').put(url(ws, 'LEAK_PROBE')).set('content-type', 'application/json').send(`{"value":"${value}`);
    expect(bad.status).toBe(400);
    responses.push(JSON.stringify(bad.body));
    const denied = await as('bob').put(url(ws, 'LEAK_PROBE')).send({ value });
    expect(denied.status).toBe(403);
    responses.push(JSON.stringify(denied.body));
    const keyed = await mint(['config:read']);
    const refused = await http().put(url(ws, 'LEAK_PROBE')).set(bearer(keyed.key)).send({ value });
    expect(refused.status).toBe(403);
    responses.push(JSON.stringify(refused.body));
    const logs = stopLogs();
    expect(responses.some((r) => r.includes(value))).toBe(false);
    expect(logs.includes(value)).toBe(false);
    // the capture saw the pino request line of this very probe (so "no value in the logs" is not vacuous)
    expect(logs).toMatch(/config\/secrets\/LEAK_PROBE/);
    expect(logs).toMatch(/request completed/);
    const rows = await audit();
    const mine = rows.filter((r) => r.target_id === 'LEAK_PROBE');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ action: 'config.secret.set', target_type: 'secret', actor_id: SEED.users.alice });
    expect(mine[0]!.data).toEqual({ name: 'LEAK_PROBE' });
    expect(JSON.stringify(rows).includes(value)).toBe(false);
    const all = await adminSql<{ t: string }>(`select a::text as t from public.audit_log a where workspace_id = $1`, [ws]);
    expect(all.some((r) => r.t.includes(value))).toBe(false);
  });

  test('a 5xx from the service: the filter\'s logged stack and the body carry no value, and a driver message is not logged (name and SQLSTATE only)', async () => {
    const value = fake('five');
    const marker = `driver-said-${randomBytes(6).toString('hex')}`;
    const box = t.app.get(SecretBox, { strict: false });
    const plain = jest.spyOn(box, 'seal').mockRejectedValue(new Error(`seal failed for ${value} ${marker}`));
    captureLogs();
    let r;
    try {
      r = await as('alice').put(url(ws, 'FIVE_XX')).send({ value });
    } finally {
      plain.mockRestore();
    }
    const logs1 = stopLogs();
    expect(r.status).toBe(500);
    expect(JSON.stringify([r.body, r.headers]).includes(value)).toBe(false);
    expect(JSON.stringify(r.body).includes(marker)).toBe(false);
    expect(logs1.includes(value)).toBe(false);
    expect(logs1.includes(marker)).toBe(false); // the message of the original error is never logged
    expect(logs1).toMatch(/config\/secrets\/FIVE_XX/);
    expect(logs1).toMatch(/Error/); // the error's name is
    // a driver error: its SQLSTATE is logged, its message (which could hold a bound parameter) is not
    const pgErr = Object.assign(new Error(`duplicate ${value} ${marker}`), { code: 'XX000', severity: 'ERROR' });
    const pg = jest.spyOn(box, 'seal').mockRejectedValue(pgErr);
    captureLogs();
    try {
      r = await as('alice').put(url(ws, 'FIVE_XX')).send({ value });
    } finally {
      pg.mockRestore();
    }
    const logs2 = stopLogs();
    expect(r.status).toBe(500);
    expect(logs2).toMatch(/XX000/);
    expect(logs2.includes(value)).toBe(false);
    expect(logs2.includes(marker)).toBe(false);
    expect(JSON.stringify(r.body).includes(value) || JSON.stringify(r.body).includes(marker)).toBe(false);
    expect(await readSecret(`named:${ws}:FIVE_XX`)).toBeNull();
  });

  test('a lone surrogate in the value is refused with 422 and nothing of it is echoed or stored', async () => {
    const lead = fake('sur');
    for (const raw of [`{"value":"${lead}\\ud800"}`, `{"value":"\\udc00${lead}"}`, `{"value":"${lead}\\ud800x"}`]) {
      const r = await as('alice').put(url(ws, 'SURROGATE')).set('content-type', 'application/json').send(raw);
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body).includes(lead)).toBe(false);
    }
    expect(await readSecret(`named:${ws}:SURROGATE`)).toBeNull();
    const pair = await as('alice').put(url(ws, 'SURROGATE')).send({ value: `${lead}\u{1F600}` });
    expect(pair.status).toBe(200); // a well-formed pair is fine
  });

  test('the gate comes before validation: a member without manage_workspace gets 403 on a bad name or body, with nothing echoed', async () => {
    const value = fake('gate');
    for (const [name, body] of [['lower_name', { value }], ['GATE_OK', { value, extra: value }], ['GATE_OK', { value: '' }], ['GATE_OK', { nope: value }]] as const) {
      const r = await as('bob').put(url(ws, name)).send(body);
      expect([name, r.status]).toEqual([name, 403]);
      expect(JSON.stringify(r.body).includes(value) || JSON.stringify(r.body).includes('lower_name')).toBe(false);
    }
    const key = await mint(['config:read']);
    expect((await http().put(url(ws, 'lower_name')).set(bearer(key.key)).send({ value })).status).toBe(403);
    // with the permission the same requests are 422
    expect((await as('dave').put(url(ws, 'lower_name')).send({ value })).status).toBe(422);
    expect((await as('dave').put(url(ws, 'GATE_OK')).send({ value: '' })).status).toBe(422);
  });

  test('no config route returns a value, a connector linked to a named secret included', async () => {
    const value = fake('route');
    const put = await as('alice').put(url(ws, 'PROBE_ALL')).send({ value });
    const conn = await makeConnector(ws);
    await db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, ws, { connectorId: conn.id }, 'PROBE_ALL'));
    const key = await mint(['config:read', 'config:plan', 'config:apply']);
    const seen: Array<[string, number, unknown]> = [['put', put.status, put.body]];
    for (const who of ['alice', 'carol', 'dave'] as const) {
      const exp = await as(who).get(`/v1/workspaces/${ws}/config/export`);
      expect(exp.status).toBe(200);
      seen.push([`export ${who}`, exp.status, exp.body]);
    }
    const viaKey = await http().get(`/v1/workspaces/${ws}/config/export`).set(bearer(key.key));
    seen.push(['export key', viaKey.status, viaKey.body]);
    for (const [label, r] of [
      ['list', await as('alice').get(url())],
      ['list key', await http().get(url()).set(bearer(key.key))],
      ['samples', await http().post(`/v1/workspaces/${ws}/config/samples/run`).set(bearer(key.key)).send({})],
      ['put key', await http().put(url(ws, 'PROBE_ALL')).set(bearer(key.key)).send({ value })],
    ] as const) seen.push([label, r.status, r.body]);
    for (const [label, status, body] of seen) {
      expect([label, status >= 200 && status < 300]).toEqual([label, true]);
      expect([label, JSON.stringify(body).includes(value)]).toEqual([label, false]);
    }
    // the connector row never exposes the sealed id or the value through the DB roles the app uses
    expect((await as('alice').get(`/v1/connectors/${conn.id}`)).text.includes(value)).toBe(false);
  });

  test('a name that is not UPPER_SNAKE is refused with 422 on set (lower case, digit first, too long, empty, odd characters)', async () => {
    const value = fake('n');
    for (const name of ['lsq_key', 'Lsq_Key', '1LSQ', 'A'.repeat(65), 'LSQ-KEY', 'LSQ.KEY', 'LSQ%20KEY', '_LSQ']) {
      const r = await as('alice').put(url(ws, name)).send({ value });
      expect([name, r.status]).toEqual([name, 422]);
      expect(r.body).toMatchObject({ code: 'validation_failed' });
    }
    const ok = await as('alice').put(url(ws, 'A'.repeat(64))).send({ value });
    expect(ok.status).toBe(200);
    expect((await as('alice').get(url())).body.some((s: { name: string }) => s.name === 'lsq_key')).toBe(false);
  });

  test('invalid body fields are refused with 422: missing, empty, non-string, extra, over the size cap', async () => {
    const big = 'z'.repeat(16 * 1024 + 1);
    for (const body of [{}, { value: '' }, { value: 12 }, { value: null }, { value: 'x', other: 1 }, { value: 'x', name: 'OTHER' }, { value: big }, { values: 'x' }]) {
      const r = await as('alice').put(url(ws, 'BODY_CHECK')).send(body);
      expect([JSON.stringify(body).slice(0, 30), r.status]).toEqual([JSON.stringify(body).slice(0, 30), 422]);
    }
    const arr = await as('alice').put(url(ws, 'BODY_CHECK')).send(['x']);
    expect(arr.status).toBe(422);
    const edge = await as('alice').put(url(ws, 'BODY_CHECK')).send({ value: 'z'.repeat(16 * 1024) });
    expect(edge.status).toBe(200);
    expect((await as('alice').get(url())).body.some((s: { name: string }) => s.name === 'BODY_CHECK')).toBe(true);
  });

  test('tenant wall: another workspace never lists, overwrites or reads this workspace\'s secrets', async () => {
    const mine = fake('mine');
    const theirs = fake('theirs');
    await as('alice').put(url(ws, 'WALL_ONLY_HERE')).send({ value: mine });
    await as('alice').put(url(ws, 'WALL_SHARED')).send({ value: mine });
    expect((await as('bob').put(url(other, 'WALL_SHARED')).send({ value: theirs })).status).toBe(200);
    const theirList = (await as('bob').get(url(other))).body as { name: string }[];
    expect(theirList.map((s) => s.name)).toEqual(['WALL_SHARED']);
    const myList = (await as('alice').get(url())).body as { name: string }[];
    expect(myList.map((s) => s.name)).toEqual(expect.arrayContaining(['WALL_ONLY_HERE', 'WALL_SHARED']));
    // a non-member cannot reach the other workspace through its URL
    const cross = await as('alice').put(url(other, 'WALL_SHARED')).send({ value: fake('x') });
    expect([403, 404]).toContain(cross.status);
    expect([403, 404]).toContain((await as('alice').get(url(other))).status);
    // a key of this workspace cannot act on the other one
    const key = await mint(['config:read', 'config:apply']);
    expect([401, 403, 404]).toContain((await http().put(url(other, 'WALL_SHARED')).set(bearer(key.key)).send({ value: fake('y') })).status);
    expect([401, 403, 404]).toContain((await http().get(url(other)).set(bearer(key.key))).status);
    expect((await readSecret(`named:${other}:WALL_SHARED`)) === theirs).toBe(true);
    expect((await readSecret(`named:${ws}:WALL_SHARED`)) === mine).toBe(true);
    // linking never crosses either: a connector of this workspace cannot take the other workspace's name
    const conn = await makeConnector(ws);
    await expect(db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, ws, { connectorId: conn.id }, 'WALL_ONLY_THERE'))).rejects.toMatchObject({ code: 'not_found' });
  });

  test('permissions: sessions need manage_workspace to set and manage_workspace or manage_tables to list', async () => {
    const value = fake('p');
    expect((await as('bob').put(url(ws, 'PERM_KEY')).send({ value })).status).toBe(403);
    expect((await as('bob').get(url())).status).toBe(403);
    expect((await as('carol').put(url(ws, 'PERM_KEY')).send({ value })).status).toBe(403);
    expect((await as('carol').get(url())).status).toBe(200);
    expect((await as('dave').put(url(ws, 'PERM_KEY')).send({ value })).status).toBe(200);
    expect((await as('dave').get(url())).status).toBe(200);
    expect((await as('alice').put(url(ws, 'PERM_KEY')).send({ value })).status).toBe(200);
    expect((await http().put(url(ws, 'PERM_KEY')).send({ value })).status).toBe(401);
    expect((await http().get(url())).status).toBe(401);
  });

  test('permissions: a key needs config:apply to set and config:read to list; one scope does not cover another', async () => {
    const value = fake('k');
    const read = await mint(['config:read']);
    const plan = await mint(['config:plan']);
    const apply = await mint(['config:apply']);
    expect((await http().get(url()).set(bearer(read.key))).status).toBe(200);
    expect((await http().put(url(ws, 'KEY_PERM')).set(bearer(read.key)).send({ value })).status).toBe(403);
    expect((await http().put(url(ws, 'KEY_PERM')).set(bearer(plan.key)).send({ value })).status).toBe(403);
    expect((await http().get(url()).set(bearer(plan.key))).status).toBe(403);
    expect((await http().get(url()).set(bearer(apply.key))).status).toBe(403);
    const ok = await http().put(url(ws, 'KEY_PERM')).set(bearer(apply.key)).send({ value });
    expect(ok.status).toBe(200);
    expect((await readSecret(`named:${ws}:KEY_PERM`)) === value).toBe(true);
    // the audit entry names the key and attributes the write to the key's creator
    const row = (await audit()).find((r) => r.target_id === 'KEY_PERM')!;
    expect(row.actor_id).toBe(SEED.users.alice);
    expect(row.data).toEqual({ name: 'KEY_PERM', apiKeyId: apply.id });
    expect(JSON.stringify(row).includes(value)).toBe(false);
  });

  test('a break-glass session is refused on set (and so cannot change a secret)', async () => {
    const breakGlass = { grantId: 'g', expiresAt: '2099-01-01T00:00:00Z', includeHidden: false, includeHiddenState: 'none' as const };
    await expect(svc.set(ctxFor(ws, 'alice', { breakGlass }), 'BG_KEY', fake('bg'))).rejects.toMatchObject({ code: 'forbidden' });
    expect(await readSecret(`named:${ws}:BG_KEY`)).toBeNull();
    // a read is allowed, as elsewhere in config
    await expect(svc.list(ctxFor(ws, 'alice', { breakGlass }))).resolves.toBeInstanceOf(Array);
  });

  test('set and list through the service: list is names only, in name order, and a failed set leaves nothing behind', async () => {
    await expect(svc.set(ctxFor(ws), 'bad name', fake('s'))).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(svc.set(ctxFor(ws), 'SVC_EMPTY', '')).rejects.toMatchObject({ code: 'validation_failed' });
    expect(await readSecret(`named:${ws}:SVC_EMPTY`)).toBeNull();
    await svc.set(ctxFor(ws), 'SVC_B', fake('b'));
    await svc.set(ctxFor(ws), 'SVC_A', fake('a'));
    const names = (await svc.list(ctxFor(ws))).map((s) => s.name);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual(expect.arrayContaining(['SVC_A', 'SVC_B']));
    expect(Object.keys((await svc.list(ctxFor(ws)))[0]!).sort()).toEqual(['name', 'set', 'updatedAt', 'updatedBy']);
  });

  test('an internal-token caller and a non-user actor are refused on set and list, and nothing is stored', async () => {
    const value = fake('int');
    const tok = await t.app.get(InternalTokenService, { strict: false }).sign({ sub: 'svc-test', scope: 'config:apply config:read', workspaceId: ws });
    const put = await http().put(url(ws, 'INT_TOKEN')).set('x-wb-internal', tok).send({ value });
    const get = await http().get(url()).set('x-wb-internal', tok);
    expect([401, 403]).toContain(put.status);
    expect([401, 403]).toContain(get.status);
    expect(JSON.stringify([put.body, get.body]).includes(value)).toBe(false);
    const sys = { workspaceId: ws, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} }, requestId: 'req-config-secrets-sys' } as unknown as TenantContext;
    await expect(svc.set(sys, 'INT_TOKEN', value)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(svc.list(sys)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await readSecret(`named:${ws}:INT_TOKEN`)).toBeNull();
  });

  test('linkInTx with a connector or connection of another workspace, or with another workspace id, fails cleanly and links nothing', async () => {
    await svc.set(ctxFor(ws), 'WALL_KEY', fake('wall'));
    await svc.set(ctxFor(other, 'bob'), 'WALL_KEY', fake('wall-other'));
    const foreignConn = await makeConnector(other);
    const foreignFlow = await makeConnection(other, { connectorKey: 'rest', name: 'Foreign feed', config: { baseUrl: 'https://feed.example.test', auth: 'bearer' } }, { by: 'bob' });
    const ownConn = await makeConnector(ws);
    for (const target of [{ connectorId: foreignConn.id }, { inflowConnectionId: foreignFlow.id }]) {
      await expect(db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, ws, target, 'WALL_KEY'))).rejects.toMatchObject({ code: expect.stringMatching(/not_found|forbidden/) });
    }
    // another workspace's id passed from a tenant context of this one: the database refuses it
    await expect(db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, other, { connectorId: foreignConn.id }, 'WALL_KEY'))).rejects.toMatchObject({ code: expect.stringMatching(/not_found|forbidden/) });
    await expect(db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, other, { connectorId: ownConn.id }, 'WALL_KEY'))).rejects.toMatchObject({ code: expect.stringMatching(/not_found|forbidden/) });
    const rows = await adminSql<{ secret_name: string | null }>(`select secret_name from public.connectors where id = any($1::uuid[])`, [[foreignConn.id, ownConn.id]]);
    expect(rows.map((r) => r.secret_name)).toEqual([null, null]);
    expect((await adminSql<{ secret_name: string | null }>(`select secret_name from public.inflow_connections where id = $1`, [foreignFlow.id]))[0]!.secret_name).toBeNull();
  });

  test('rotation: set after link changes what a linked connector resolves to', async () => {
    const v1 = fake('r1');
    const v2 = fake('r2');
    const conn = await makeConnector(ws);
    const inflow = await makeConnection(ws, { connectorKey: 'rest', name: 'Rotation feed', config: { baseUrl: 'https://feed.example.test', auth: 'bearer' } });
    const ctx = ctxFor(ws);
    await svc.set(ctx, 'ROT_KEY', v1);
    await db.withTenant(ctx, async (tx) => {
      await svc.linkInTx(tx, ws, { connectorId: conn.id }, 'ROT_KEY');
      await svc.linkInTx(tx, ws, { inflowConnectionId: inflow.id }, 'ROT_KEY');
    });
    const connectors = t.app.get(SecretsService, { strict: false });
    const inflows = t.app.get(InflowSecretStore, { strict: false });
    const read = () => db.withTenant(ctx, async (tx) => ({ c: await connectors.value(tx, ws, conn.id), i: await inflows.get(tx, ws, `conn:${inflow.id}`) }));
    const before = await read();
    expect(before.c === v1).toBe(true);
    expect(before.i === v1).toBe(true);
    await svc.set(ctx, 'ROT_KEY', v2);
    const after = await read();
    expect(after.c === v2).toBe(true);
    expect(after.i === v2).toBe(true);
    expect(after.c === before.c).toBe(false);
    // both still name the secret, and the audit trail has the two sets and the name only
    const sets = (await audit()).filter((r) => r.target_id === 'ROT_KEY');
    expect(sets).toHaveLength(2);
    expect(JSON.stringify(sets).includes(v1) || JSON.stringify(sets).includes(v2)).toBe(false);
    const [row] = await adminSql<{ secret_name: string | null }>(`select secret_name from public.connectors where id = $1`, [conn.id]);
    expect(row!.secret_name).toBe('ROT_KEY');
  });

  test('linking a name that is not set fails cleanly and changes nothing', async () => {
    const conn = await makeConnector(ws);
    const inflow = await makeConnection(ws, { connectorKey: 'rest', name: 'Unlinked feed', config: { baseUrl: 'https://feed.example.test', auth: 'bearer' } });
    for (const target of [{ connectorId: conn.id }, { inflowConnectionId: inflow.id }]) {
      await expect(db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, ws, target, 'NEVER_SET'))).rejects.toMatchObject({ code: 'not_found' });
    }
    await expect(db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, ws, { connectorId: conn.id }, 'lower'))).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, ws, { connectorId: '00000000-0000-4000-8000-000000000000' }, 'LSQ_KEY'))).rejects.toMatchObject({ code: 'not_found' });
    const [c] = await adminSql<{ secret_name: string | null }>(`select secret_name from public.connectors where id = $1`, [conn.id]);
    const [i] = await adminSql<{ secret_name: string | null }>(`select secret_name from public.inflow_connections where id = $1`, [inflow.id]);
    expect([c!.secret_name, i!.secret_name]).toEqual([null, null]);
  });

  test('linkInTx inside a caller transaction rolls back with it', async () => {
    const conn = await makeConnector(ws);
    const inflow = await makeConnection(ws, { connectorKey: 'rest', name: 'Rollback feed', config: { baseUrl: 'https://feed.example.test', auth: 'bearer' } });
    await svc.set(ctxFor(ws), 'RB_KEY', fake('rb'));
    await expect(
      db.withTenant(ctxFor(ws), async (tx) => {
        await svc.linkInTx(tx, ws, { connectorId: conn.id }, 'RB_KEY');
        await svc.linkInTx(tx, ws, { inflowConnectionId: inflow.id }, 'RB_KEY');
        throw new Error('caller failed after linking');
      }),
    ).rejects.toThrow('caller failed after linking');
    const [c] = await adminSql<{ secret_name: string | null }>(`select secret_name from public.connectors where id = $1`, [conn.id]);
    const [i] = await adminSql<{ secret_name: string | null }>(`select secret_name from public.inflow_connections where id = $1`, [inflow.id]);
    expect([c!.secret_name, i!.secret_name]).toEqual([null, null]);
    await db.withTenant(ctxFor(ws), (tx) => svc.linkInTx(tx, ws, { connectorId: conn.id }, 'RB_KEY'));
    expect((await adminSql<{ secret_name: string | null }>(`select secret_name from public.connectors where id = $1`, [conn.id]))[0]!.secret_name).toBe('RB_KEY');
  });

  test('set is rate limited like the other config routes', async () => {
    const own = (await makeWorkspace('alice')).id;
    const key = await mint(['config:apply'], own);
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) statuses.push((await http().put(url(own, 'RATE_KEY')).set(bearer(key.key)).send({ value: fake('rl') })).status);
    expect(statuses).toContain(429);
    expect(statuses[0]).toBe(200);
  });
});
