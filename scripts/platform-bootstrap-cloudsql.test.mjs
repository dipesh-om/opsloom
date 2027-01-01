// [platform-admin] `platform-bootstrap.mjs` on Cloud SQL: the `postgres` login is a cloudsqlsuperuser member (CREATEROLE, not a superuser)
// and holds only ADMIN on wb_owner after the baseline. Unit tests with a fake client; the real run is opt-in (a SCRATCH cluster only):
//   CLOUDSQL_STANDIN_URL=postgresql://<nonsuper createrole createdb login>:<pw>@127.0.0.1:<port>/postgres
//   CLOUDSQL_SUPER_URL=postgresql://postgres:<pw>@127.0.0.1:<port>/postgres                                (same cluster)
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { bootstrap, tlsProblem } from './platform-bootstrap.mjs';

const GRANT = 'grant wb_owner to session_user with set true, inherit false';
const REVOKE = 'revoke wb_owner from session_user';

// A fake pg client: `rolsuper` answers the role lookup; `fail(sql)` may throw for a statement.
function fake({ rolsuper, isOwner = false, canSet = false, fail, owner = false, user = { id: 'u1', confirmed: true, has_profile: true } } = {}) {
  const log = [];
  const client = {
    log,
    connect: async () => {},
    end: async () => {},
    query: async (sql) => {
      log.push(sql.replace(/\s+/g, ' ').trim());
      const f = fail?.(sql);
      if (f) throw f;
      if (/from pg_roles/.test(sql)) return { rows: [{ rolsuper }], rowCount: 1 };
      if (/pg_has_role/.test(sql)) return { rows: [{ is_owner: isOwner, can_set: canSet }], rowCount: 1 };
      if (/from public\.platform_members/.test(sql)) return { rows: [], rowCount: owner ? 1 : 0 };
      if (/from identity\.users/.test(sql)) return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
      return { rows: [], rowCount: 0 };
    },
  };
  return client;
}
const go = (c) => bootstrap({ url: 'postgresql://x@127.0.0.1/db', email: 'a@example.com', host: 'h', osUser: 'o', newClient: () => c });
const denied = (m = 'permission denied') => Object.assign(new Error(m), { code: '42501' });

