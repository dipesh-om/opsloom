import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// [platform-admin] Track X1 Task 3. Runs only against the local stack named by PLATFORM_BOOTSTRAP_TEST_DATABASE_URL (a
// test-only variable, never the operator's PLATFORM_BOOTSTRAP_DATABASE_URL); without it the whole file is skipped, and a
// host other than 127.0.0.1/localhost is refused. Scenarios that need an empty owner table empty `platform_members` (with the last-owner
// trigger disabled) and restore the seeded members in a `finally`, so run them against a local stack only, never in parallel
// with the integration suite.
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'platform-bootstrap.mjs');
const URL_ = process.env.PLATFORM_BOOTSTRAP_TEST_DATABASE_URL;
if (URL_ && !['127.0.0.1', 'localhost'].includes(new URL(URL_).hostname)) throw new Error('PLATFORM_BOOTSTRAP_TEST_DATABASE_URL must point at 127.0.0.1 or localhost');

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, PLATFORM_BOOTSTRAP_DATABASE_URL: URL_, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

let admin;
let saved;
const TEST_EMAIL = 'bootstrap-test@example.com';
const UNCONFIRMED_EMAIL = 'bootstrap-unconfirmed@example.com';

async function insertAuthUser(email, confirmed) {
  await admin.query('delete from public.platform_members where user_id in (select id from identity.users where email = $1)', [email]);
  await admin.query('delete from identity.users where email = $1', [email]);
  const { rows } = await admin.query(
    `insert into identity.users (email, email_verified, name) values ($1, $2, 'Bootstrap test') returning id`,
    [email, confirmed],
  );
  return rows[0].id;
}

describe('[platform-admin] bootstrap script', { skip: !URL_ && 'set PLATFORM_BOOTSTRAP_TEST_DATABASE_URL (local stack only)' }, () => {
  before(async () => {
    admin = new pg.Client({ connectionString: URL_ });
    await admin.connect();
    ({ rows: saved } = await admin.query('select user_id, role from public.platform_members'));
    await admin.query('delete from identity.users where email = any($1)', [[TEST_EMAIL, UNCONFIRMED_EMAIL]]);
  });
  after(async () => {
    await admin.query('delete from public.platform_members where user_id in (select id from identity.users where email = $1)', [TEST_EMAIL]).catch(() => undefined);
    await admin.query('delete from identity.users where email = any($1)', [[TEST_EMAIL, UNCONFIRMED_EMAIL]]);
    await admin.end();
  });

  test('refuses when an owner exists', async () => {
    assert.ok(saved.some((m) => m.role === 'platform_owner'), 'the seed must provide an owner (pat)');
    const r = await run(['--email', 'alice@example.com']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /platform owner already exists/);
    const { rows } = await admin.query(`select 1 from public.platform_members where user_id = '11111111-1111-1111-1111-111111111111'`);
    assert.equal(rows.length, 0);
  });

  test('requires --email and a connection URL', async () => {
    assert.equal((await run([])).code, 2);
    const r = await run(['--email', 'alice@example.com'], { PLATFORM_BOOTSTRAP_DATABASE_URL: '' });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /PLATFORM_BOOTSTRAP_DATABASE_URL/);
  });

  test('creates the first owner on an empty table and writes platform.bootstrap (committed run, cleaned up here)', async () => {
    await admin.query('alter table public.platform_members disable trigger keep_last_platform_owner');
    await admin.query('delete from public.platform_members');
    try {
      await insertAuthUser(TEST_EMAIL, true);
      const r = await run(['--email', TEST_EMAIL]);
      assert.equal(r.code, 0, r.stderr);
      assert.doesNotMatch(r.stdout + r.stderr, /postgres:postgres|password/i);
      const { rows } = await admin.query(`select m.role from public.platform_members m join identity.users u on u.id = m.user_id where u.email = $1`, [TEST_EMAIL]);
      assert.deepEqual(rows, [{ role: 'platform_owner' }]);
      const a = await admin.query(`select actor_id, action, target_type, data from public.platform_audit_log where action = 'platform.bootstrap' order by created_at desc limit 1`);
      assert.equal(a.rows[0].actor_id, null);
      assert.equal(a.rows[0].target_type, 'platform_member');
      assert.equal(a.rows[0].data.via, 'cli');
      assert.ok('host' in a.rows[0].data && 'osUser' in a.rows[0].data);
    } finally {
      await admin.query('delete from public.platform_members');
      for (const m of saved) await admin.query('insert into public.platform_members (user_id, role) values ($1, $2) on conflict do nothing', [m.user_id, m.role]);
      await admin.query('alter table public.platform_members enable trigger keep_last_platform_owner');
    }
  });

  test('refuses an unknown or unconfirmed email without changing anything', async () => {
    await insertAuthUser(UNCONFIRMED_EMAIL, false);
    await admin.query('alter table public.platform_members disable trigger keep_last_platform_owner');
    await admin.query('delete from public.platform_members');
    try {
      for (const email of ['nobody-here@example.com', UNCONFIRMED_EMAIL]) {
        const r = await run(['--email', email]);
        assert.equal(r.code, 1, email);
        assert.match(r.stderr, /no user has that email|not confirmed/i);
      }
      const { rows } = await admin.query('select count(*)::int as n from public.platform_members');
      assert.equal(rows[0].n, 0);
    } finally {
      for (const m of saved) await admin.query('insert into public.platform_members (user_id, role) values ($1, $2) on conflict do nothing', [m.user_id, m.role]);
      await admin.query('alter table public.platform_members enable trigger keep_last_platform_owner');
    }
  });

  test('two concurrent runs on an empty table: exactly one succeeds', async () => {
    await insertAuthUser(TEST_EMAIL, true);
    await admin.query('alter table public.platform_members disable trigger keep_last_platform_owner');
    await admin.query('delete from public.platform_members');
    try {
      const [a, b] = await Promise.all([run(['--email', TEST_EMAIL]), run(['--email', TEST_EMAIL])]);
      const codes = [a.code, b.code].sort();
      assert.deepEqual(codes, [0, 1], `${a.stderr} | ${b.stderr}`);
      const loser = a.code === 1 ? a : b;
      assert.match(loser.stderr, /platform owner already exists/);
      const { rows } = await admin.query(`select count(*)::int as n from public.platform_members where role = 'platform_owner'`);
      assert.equal(rows[0].n, 1);
    } finally {
      await admin.query('delete from public.platform_members');
      for (const m of saved) await admin.query('insert into public.platform_members (user_id, role) values ($1, $2) on conflict do nothing', [m.user_id, m.role]);
      await admin.query('alter table public.platform_members enable trigger keep_last_platform_owner');
    }
  });

  test('seed users pat, quinn and vera hold the three roles', async () => {
    const { rows } = await admin.query(`select u.email, m.role from public.platform_members m join identity.users u on u.id = m.user_id where u.email = any($1) order by u.email`, [['pat@example.com', 'quinn@example.com', 'vera@example.com']]);
    assert.deepEqual(rows, [
      { email: 'pat@example.com', role: 'platform_owner' },
      { email: 'quinn@example.com', role: 'platform_admin' },
      { email: 'vera@example.com', role: 'platform_viewer' },
    ]);
  });
});
