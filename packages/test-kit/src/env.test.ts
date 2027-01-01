import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startFakePlatform, type FakePlatform } from './__test__/fake-platform.ts';
import { freshWorkspace, sweepStale, teardown, testUsers } from './env.ts';
import { writeRun } from './registry.ts';

const here = dirname(fileURLToPath(import.meta.url));
const PASSWORD = 'runner-not-a-real-password';
const jwt = (sub: string): string => `h.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 900 })).toString('base64url')}.s`;
const RUNNER = 'uid:runner@example.test';

let fake: FakePlatform;
let root: string;
let pkg: string;
let out: string;
const saved = { ...process.env };

function routes(f: FakePlatform, deleted: string[] = [], owned: Record<string, string> = {}): void {
  f.routes.clear();
  f.routes.set('POST /v1/auth/sign-in/email', (r) => {
    const email = (r.body as { email: string }).email;
    return { body: {}, headers: { 'set-cookie': `s=${email}; Path=/` } };
  });
  f.routes.set('GET /v1/auth/token', (r) => ({ body: { token: jwt(`uid:${String(r.headers.cookie).replace(/^s=/, '')}`) } }));
  f.routes.set('POST /v1/workspaces', () => ({ status: 201, body: { id: 'w1', slug: 'wbtest-1700000000-0123abcd', ownerId: RUNNER } }));
  f.routes.set('PUT /v1/workspaces/wbtest-1700000000-0123abcd/config/policy', () => ({ body: { fourEyes: 'strict' } }));
  f.routes.set('POST /v1/workspaces/wbtest-1700000000-0123abcd/invitations', (r) => {
    const email = (r.body as { emails: string[] }).emails[0]!;
    return { status: 201, body: [{ invitation: {}, link: `http://127.0.0.1:1/invite/tok-${email}`, emailSent: false }] };
  });
  f.routes.set('POST /v1/auth/sign-up/email', (r) => ({ body: { user: { id: `uid:${(r.body as { email: string }).email}` } } }));
  f.routes.set('POST /v1/invitations/*', () => ({ body: {} }));
  f.routes.set('POST /v1/workspaces/wbtest-1700000000-0123abcd/api-keys', () => ({ status: 201, body: { key: 'wb_fake.key.value' } }));
  f.routes.set('POST /v1/workspaces/wbtest-1700000000-0123abcd/config/plans/p1/approve', () => ({ body: {} }));
  f.routes.set('POST /__wb/*', () => ({ body: {} }));
  f.routes.set('GET /v1/workspaces/*', (r) => {
    const slug = r.url.split('?')[0]!.split('/')[3]!;
    if (r.url.includes('/runs')) return { body: { items: [{ id: 'run-1' }] } };
    return { body: { slug, ownerId: owned[slug] ?? RUNNER } };
  });
  f.routes.set('POST /v1/runs/*', () => ({ body: {} }));
  f.routes.set('POST /v1/workspaces/*/delete', () => ({ body: {} }));
  f.routes.set('GET /v1/workspaces', () => ({ body: [
    { slug: 'wbtest-1000000000-aaaaaaaa', role: 'owner', status: 'active' },
    { slug: `wbtest-${Math.floor(Date.now() / 1000)}-bbbbbbbb`, role: 'owner', status: 'active' },
    { slug: 'wbtest-1000000000-cccccccc', role: 'admin', status: 'active' },
    { slug: 'wbtest-1000000000-dddddddd', role: 'owner', status: 'active' },
    { slug: 'other-workspace', role: 'owner', status: 'active' },
  ] }));
  // delete is recorded through the request log; this handler tags it
  const del = f.routes.get('POST /v1/workspaces/*/delete')!;
  f.routes.set('POST /v1/workspaces/*', (r) => (r.url.endsWith('/delete') ? (deleted.push(r.url.split('/')[3]!), del(r)) : { body: {} }));
}

