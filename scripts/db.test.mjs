import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { emptyTargetPlan } from './lib/db/create.mjs';
import { parseTarget, parsePurgeArgs, wipePlan, checkPurgeConfirm, quoteIdent, checkResetTarget, checkPurgeTarget, dropSchema, migrationDrift, missingRoleProblem } from './lib/db/wipe.mjs';
describe('[testing] db reset and purge-live guards', () => {

  test('parsePurgeArgs needs --confirm', () => {
    assert.throws(() => parsePurgeArgs(['purge-live']), /needs --confirm/);
    assert.throws(() => parsePurgeArgs(['purge-live', '--confirm']), /needs --confirm/);
    assert.deepEqual(parsePurgeArgs(['purge-live', '--confirm', 'postgres']), { confirm: 'postgres' });
    assert.throws(() => parsePurgeArgs(['purge-live', '--confirm', 'a', '--bogus']), /unknown argument/);
  });

  test('checkPurgeConfirm refuses a mismatched db name or host', () => {
    const ok = { confirm: 'postgres@h1:5432', dbName: 'postgres', host: 'h1', port: '5432', tty: true, env: {} };
    assert.doesNotThrow(() => checkPurgeConfirm(ok));
    assert.throws(() => checkPurgeConfirm({ ...ok, confirm: 'other@h1:5432' }), /does not match/);
    assert.throws(() => checkPurgeConfirm({ ...ok, confirm: 'postgres@h2:5432' }), /does not match/);
    assert.throws(() => checkPurgeConfirm({ ...ok, confirm: 'postgres@h1:5433' }), /does not match/);
    assert.throws(() => checkPurgeConfirm({ ...ok, confirm: 'postgres' }), /exactly/);
    assert.throws(() => checkPurgeConfirm({ ...ok, confirm: 'postgres@h1' }), /exactly/);
    assert.throws(() => checkPurgeConfirm({ ...ok, confirm: 'postgres@h1:' }), /exactly/);
    assert.throws(() => checkPurgeConfirm({ ...ok, confirm: 'postgres@h1:5432@x' }), /exactly/);
    assert.throws(() => checkPurgeConfirm({ ...ok, confirm: 'a@b@h1:5432' }), /exactly/);
  });

  test('checkPurgeConfirm needs a TTY or PURGE_LIVE_YES=1', () => {
    const base = { confirm: 'postgres@h:5432', dbName: 'postgres', host: 'h', port: '5432', tty: false, env: {} };
    assert.throws(() => checkPurgeConfirm(base), /TTY|PURGE_LIVE_YES/);
    assert.throws(() => checkPurgeConfirm({ ...base, env: { PURGE_LIVE_YES: '0' } }), /TTY|PURGE_LIVE_YES/);
    assert.doesNotThrow(() => checkPurgeConfirm({ ...base, env: { PURGE_LIVE_YES: '1' } }));
  });

  test('wipePlan gives one drop statement per schema', () => {
    const plan = wipePlan(['data_a', 'data_b']);
    assert.equal(plan.length, 2);
    assert.equal(plan[0].schema, 'data_a');
    assert.equal(plan[0].sql, 'drop schema if exists "data_a" cascade');
    assert.equal(plan[1].sql, 'drop schema if exists "data_b" cascade');
    assert.deepEqual(wipePlan([]), []);
  });

  test('quoteIdent escapes quotes', () => {
    assert.equal(quoteIdent('a"b'), '"a""b"');
  });

  const U = (port, user = 'postgres', host = '127.0.0.1', db = 'postgres') => `postgresql://${user}:pw@${host}:${port}/${db}`;

  test('checkResetTarget: local dev ports ok; 5432, 6543, 8000 and non-local hosts refused', () => {
    for (const port of ['55322', '54322', '57401']) {
      assert.doesNotThrow(() => checkResetTarget({ dbUrl: U(port), adminUrl: U(port, 'supabase_admin') }));
    }
    for (const port of ['5432', '6543', '8000']) {
      assert.throws(() => checkResetTarget({ dbUrl: U(port), adminUrl: U(port, 'supabase_admin') }), /refusing/);
    }
    assert.throws(() => checkResetTarget({ dbUrl: U(55322, 'postgres', 'db.example.com'), adminUrl: U(55322, 'a', 'db.example.com') }), /non-local/);
    assert.throws(() => checkResetTarget({ dbUrl: 'postgresql://u:p@127.0.0.1/postgres', adminUrl: 'postgresql://u:p@127.0.0.1/postgres' }), /explicit host and port/);
  });

  test('URL agreement: host, port and database must match for reset and purge-live', () => {
    const good = { dbUrl: U(55322), adminUrl: U(55322, 'supabase_admin') };
    assert.doesNotThrow(() => checkResetTarget(good));
    for (const adminUrl of [U(55323, 'a'), U(55322, 'a', 'localhost'), U(55322, 'a', '127.0.0.1', 'other')]) {
      assert.throws(() => checkResetTarget({ dbUrl: U(55322), adminUrl }), /different databases/);
      assert.throws(() => checkPurgeTarget({ dbUrl: U(55322), adminUrl }), /different databases/);
    }
    assert.throws(() => checkPurgeTarget({ dbUrl: U(55322), adminUrl: U(55322, 'a', '127.0.0.1', 'other') }), /postgres@127.0.0.1:55322.*other@127.0.0.1:55322/);
  });

  test('checkPurgeTarget: 5432 allowed, 6543 and 8000 refused', () => {
    const t = checkPurgeTarget({ dbUrl: U(5432, 'postgres', 'h'), adminUrl: U(5432, 'supabase_admin', 'h') });
    assert.deepEqual(t, { host: 'h', port: '5432', db: 'postgres' });
    for (const port of ['6543', '8000']) {
      assert.throws(() => checkPurgeTarget({ dbUrl: U(port), adminUrl: U(port, 'a') }), /refusing port/);
    }
  });

  test('wipePlan quotes a schema name containing a double quote', () => {
    assert.equal(wipePlan(['data_a"b'])[0].sql, 'drop schema if exists "data_a""b" cascade');
  });

  function fakeClient({ failFirstDrop = false } = {}) {
    const log = [];
    let dropsSeen = 0;
    return {
      log,
      async query(sql, params) {
        log.push(sql);
        if (/^drop schema/.test(sql) && failFirstDrop && dropsSeen++ === 0) throw Object.assign(new Error('out of shared memory'), { code: '53200' });
        if (/from pg_class/.test(sql)) {
          assert.deepEqual(params, ['data_x']);
          return { rows: [{ relname: 't1' }, { relname: 't"2' }] };
        }
        return { rows: [] };
      },
    };
  }

  test('dropSchema: one transaction with set local replica', async () => {
    const c = fakeClient();
    const step = wipePlan(['data_x'])[0];
    assert.equal(await dropSchema(c, step), 'schema');
    assert.deepEqual(c.log, ['begin', 'set local session_replication_role = replica', step.sql, 'commit']);
  });

  test('dropSchema: 53200 falls back to table-by-table, one transaction each, then the schema', async () => {
    const c = fakeClient({ failFirstDrop: true });
    const step = wipePlan(['data_x'])[0];
    assert.equal(await dropSchema(c, step), 'tables');
    const rep = 'set local session_replication_role = replica';
    assert.deepEqual(c.log.slice(0, 5), ['begin', rep, step.sql, 'rollback', c.log[4]]);
    assert.match(c.log[4], /from pg_class/);
    assert.deepEqual(c.log.slice(5), [
      'begin', rep, 'drop table if exists "data_x"."t1" cascade', 'commit',
      'begin', rep, 'drop table if exists "data_x"."t""2" cascade', 'commit',
      'begin', rep, step.sql, 'commit',
    ]);
  });

  test('dropSchema: other errors roll back and propagate', async () => {
    const c = { log: [], async query(sql) { this.log.push(sql); if (/^drop/.test(sql)) throw Object.assign(new Error('boom'), { code: '42501' }); return { rows: [] }; } };
    await assert.rejects(dropSchema(c, wipePlan(['data_x'])[0]), /boom/);
    assert.equal(c.log.at(-1), 'rollback');
  });
  test('parseTarget refuses a URL without an explicit host or port (pg would fall back to PGPORT)', () => {
    assert.deepEqual(parseTarget('postgresql://u:p@h:5433/postgres'), { host: 'h', port: '5433', db: 'postgres' });
    assert.throws(() => parseTarget('postgresql://u:p@h/postgres'), /explicit host and port/);
    assert.throws(() => parseTarget('postgresql://u:p@:5432/postgres'), /Invalid URL|explicit host and port/);
  });
});

