import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { startFakePlatform, type FakePlatform } from './__test__/fake-platform.ts';
import { apiAs, configureKit, createRow, kitApi, linkTo, loadFixtures, resetKit } from './builders.ts';
import { createKitClient } from './client.ts';
import { writeRun } from './registry.ts';

let fake: FakePlatform;
const tmp = mkdtempSync(join(tmpdir(), 'kit-builders-'));
let n = 0;
before(async () => {
  fake = await startFakePlatform();
});
after(async () => {
  await fake.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  fake.requests.length = 0;
  fake.routes.clear();
  fake.routes.set('GET /v1/workspaces/w1/modules', () => ({ body: [{ id: 'm1', tables: [{ id: 't-sites', key: 'sites' }, { id: 't-wo', key: 'work_orders' }] }] }));
  fake.routes.set('POST /v1/tables/t-sites/rows', () => ({ status: 201, body: { id: `r-site-${++n}` } }));
  fake.routes.set('POST /v1/tables/t-wo/rows', () => ({ status: 201, body: { id: `r-wo-${++n}` } }));
  configureKit({ client: createKitClient({ baseUrl: fake.url, auth: { apiKey: 'wb_fake.key.value' } }), workspaceId: 'w1', outDir: join(tmp, `o${n}`) });
});
afterEach(() => resetKit());