before(async () => {
  fake = await startFakePlatform();
  root = mkdtempSync(join(tmpdir(), 'kit-env-'));
  pkg = join(root, 'pkg');
  out = join(root, 'out');
  mkdirSync(join(pkg, 'environments'), { recursive: true });
  writeFileSync(join(pkg, 'environments', 'dev.yaml'), `key: dev\nserver: ${fake.url}\nworkspace: main\nlock: open\n`);
  writeFileSync(join(pkg, 'environments', 'prod.yaml'), 'key: prod\nserver: https://wb.prod.example.test\nworkspace: main\n');
  Object.assign(process.env, {
    WB_TEST_OPS_URL: 'http://127.0.0.1:1',
    WB_TEST_RUNNER_EMAIL: 'runner@example.test',
    WB_TEST_RUNNER_PASSWORD: PASSWORD,
    WB_TEST_OUT_DIR: out,
    WB_BIN: join(here, '__test__', 'fake-wb.mjs'),
  });
});
after(async () => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  fake.requests.length = 0;
  rmSync(out, { recursive: true, force: true }); // one registry per test
});

const fakeLogin = async (o: { statePath: string; password: string; email: string }): Promise<void> => {
  writeFileSync(o.statePath, JSON.stringify({ cookies: [{ name: 's', value: o.email }], origins: [] }), { mode: 0o644 });
};