describe('[testing] db migrate drift check', () => {
  test('migrationDrift reports versions whose stored text differs from the file', () => {
    const files = [{ version: '0001', sql: 'a' }, { version: '0002', sql: 'b2' }, { version: '0003', sql: 'c' }];
    const applied = [{ version: '0001', statements: ['a'] }, { version: '0002', statements: ['b'] }];
    assert.deepEqual(migrationDrift(applied, files), ['0002']);
    assert.deepEqual(migrationDrift([], files), []);
  });

  test('migrationDrift skips rows it cannot compare', () => {
    const files = [{ version: '0001', sql: 'a' }, { version: '0002', sql: 'b' }];
    assert.deepEqual(migrationDrift([{ version: '0001', statements: null }, { version: '0002', statements: ['x', 'y'] }], files), []);
  });
});

describe('[testing] db migrate role check', () => {
  const m = { version: '0001', name: 'init' };
  test('a migration naming wb_role_admin is refused with the cure when the role is missing', async () => {
    const msg = await missingRoleProblem(m, 'alter function f owner to wb_role_admin;', async () => false);
    assert.match(msg, /0001_init needs the role wb_role_admin/);
    assert.match(msg, /everything before "-- Schemas"/);
  });
  test('no problem when the role exists or the migration does not name it', async () => {
    assert.equal(await missingRoleProblem(m, 'select wb_role_admin', async () => true), null);
    assert.equal(await missingRoleProblem(m, 'select 1', async () => { throw new Error('must not be asked'); }), null);
  });
});