describe('[testing] test-kit builders', () => {
  test('createRow resolves a table key to its id once and posts values', async () => {
    const a = await createRow('sites', { site_code: 'S-1' }, { key: 'S-1' });
    await createRow('sites', { site_code: 'S-2' }, { key: 'S-2' });
    assert.equal(a.table, 'sites');
    assert.equal(a.key, 'S-1');
    assert.equal(fake.requests.filter((r) => r.url === '/v1/workspaces/w1/modules').length, 1);
    const posts = fake.requests.filter((r) => r.method === 'POST');
    assert.deepEqual(posts[0]!.body, { values: { site_code: 'S-1' } });
  });

  test('createRow with an unknown table is refused by key only', async () => {
    await assert.rejects(createRow('nope', {}), (e: Error) => (e as { code?: string }).code === 'unknown_row' && e.message.includes('nope'));
  });

  test('linkTo returns the registry id without a request', async () => {
    const a = await createRow('sites', { site_code: 'S-1' }, { key: 'S-1' });
    fake.requests.length = 0;
    assert.equal(await linkTo('sites', 'S-1'), a.id);
    assert.equal(fake.requests.length, 0);
    await assert.rejects(linkTo('sites', 'S-404'), (e: Error) => (e as { code?: string }).code === 'unknown_row');
  });

  test('createRow with a linkTo value links the rows', async () => {
    const site = await createRow('sites', { site_code: 'S-1' }, { key: 'S-1' });
    await createRow('work_orders', { wo_no: 'WO-1', site: await linkTo('sites', 'S-1') }, { key: 'WO-1' });
    const last = fake.requests.filter((r) => r.method === 'POST').at(-1)!;
    assert.deepEqual((last.body as { values: Record<string, unknown> }).values.site, site.id);
  });

  test('loadFixtures loads files in name order, records every row key, and returns counts only', async () => {
    const dir = join(tmp, 'fx');
    mkdirSync(dir);
    writeFileSync(join(dir, '30-work_orders.yaml'), 'key: wo_no\nrows:\n  - wo_no: WO-1\n    site: { $link: sites/S-1 }\n');
    writeFileSync(join(dir, '10-sites.csv'), 'site_code,name\nS-1,North Depot\nS-2,South Depot\n');
    const out = await loadFixtures(dir);
    assert.deepEqual(out, { tables: 2, rows: 3, byTable: { sites: 2, work_orders: 1 } });
    const posts = fake.requests.filter((r) => r.method === 'POST');
    assert.deepEqual(posts.map((p) => p.url), ['/v1/tables/t-sites/rows', '/v1/tables/t-sites/rows', '/v1/tables/t-wo/rows']);
    const siteId = (await linkTo('sites', 'S-1'));
    assert.equal((posts[2]!.body as { values: { site: string } }).values.site, siteId);
    assert.ok(!JSON.stringify(out).includes('North'));
  });

  test('a $user reference takes the id of the run user holding that role, and an unknown role is refused', async () => {
    const out = join(tmp, 'ou');
    const dir = join(tmp, 'fxu');
    mkdirSync(dir);
    writeFileSync(join(dir, '10-sites.yaml'), 'key: site_code\nrows:\n  - site_code: S-1\n    owner: { $user: technician }\n');
    configureKit({ client: createKitClient({ baseUrl: fake.url, auth: { apiKey: 'wb_fake.key.value' } }), workspaceId: 'w1', outDir: out });
    writeRun(out, { runId: 'r', workspaces: [], users: [{ role: 'technician', email: 'x@example.test', userId: 'u-tech', workspace: 'w' }], rows: {} });
    await loadFixtures(dir);
    assert.equal((fake.requests.filter((r) => r.method === 'POST')[0]!.body as { values: { owner: string } }).values.owner, 'u-tech');
    writeFileSync(join(dir, '10-sites.yaml'), 'key: site_code\nrows:\n  - site_code: S-2\n    owner: { $user: ghost }\n');
    await assert.rejects(loadFixtures(dir), (e: Error) => (e as { code?: string }).code === 'unknown_role');
  });

  test('a $link to a row that was not loaded is refused by key', async () => {
    const dir = join(tmp, 'fx2');
    mkdirSync(dir);
    writeFileSync(join(dir, '30-work_orders.yaml'), 'key: wo_no\nrows:\n  - wo_no: WO-1\n    site: { $link: sites/S-9 }\n');
    await assert.rejects(loadFixtures(dir), (e: Error) => (e as { code?: string }).code === 'unknown_row' && e.message.includes('sites/S-9'));
  });

  test('kitApi and apiAs need configuration; apiAs asks the session provider for the role', async () => {
    assert.ok(await kitApi());
    await assert.rejects(apiAs('dispatcher'), (e: Error) => (e as { code?: string }).code === 'unknown_role');
    const c = createKitClient({ baseUrl: fake.url, auth: { apiKey: 'k' } });
    configureKit({ client: c, workspaceId: 'w1', outDir: tmp, sessionFor: async (role) => (role === 'dispatcher' ? c : undefined) });
    assert.equal(await apiAs('dispatcher'), c);
    await assert.rejects(apiAs('ghost'), (e: Error) => (e as { code?: string }).code === 'unknown_role');
  });

  test('fixture files load in numeric order, and a table created later is found after one refetch', async () => {
    const dir = join(tmp, 'fx3');
    mkdirSync(dir);
    writeFileSync(join(dir, '10-sites.csv'), 'site_code\nS-1\n');
    writeFileSync(join(dir, '9-work_orders.yaml'), 'key: wo_no\nrows:\n  - wo_no: WO-1\n');
    await loadFixtures(dir);
    assert.deepEqual(fake.requests.filter((r) => r.method === 'POST').map((p) => p.url), ['/v1/tables/t-wo/rows', '/v1/tables/t-sites/rows']);
    let late = false;
    fake.routes.set('GET /v1/workspaces/w1/modules', () => ({ body: [{ id: 'm1', tables: late ? [{ id: 't-late', key: 'late' }] : [] }] }));
    fake.routes.set('POST /v1/tables/t-late/rows', () => ({ status: 201, body: { id: 'r-late' } }));
    resetKit();
    configureKit({ client: createKitClient({ baseUrl: fake.url, auth: { apiKey: 'k' } }), workspaceId: 'w1' });
    const p = createRow('late', {});
    late = true;
    assert.equal((await p).id, 'r-late');
  });
});