describe('[testing] test-kit env', () => {
  test('freshWorkspace refuses env prod and any env whose server is prod\'s, with no request made', async () => {
    routes(fake);
    await assert.rejects(freshWorkspace(pkg, { env: 'prod' }), (e: Error) => (e as { code?: string }).code === 'prod_refused');
    const old = process.env.WB_SERVER_DEV;
    process.env.WB_SERVER_DEV = 'https://wb.prod.example.test';
    try {
      await assert.rejects(freshWorkspace(pkg, { env: 'dev' }), (e: Error) => (e as { code?: string }).code === 'prod_refused');
    } finally {
      if (old === undefined) delete process.env.WB_SERVER_DEV;
      else process.env.WB_SERVER_DEV = old;
    }
    assert.equal(fake.requests.length, 0);
  });

  test('freshWorkspace plans, gets a second person\'s approval, then applies that plan id', async () => {
    routes(fake);
    const f = await freshWorkspace(pkg, { env: 'dev' });
    assert.equal(f.planId, 'p1');
    assert.equal(f.deploymentId, 'd1');
    assert.match(f.env, /^kit_[0-9a-f]{8}$/);
    const seq = fake.requests.map((r) => `${r.method} ${r.url}`).filter((u) => /__wb|\/approve$/.test(u));
    assert.deepEqual(seq, ['POST /__wb/plan', 'POST /v1/workspaces/wbtest-1700000000-0123abcd/config/plans/p1/approve', 'POST /__wb/apply']);
    const approve = fake.requests.find((r) => r.url.endsWith('/approve'))!;
    const bearer = String(approve.headers.authorization).replace('Bearer ', '');
    const sub = (JSON.parse(Buffer.from(bearer.split('.')[1]!, 'base64url').toString()) as { sub: string }).sub;
    assert.match(sub, /^uid:approver\.[0-9a-f]{8}@example\.test$/); // not the runner
    assert.ok(!JSON.stringify(f).includes('wb_fake'));
    const run = JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')) as { workspaces: { slug: string }[] };
    assert.equal(run.workspaces[0]!.slug, 'wbtest-1700000000-0123abcd');
  });

  test('the API key reaches wb only through the child env, never argv', async () => {
    routes(fake);
    const f = await freshWorkspace(pkg, { env: 'dev' });
    const lines = readFileSync(join(f.pkgCopy, '.fake-wb-log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; keyInArgv: boolean; keyInEnv: boolean; envNames: string[] });
    assert.equal(lines.length, 2);
    for (const l of lines) {
      assert.equal(l.keyInEnv, true);
      assert.equal(l.keyInArgv, false);
      assert.ok(l.argv.includes('--json') && l.argv.includes('--dir'));
      assert.ok(!l.envNames.some((n) => /^WB_TEST_RUNNER/.test(n)), 'the runner password is not passed on');
    }
  });

  test('testUsers emails all end in @example.test and carry the run id; one storageState per role, 0600, no password', async () => {
    routes(fake);
    const f = await freshWorkspace(pkg, { env: 'dev' });
    const runId = f.env.slice(4);
    const users = await testUsers(['dispatcher', 'viewer'], { browserLogin: fakeLogin });
    assert.equal(users.length, 2);
    for (const u of users) {
      assert.ok(u.email.endsWith('@example.test') && u.email.includes(runId));
      assert.equal(statSync(u.storageState).mode & 0o777, 0o600);
      assert.ok(!readFileSync(u.storageState, 'utf8').includes(PASSWORD));
    }
    const signUps = fake.requests.filter((r) => r.url === '/v1/auth/sign-up/email');
    assert.ok(signUps.every((r) => typeof r.headers['x-invite-token'] === 'string'));
    const invites = fake.requests.filter((r) => r.url.endsWith('/invitations')).map((r) => r.body as { role: string; roleKeys: string[] });
    assert.deepEqual(invites.at(-1), { emails: [`viewer.${runId}@example.test`], role: 'member', roleKeys: ['viewer'], attributes: {} });
    const run = JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')) as { users: unknown[] };
    assert.ok(!JSON.stringify(run).includes('password'));
    assert.equal(run.users.length, 2);
  });

  test('teardown deletes only workspaces in this run\'s registry, cancels their running runs first, and reports any left', async () => {
    const deleted: string[] = [];
    routes(fake, deleted);
    await freshWorkspace(pkg, { env: 'dev' });
    const reg = JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')) as Parameters<typeof writeRun>[1];
    reg.workspaces.push({ slug: 'production-main', key: 'production-main', id: 'x', env: 'dev', createdAt: '2026-10-21T00:00:00Z' });
    writeRun(out, reg);
    fake.requests.length = 0;
    const r = await teardown();
    assert.deepEqual(deleted, ['wbtest-1700000000-0123abcd']);
    assert.equal(r.workspacesDeleted, 1);
    assert.equal(r.runsCancelled, 1);
    assert.deepEqual(r.left, ['production-main']);
    const seq = fake.requests.map((x) => `${x.method} ${x.url.split('?')[0]}`).filter((u) => /cancel|delete/.test(u));
    assert.deepEqual(seq, ['POST /v1/runs/run-1/cancel', 'POST /v1/workspaces/wbtest-1700000000-0123abcd/delete']);
    assert.deepEqual(fake.requests.find((x) => x.url.endsWith('/delete'))!.body, { confirmKey: 'wbtest_1700000000_0123abcd' }); // the workspace key, not the slug
  });

  test('teardown with keep leaves everything', async () => {
    routes(fake);
    await freshWorkspace(pkg, { env: 'dev' });
    fake.requests.length = 0;
    const r = await teardown({ keep: true });
    assert.equal(r.workspacesDeleted, 0);
    assert.equal(fake.requests.length, 0);
  });

  test('sweepStale removes only runner-owned wbtest-* workspaces older than 2 h', async () => {
    const deleted: string[] = [];
    routes(fake, deleted, { 'wbtest-1000000000-dddddddd': 'uid:someone-else' });
    await freshWorkspace(pkg, { env: 'dev' });
    deleted.length = 0;
    const r = await sweepStale();
    assert.deepEqual(deleted, ['wbtest-1000000000-aaaaaaaa']); // not the new one, the admin one, the one another user owns, or a non-wbtest slug
    assert.equal(r.workspacesDeleted, 1);
  });

  test('a failure after the workspace exists deletes it and removes the temp copy', async () => {
    const deleted: string[] = [];
    routes(fake, deleted);
    fake.routes.set('POST /v1/workspaces/wbtest-1700000000-0123abcd/api-keys', () => ({ status: 500, body: { message: 'Asha Testcase' } }));
    await assert.rejects(freshWorkspace(pkg, { env: 'dev' }), (e: Error) => !e.message.includes('Asha'));
    assert.deepEqual(deleted, ['wbtest-1700000000-0123abcd']);
  });
});