describe('[platform] db bootstrap subcommand', () => {
  // answers the queries emptyTargetPlan and emptinessProblems make; `exists` is whether the database is there, `schemas` what it holds
  const fake = ({ exists, schemas = [] }) => ({
    query: async (sql) => {
      if (/from pg_database/.test(sql)) return { rows: exists ? [{ '?column?': 1 }] : [] };
      if (/from pg_namespace/.test(sql)) return { rows: schemas.map((nspname) => ({ nspname })) };
      return { rows: [] };
    },
  });
  const run = (...args) => spawnSync(process.execPath, ['scripts/db.mjs', 'bootstrap', ...args], { encoding: 'utf8', env: { ...process.env, DB_SUPERUSER_URL: 'postgresql://u:p@127.0.0.1:1/postgres' } });

  test('bootstrap refuses a non-empty database with exit 2', async () => {
    const t = { db: 'wbx', host: 'h', port: '5432' };
    const plan = await emptyTargetPlan({ m: fake({ exists: true }), t, connectTo: async () => ({ ...fake({ exists: true, schemas: ['private'] }), end: async () => {} }) });
    assert.match(plan.problem, /wbx@h:5432 is not empty \(schemas: private\); refusing/);
    assert.equal(plan.create, false);
    // empty or missing: no problem, and only a missing database is created
    assert.deepEqual(await emptyTargetPlan({ m: fake({ exists: true }), t, connectTo: async () => ({ ...fake({ exists: true }), end: async () => {} }) }), { create: false, problem: null });
    assert.deepEqual(await emptyTargetPlan({ m: fake({ exists: false }), t, connectTo: async () => { throw new Error('must not connect'); } }), { create: true, problem: null });
    // the command maps a refusal to exit 2 before it connects: bad arguments and the pooler port
    for (const a of [[], ['wb@h'], ['wb@127.0.0.1:6543'], ['wb@127.0.0.1:8000'], ['a', 'b']]) {
      const r = run(...a);
      assert.equal(r.status, 2, `${a.join(' ')}: ${r.stderr}`);
    }
  });
});