describe('[platform-admin] bootstrap as a CREATEROLE non-superuser (Cloud SQL)', () => {
  test('a superuser never grants nor switches role', async () => {
    const c = fake({ rolsuper: true });
    assert.equal((await go(c)).code, 0);
    assert.ok(!c.log.some((q) => /^(grant|revoke|set local role|reset role)/.test(q)), c.log.join('\n'));
  });
  test('a non-superuser is granted SET inside the transaction, works as wb_owner, and the grant is revoked before the commit', async () => {
    const c = fake({ rolsuper: false });
    assert.equal((await go(c)).code, 0);
    const at = (q) => c.log.indexOf(q);
    assert.ok(at('begin') < at(GRANT) && at(GRANT) < at('set local role wb_owner'), 'granted inside the transaction');
    assert.ok(at('set local role wb_owner') < at('lock table public.platform_members in exclusive mode'));
    assert.ok(c.log.findIndex((q) => /platform_audit_insert/.test(q)) < at('reset role') && at('reset role') < at(REVOKE) && at(REVOKE) < at('commit'), 'revoked as the login, before the commit');
    assert.equal(c.log.filter((q) => q === GRANT).length, 1);
    assert.equal(c.log.filter((q) => q === REVOKE).length, 1);
  });
  test('every failure and refusal ends in a rollback with the grant inside it, and never hides the original result', async () => {
    const cases = [
      ['the lock is denied', fake({ rolsuper: false, fail: (q) => (/^lock table/.test(q.trim()) ? denied() : null) }), /bootstrap failed \(42501\)/],
      ['the insert fails', fake({ rolsuper: false, fail: (q) => (/insert into public\.platform_members/.test(q) ? Object.assign(new Error('x'), { code: '23505' }) : null) }), /bootstrap failed \(23505\)/],
      ['the audit insert fails', fake({ rolsuper: false, fail: (q) => (/platform_audit_insert/.test(q) ? denied() : null) }), /bootstrap failed \(42501\)/],
      ['an owner exists', fake({ rolsuper: false, owner: true }), /already exists/],
      ['no such user', fake({ rolsuper: false, user: null }), /no user has that email/],
      ['set role is refused', fake({ rolsuper: false, fail: (q) => (/set local role/.test(q) ? denied() : null) }), /bootstrap failed \(42501\)/],
      ['the grant itself fails', fake({ rolsuper: false, fail: (q) => (q === GRANT ? denied() : null) }), /bootstrap failed \(42501\)/],
      ['the revoke fails', fake({ rolsuper: false, fail: (q) => (q === REVOKE ? denied() : null) }), /bootstrap failed \(42501\)/],
    ];
    for (const [name, c, re] of cases) {
      const r = await go(c);
      assert.match(r.message, re, name);
      assert.notEqual(r.code, 0, name);
      assert.ok(!c.log.includes('commit'), `${name}: nothing committed`);
      assert.ok(c.log.indexOf('begin') < c.log.indexOf(GRANT), `${name}: the grant is inside the transaction`);
      assert.ok(c.log.lastIndexOf('rollback') > c.log.indexOf(GRANT) || !c.log.includes(GRANT) || c.log.indexOf(GRANT) < c.log.indexOf('begin'), name);
    }
  });
  test('a login that is wb_owner, or already holds SET, is not granted anything and an existing grant is never revoked', async () => {
    const o = fake({ rolsuper: false, isOwner: true });
    assert.equal((await go(o)).code, 0);
    assert.ok(!o.log.some((q) => /^(grant|revoke|set local role|reset role)/.test(q)), o.log.join('\n'));
    const h = fake({ rolsuper: false, canSet: true });
    assert.equal((await go(h)).code, 0);
    assert.ok(h.log.includes('set local role wb_owner'));
    assert.ok(!h.log.some((q) => /^(grant|revoke)/.test(q)), h.log.join('\n'));
  });
  test('a remote database needs verified TLS; loopback and sockets may be plain', async () => {
    const CA = 'sslrootcert=' + (await import('node:url')).fileURLToPath(import.meta.url); // any readable file stands in for the CA
    const ok = [
      'postgresql://u@127.0.0.1/db', 'postgresql://u@localhost/db', 'postgresql://u@[::1]/db', 'postgresql:///db?host=/var/run/postgresql',
      `postgresql://u@10.2.80.2/db?uselibpqcompat=true&sslmode=verify-ca&${CA}`, `postgresql://u@10.2.80.2/db?uselibpqcompat=true&sslmode=verify-full&${CA}`,
    ];
    for (const u of ok) assert.equal(tlsProblem(u, undefined), null, u);
    const bad = [
      'postgresql://u@10.2.80.2/db', 'postgresql://u@10.2.80.2/db?sslmode=require', 'postgresql://u@10.2.80.2/db?sslmode=disable',
      `postgresql://u@10.2.80.2/db?sslmode=verify-ca&${CA}`, // no uselibpqcompat=true
      `postgresql://u@10.2.80.2/db?uselibpqcompat=true&sslmode=verify-ca&sslmode=verify-full&${CA}`,
      `postgresql://u@10.2.80.2/db?uselibpqcompat=true&sslmode=disable&sslmode=verify-full&${CA}`,
      `postgresql://u@10.2.80.2/db?uselibpqcompat=true&sslmode=verify-ca&ssl=false&${CA}`,
      `postgresql://u@db.example/db?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/no/such/ca.pem`,
      `postgresql://u@127.0.0.1/db?host=10.2.80.2`, `postgresql://u@127.0.0.1/db?host=a&host=b`, `postgresql://u@127.0.0.1/db?hostaddr=10.2.80.2`,
      'mysql://u@127.0.0.1/db', 'postgresql://u@127.0.0.1/db?sslmode=%zz', 'not a url',
    ];
    for (const u of bad) assert.ok(tlsProblem(u, undefined), u);
    assert.ok(tlsProblem('postgresql:///db', '10.2.80.2'), 'an empty host is PGHOST, which is remote here');
    assert.equal(tlsProblem('postgresql:///db', undefined), null);
    const c = fake({ rolsuper: true });
    const r = await bootstrap({ url: 'postgresql://u@10.2.80.2/db', email: 'a@example.com', newClient: () => c });
    assert.equal(r.code, 1); assert.match(r.message, /refusing: .*verified TLS/); assert.equal(c.log.length, 0, 'nothing was sent');
    assert.ok(!r.message.includes('10.2.80.2'), 'the URL is never printed');
  });
  test('the audit row is the same for both paths: actor null, data names the OS user and host', async () => {
    const audit = async (rolsuper) => { const c = fake({ rolsuper }); let args; const q = c.query; c.query = async (sql, p) => { if (/platform_audit_insert/.test(sql)) args = p; return q(sql, p); }; await go(c); return args; };
    const a = await audit(false); const b = await audit(true);
    assert.equal(a[0], 'u1'); assert.deepEqual(JSON.parse(a[1]), { via: 'cli', host: 'h', osUser: 'o' });
    assert.deepEqual(JSON.parse(a[1]), JSON.parse(b[1]));
  });

  const real = process.env.CLOUDSQL_STANDIN_URL && process.env.CLOUDSQL_SUPER_URL;
  test('real run: a CREATEROLE non-superuser creates the first owner, keeps no SET on wb_owner, and a failure revokes too', { skip: !real }, async () => {
    const pg = (await import('pg')).default;
    const stand = process.env.CLOUDSQL_STANDIN_URL; const sup = process.env.CLOUDSQL_SUPER_URL;
    const port = new URL(stand).port; const dbUrl = (url, db) => { const u = new URL(url); u.pathname = `/${db}`; return u.toString(); };
    const adm = new pg.Client(sup); await adm.connect();
    const sets = async (db) => { const c = new pg.Client(dbUrl(sup, db)); await c.connect(); try { return (await c.query(`select u.rolname from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member where r.rolname = 'wb_owner' and m.set_option and u.rolname = $1`, [new URL(stand).username])).rowCount; } finally { await c.end(); } };
    try {
      await adm.query('drop database if exists cs_pb with (force)');
      const b = spawnSync('node', ['scripts/db.mjs', 'baseline', `cs_pb@127.0.0.1:${port}`], { env: { ...process.env, DB_SUPERUSER_URL: stand }, encoding: 'utf8' });
      assert.equal(b.status, 0, b.stdout + b.stderr);
      const s = new pg.Client(dbUrl(sup, 'cs_pb')); await s.connect();
      try {
        const id = (await s.query(`insert into identity.users (email, email_verified, name) values ('pb-real@example.com', true, 'PB') returning id`)).rows[0].id;
        assert.equal((await s.query('select 1 from public.profiles where id = $1', [id])).rowCount, 1, 'the identity trigger made the profile');
        assert.equal(await sets('cs_pb'), 0, 'no SET before');
        const unknown = await bootstrap({ url: dbUrl(stand, 'cs_pb'), email: 'nobody@example.com' });
        assert.equal(unknown.code, 1); assert.match(unknown.message, /no user has that email/);
        assert.equal(await sets('cs_pb'), 0, 'a refused run revokes the grant');
        const ok = await bootstrap({ url: dbUrl(stand, 'cs_pb'), email: 'pb-real@example.com' });
        assert.equal(ok.code, 0, ok.message);
        assert.equal(await sets('cs_pb'), 0, 'no SET after');
        const a = (await s.query(`select actor_id, data from public.platform_audit_log where action = 'platform.bootstrap'`)).rows;
        assert.equal(a.length, 1); assert.equal(a[0].actor_id, null); assert.equal(a[0].data.via, 'cli');
        assert.equal((await s.query(`select count(*)::int as n from public.platform_members where role = 'platform_owner'`)).rows[0].n, 1);
        const again = await bootstrap({ url: dbUrl(stand, 'cs_pb'), email: 'pb-real@example.com' });
        assert.match(again.message, /already exists/);
        assert.equal(await sets('cs_pb'), 0);
      } finally { await s.end(); }
    } finally {
      await adm.query('drop database if exists cs_pb with (force)').catch(() => {});
      await adm.end();
    }
  });
});
