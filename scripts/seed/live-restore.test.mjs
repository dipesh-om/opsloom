// Tests of scripts/seed/live-restore.mjs and live-smoke.mjs. The first two suites need no database. The third is GATED: it runs the real
// restore against a SCRATCH Postgres 17 named by LIVE_RESTORE_SCRATCH_URL (a non-superuser CREATEROLE stand-in for Cloud SQL's `postgres`,
// never a shared one) with a release dump of that scratch; never point it at QA, prod or live.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { RESTORE_STEPS, StepFailure, parseDotenv, preflightProblems, parseRewrapOutput, rewrapProblems, runRestore } from '../lib/live-restore.mjs';
import { bootstrapChildEnv, buildSteps, leftoverGrants, preflight, rehearsalEnv, resetLeftovers, restore, runPg, session } from './live-restore.mjs';
import { AFTER_RESTORE_STAFF, smoke } from './live-smoke.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-'));
const stub = path.join(dir, 'psql');
fs.writeFileSync(stub, '#!/bin/sh\necho "args: $*"\necho "pgpw=$PGPASSWORD"\ncat\n', { mode: 0o755 });

describe('[platform] live restore command line', () => {
  test('the password reaches the client in PGPASSWORD, never in its arguments, and @PGURL@ is the password-less url', { skip: process.platform === 'darwin' && 'the bash 3.2 of macOS keeps the quotes; the tool runs on a Linux server' }, () => {
    process.env.SEED_PSQL = stub;
    try {
      const out = runPg({ url: 'postgresql://postgres:s3cr%40t@127.0.0.1:1/workflow_builder?sslmode=disable', argv: [stub, '@PGURL@', '-c', 'select 1'], input: 'stdin-text' });
      assert.match(out, /^args: postgresql:\/\/postgres@127\.0\.0\.1:1\/workflow_builder\?sslmode=disable -c select 1$/m);
      assert.match(out, /^pgpw=s3cr@t$/m);
      assert.match(out, /stdin-text/);
      assert.doesNotMatch(out.split('\n')[0], /s3cr/);
    } finally {
      delete process.env.SEED_PSQL;
    }
  });

  test('restore refuses a sha that is not 40 lowercase hex before reading anything', async () => {
    await assert.rejects(restore('abc', {}), /usage/);
  });

  test('restore refuses to start without its environment, running nothing', () => {
    const r = spawnSync(process.execPath, ['scripts/seed/live-restore.mjs', 'a'.repeat(40)], { encoding: 'utf8', env: { PATH: process.env.PATH, LIVE_RESTORE_DUMP_DIR: dir } });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /DB_SUPERUSER_URL/);
  });
});

describe('[platform] live restore steps', () => {
  const env = {
    DB_SUPERUSER_URL: 'postgresql://postgres:pw@db.internal.test:5432/workflow_builder', W1_FIRST_USER_EMAIL: 'admin@live.example.test', SEED_DEMO_PASSWORD_FILE: '/nope',
    LIVE_PLATFORM_URL: 'https://a.live.example.test', LIVE_MOCKS_URL: 'https://m.live.example.test', LIVE_BUILDER_URL: 'https://b.live.example.test', LIVE_OPS_URL: 'https://o.live.example.test',
    STORAGE_BACKEND: 'local', STORAGE_LOCAL_DIR: path.join(dir, 'store'), SEED_PSQL: '/opt/x/psql', PG_RESTORE_BIN: '/opt/x/pg_restore',
  };

  test('buildSteps exposes exactly RESTORE_STEPS, in order', () => {
    const { ctx, ...steps } = buildSteps(env, { dir });
    assert.deepEqual(Object.keys(steps), [...RESTORE_STEPS]);
    assert.ok(Object.values(steps).every((f) => typeof f === 'function'));
    assert.equal(typeof ctx, 'object');
  });

  test('drop, bootstrap and pg_restore run only from their own steps (recording runner)', async () => {
    const calls = [];
    let active = null;
    const client = { query: async () => ({ rows: [], rowCount: 1 }) };
    const deps = {
      runPg: (o) => { calls.push({ active, via: 'runPg', argv: o.argv, env: o.env }); return '{}'; },
      execFile: (bin, argv) => { calls.push({ active, via: 'execFile', argv: [bin, ...argv] }); return ''; },
      spawn: (bin, argv) => { calls.push({ active, via: 'spawn', argv: [bin, ...argv] }); return { status: 0, stdout: 'workspaces=1 rewrapped=1 alreadyTarget=0 failed=0\n' }; },
      session: async (_url, fn) => fn(client),
      preflightDeps: { readFile: () => '', hasBin: () => true, gcsList: () => {}, writableDir: () => true },
    };
    const { ctx, ...steps } = buildSteps(env, { dir, deps });
    Object.assign(ctx, { sha: 'a'.repeat(40), restoreList: '' });
    // only the steps whose commands are the subject; each must succeed with the fakes (no failure is swallowed)
    for (const name of ['drop', 'bootstrap', 'roles', 'pg-restore']) {
      active = name;
      await steps[name](ctx);
    }
    const has = (re) => calls.filter((c) => re.test(c.argv.join(' ')));
    const drops = has(/drop database/);
    const boots = has(/db\.mjs bootstrap/);
    const restores = has(/--dbname/);
    // the drop step first restores into the scratch database workflow_builder_dry, then drops the live one (the last of its drops)
    assert.ok(drops.length === 3 && boots.length === 2 && restores.length === 2, JSON.stringify(calls.map((c) => [c.active, c.argv[0]])));
    assert.deepEqual([drops[0].active, drops[1].active, drops[2].active, boots[0].active, boots[1].active, restores[0].active, restores[1].active], ['drop', 'drop', 'drop', 'drop', 'bootstrap', 'drop', 'pg-restore']);
    assert.match(drops[0].argv.join(' '), /drop database if exists "workflow_builder_dry"/);
    assert.match(drops[1].argv.join(' '), /drop database if exists "workflow_builder_dry"/);
    assert.match(drops[2].argv.join(' '), /drop database "workflow_builder" with/);
    assert.match(boots[0].argv.join(' '), /workflow_builder_dry@/);
    assert.match(boots[1].argv.join(' '), /workflow_builder@/);
    assert.ok(calls.indexOf(restores[0]) < calls.indexOf(drops[2]), 'the dry restore comes before the real drop');
    // the binaries come from the env argument, not process.env
    assert.equal(drops[2].argv[0], '/opt/x/psql');
    assert.equal(restores[1].argv[0], '/opt/x/pg_restore');
    assert.equal(restores[1].env.PG_RESTORE_BIN, '/opt/x/pg_restore');
  });

  // the live role layout: wb_owner is a NOINHERIT member of wb_ddl and holds no ADMIN on it, so pg_restore --role=wb_owner can only create
  // objects in the data_* schemas while the login has granted INHERIT for the run
  const restoreRig = (over = {}) => {
    const log = [];
    const deps = {
      runPg: (o) => { log.push(`runPg ${o.argv.join(' ')}`); if (over.runPg) over.runPg(o); return '{}'; },
      execFile: (bin, argv) => { log.push(`execFile ${argv.join(' ')}`); return ''; },
      spawn: () => ({ status: 0, stdout: '' }),
      session: async (url, fn, o) => fn({ query: async (q) => { log.push(`sql ${o?.roles?.[0] ?? 'login'} ${q}`); return { rows: [], rowCount: 1 }; } }),
      preflightDeps: { readFile: () => '', hasBin: () => true, gcsList: () => {}, writableDir: () => true, cliExists: () => true },
    };
    const { ctx, ...steps } = buildSteps(env, { dir, deps });
    Object.assign(ctx, { sha: 'a'.repeat(40), restoreList: '' });
    return { log, steps, ctx };
  };

  test('pg-restore gives wb_owner INHERIT on wb_ddl for the run only, as the login, and takes it back (live NOINHERIT layout)', async () => {
    const { log, steps, ctx } = restoreRig();
    await steps['pg-restore'](ctx);
    const at = (re) => log.findIndex((l) => re.test(l));
    const grant = at(/^sql login grant wb_ddl to wb_owner with inherit true$/);
    const run = at(/^runPg .*--dbname/);
    const revert = at(/^sql login grant wb_ddl to wb_owner with inherit false$/);
    assert.ok(grant >= 0 && run > grant && revert > run, log.join('\n'));
  });

  test('the INHERIT grant is reverted when pg_restore fails', async () => {
    const { log, steps, ctx } = restoreRig({ runPg: () => { throw new StepFailure('tool-failed', 'pg_restore exited 1'); } });
    await assert.rejects(steps['pg-restore'](ctx), (e) => e.cls === 'tool-failed');
    assert.ok(log.some((l) => /with inherit false$/.test(l)), log.join('\n'));
    assert.ok(log.some((l) => /revoke create on schema private from wb_role_admin/.test(l)));
  });

  test('a failing dry restore stops before the live database is dropped, and the scratch database is dropped', async () => {
    let n = 0;
    const { log, steps, ctx } = restoreRig({ runPg: (o) => { if (o.argv.some((a) => /--dbname/.test(a)) && ++n === 1) throw new StepFailure('tool-failed', 'pg_restore exited 1'); } });
    await assert.rejects(steps.drop(ctx), (e) => e.cls === 'tool-failed' && /dry restore into the scratch database workflow_builder_dry failed, the live database was not touched/.test(e.detail));
    assert.ok(!log.some((l) => /drop database "workflow_builder" with/.test(l)), log.join('\n'));
    assert.equal(log.filter((l) => /drop database if exists "workflow_builder_dry"/.test(l)).length, 2);
  });

  test('a failing step stops every later step: nothing destructive runs when verify or nonseed-check refuses', async () => {
    // synthetic steps: the first failure ends the run
    for (const failAt of RESTORE_STEPS) {
      const ran = [];
      const steps = Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => { ran.push(n); if (n === failAt) throw new StepFailure('refused', 'stop'); }]));
      await assert.rejects(runRestore({ sha: 'a'.repeat(40), world: null, steps }));
      assert.deepEqual(ran, RESTORE_STEPS.slice(0, RESTORE_STEPS.indexOf(failAt) + 1), failAt);
    }
    // the real steps, recording runner: verify fails (no dump), so no command ran at all
    const calls = [];
    const deps = {
      runPg: (o) => { calls.push(o.argv.join(' ')); return '{}'; },
      execFile: (bin, argv) => { calls.push([bin, ...argv].join(' ')); return ''; },
      spawn: (bin, argv) => { calls.push([bin, ...argv].join(' ')); return { status: 0, stdout: '' }; },
      session: async (_u, fn) => fn({ query: async () => { calls.push('query'); return { rows: [], rowCount: 1 }; } }),
      preflightDeps: { readFile: () => '', hasBin: () => true, gcsList: () => {}, writableDir: () => true },
    };
    const { ctx, ...steps } = buildSteps(env, { dir, deps });
    ctx.sha = 'a'.repeat(40);
    await assert.rejects(runRestore({ sha: ctx.sha, world: null, steps, ctx }), /stopped at step verify/);
    assert.deepEqual(calls.filter((c) => /drop database|db\.mjs bootstrap|--dbname/.test(c)), []);
  });

  test('pg-restore lets wb_role_admin own functions in private for the run only, and takes that back even when pg_restore fails', async () => {
    for (const fail of [false, true]) {
      const events = [];
      const client = { query: async (sql) => { events.push(String(sql)); return { rows: [], rowCount: 1 }; } };
      const deps = {
        runPg: () => { events.push('pg_restore'); if (fail) throw new Error('pg_restore exited 1'); return ''; },
        execFile: () => '',
        session: async (_url, fn) => fn(client),
        preflightDeps: { readFile: () => '', hasBin: () => true, gcsList: () => {}, writableDir: () => true },
      };
      const { ctx, ...steps } = buildSteps(env, { dir, deps });
      ctx.sha = 'a'.repeat(40);
      ctx.restoreList = '';
      await steps['pg-restore'](ctx).catch(() => {});
      const at = (re) => events.findIndex((e) => re.test(e));
      assert.ok(at(/grant create on schema private to wb_role_admin/i) >= 0, events.join(' | '));
      assert.ok(at(/grant create on schema private to wb_role_admin/i) < events.indexOf('pg_restore'));
      assert.ok(at(/revoke create on schema private from wb_role_admin/i) > events.indexOf('pg_restore'), events.join(' | '));
    }
  });

  describe('rewrap step with fakes', () => {
    const ID1 = '11111111-1111-4111-8111-111111111111';
    const ID2 = '22222222-2222-4222-8222-222222222222';
    const serverFile = path.join(dir, 'server.env');
    const sentinel = path.join(dir, 'was-sourced');
    fs.writeFileSync(serverFile, [
      'DATABASE_URL=postgresql://svc:pw@db.internal.test:5432/workflow_builder?sslmode=verify-ca&sslrootcert=/ca.pem # tail',
      `INJECT=$(touch ${sentinel})`, 'SECRETS_KEK="gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k"', 'REWRAP_DATABASE_URL=postgresql://owner:ownerpw@db.internal.test/x', '',
    ].join('\r\n'), { mode: 0o600 });
    const rewrapEnv = { ...env, LIVE_RESTORE_SERVER_ENV_FILE: serverFile, SEED_DEMO_PASSWORD_FILE: '/run/demo-pw', DB_SUPERUSER_URL: 'postgresql://postgres:superpw@db.internal.test:5432/workflow_builder' };
    const run = async (ids, over = {}) => {
      const spawned = [];
      const queries = [];
      const deps = {
        session: async (_u, fn, opts = {}) => {
          // the ids are read as wb_owner (the temporary SET grant), never as the bare login
          assert.equal(opts.roles?.[0], 'wb_owner', 'the workspace ids must come from a session opened with the wb_owner role');
          return fn({ query: async (q) => { queries.push(String(q)); return { rows: ids.map((id) => ({ id })), rowCount: ids.length }; } });
        },
        spawn: (bin, argv, opts) => { spawned.push({ bin, argv, opts }); return { status: 0, stdout: `workspaces=${ids.length} rewrapped=${ids.length} alreadyTarget=0 failed=0\n` }; },
      };
      const { ctx, ...steps } = buildSteps({ ...rewrapEnv, ...over }, { dir, deps });
      ctx.sha = 'a'.repeat(40);
      await steps.rewrap(ctx);
      return { spawned, queries };
    };

    test('an empty workspace list fails the step and starts no child', async () => {
      const spawned = [];
      const deps = { session: async (_u, fn) => fn({ query: async () => ({ rows: [], rowCount: 0 }) }), spawn: (...a) => { spawned.push(a); return { status: 0, stdout: '' }; } };
      const { ctx, ...steps } = buildSteps(rewrapEnv, { dir, deps });
      await assert.rejects(steps.rewrap(ctx), (e) => e.cls === 'rewrap-unproven');
      assert.equal(spawned.length, 0);
    });

    test('the child gets --workspaces - and the ids on stdin, not in argv', async () => {
      const { spawned } = await run([ID1, ID2]);
      assert.equal(spawned.length, 1);
      assert.deepEqual(spawned[0].argv.slice(1), ['--workspaces', '-']);
      assert.equal(spawned[0].opts.input, `${ID1}\n${ID2}\n`);
      assert.ok(!spawned[0].argv.join(' ').includes(ID1));
    });

    test('the child env is the server file and the basics: no restore login, no owner url, no demo password path', async () => {
      const { spawned } = await run([ID1]);
      const e = spawned[0].opts.env;
      for (const k of ['DB_SUPERUSER_URL', 'REWRAP_DATABASE_URL', 'SEED_DEMO_PASSWORD_FILE', 'W1_FIRST_USER_EMAIL']) assert.ok(!(k in e), k);
      assert.ok(!JSON.stringify(e).includes('superpw') && !JSON.stringify(e).includes('ownerpw'));
      assert.equal(e.SECRETS_KEK, 'gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k');
    });

    test('the server env file is parsed literally: an unquoted &, CRLF, a trailing comment and $(...) are data, never run', async () => {
      const { spawned } = await run([ID1]);
      const e = spawned[0].opts.env;
      assert.equal(e.DATABASE_URL, 'postgresql://svc:pw@db.internal.test:5432/workflow_builder?sslmode=verify-ca&sslrootcert=/ca.pem');
      assert.equal(e.INJECT, `$(touch ${sentinel})`);
      assert.equal(fs.existsSync(sentinel), false);
    });

    test('a SECRETS_KEK in the restore environment overrides the file; the file path is required', async () => {
      const { spawned } = await run([ID1], { SECRETS_KEK: 'gcp-kms://override' });
      assert.equal(spawned[0].opts.env.SECRETS_KEK, 'gcp-kms://override');
      await assert.rejects(run([ID1], { LIVE_RESTORE_SERVER_ENV_FILE: '' }), (e) => e.cls === 'rewrap-failed' && /LIVE_RESTORE_SERVER_ENV_FILE/.test(e.detail));
    });

    test('inside the step an unreadable server env file is a failed step (exit 1), never a refusal (exit 2 means nothing ran)', async () => {
      await assert.rejects(run([ID1], { LIVE_RESTORE_SERVER_ENV_FILE: path.join(dir, 'gone.env') }), (e) => e.cls === 'rewrap-failed' && e.cls !== 'refused');
    });

    test('verify reads the server env file once, before any wipe, and the step uses that copy', async () => {
      const spawned = [];
      const reads = [];
      const deps = {
        session: async (_u, fn) => fn({ query: async () => ({ rows: [{ id: ID1 }], rowCount: 1 }) }),
        spawn: (bin, argv, opts) => { spawned.push(opts); return { status: 0, stdout: 'workspaces=1 rewrapped=1 alreadyTarget=0 failed=0\n' }; },
        preflightDeps: { readFile: (f) => { reads.push(f); return fs.readFileSync(f, 'utf8'); }, hasBin: () => true, gcsList: () => {}, writableDir: () => true },
      };
      const { ctx, ...steps } = buildSteps(rewrapEnv, { dir, deps });
      ctx.sha = 'a'.repeat(40);
      ctx.serverEnv = { DATABASE_URL: 'postgresql://svc:pw@db.internal.test:5432/workflow_builder', FROM_PREFLIGHT: '1' };
      await steps.rewrap(ctx);
      assert.equal(spawned[0].env.FROM_PREFLIGHT, '1');
      assert.deepEqual(reads, []);
    });
  });

  test('a failed revoke of the private grant warns loudly and keeps the original error; a signal during pg_restore still revokes and fails the step', async () => {
    const mk = (revokeFails, runPg) => {
      const events = [];
      const client = { query: async (sql) => { events.push(String(sql)); if (revokeFails && /^revoke/i.test(String(sql))) throw new Error('boom'); return { rows: [], rowCount: 1 }; } };
      const deps = { runPg: (o) => runPg(events, o), execFile: () => '', session: async (_u, fn) => fn(client), preflightDeps: {} };
      const { ctx, ...steps } = buildSteps(env, { dir, deps });
      ctx.sha = 'a'.repeat(40);
      ctx.restoreList = '';
      return { steps, ctx, events };
    };
    const warned = [];
    const orig = console.error;
    console.error = (...a) => warned.push(a.join(' '));
    try {
      const a = mk(true, () => { throw new Error('pg_restore exited 1'); });
      await assert.rejects(a.steps['pg-restore'](a.ctx), /pg_restore exited 1/);
      assert.ok(warned.some((w) => /WARNING.*revoke create on schema private from wb_role_admin/.test(w) && /has_schema_privilege/.test(w)), warned.join('|'));
      const b = mk(false, (events) => { process.emit('SIGTERM', 'SIGTERM'); return ''; });
      await assert.rejects(b.steps['pg-restore'](b.ctx), (e) => e.cls === 'interrupted');
      assert.ok(b.events.some((e) => /^revoke create on schema private/i.test(e)));
    } finally {
      console.error = orig;
    }
  });

  test('after-restore says so, and runs nothing, when the login (as wb_owner) does not own platform_members', async () => {
    const urls = { platform: 'https://a.live.example.test', mocks: 'https://m.live.example.test', builder: 'https://b.live.example.test', ops: 'https://o.live.example.test' };
    const box = { platform: 'http://127.0.0.1:55703', mocks: 'http://127.0.0.1:55704', builder: 'http://127.0.0.1:55701', ops: 'http://127.0.0.1:55702' };
    const hash = `${'a'.repeat(32)}:${'b'.repeat(128)}`;
    for (const own of [false, true]) {
      const ran = [];
      const deps = { runPg: (o) => { ran.push(o.argv[0]); return ''; }, session: async (_u, fn) => fn({ query: async () => ({ rows: [{ own }], rowCount: 1 }) }), preflightDeps: {} };
      const { ctx, ...steps } = buildSteps(env, { dir, deps });
      Object.assign(ctx, { sha: 'a'.repeat(40), manifest: { boxUrls: box }, urls, pwHash: hash });
      if (own) {
        await steps['after-restore'](ctx);
        assert.equal(ran.length, 1);
      } else {
        await assert.rejects(steps['after-restore'](ctx), (e) => e.cls === 'after-restore-privilege' && /keep_last_platform_owner/.test(e.detail) && !e.detail.includes(hash));
        assert.equal(ran.length, 0);
      }
    }
  });

  test('after-restore refreshes every unpopulated report view as wb_ddl in its own workspace, and names one that fails without stopping', async () => {
    const urls = { platform: 'https://a.live.example.test', mocks: 'https://m.live.example.test', builder: 'https://b.live.example.test', ops: 'https://o.live.example.test' };
    const box = { platform: 'http://127.0.0.1:55703', mocks: 'http://127.0.0.1:55704', builder: 'http://127.0.0.1:55701', ops: 'http://127.0.0.1:55702' };
    const W1 = '11111111-1111-1111-1111-111111111111';
    const W2 = '22222222-2222-2222-2222-222222222222';
    const log = [];
    const errors = [];
    const realError = console.error;
    console.error = (m) => errors.push(String(m));
    const deps = {
      runPg: () => '',
      session: async (_u, fn, o) => fn({
        query: async (q, args) => {
          log.push(`${o?.roles?.[0] ?? 'login'}: ${q}${args ? ` ${args[0]}` : ''}`);
          if (/from pg_matviews/.test(q)) return { rows: [{ ws: W1, s: 'data_aa', v: 'r_one' }, { ws: W2, s: 'data_bb', v: 'r_two' }], rowCount: 2 };
          if (/refresh materialized view "data_bb"/.test(q)) throw new Error('boom');
          return { rows: [{ own: true }], rowCount: 1 };
        },
      }),
      preflightDeps: {},
    };
    try {
      const { ctx, ...steps } = buildSteps(env, { dir, deps });
      Object.assign(ctx, { sha: 'a'.repeat(40), manifest: { boxUrls: box }, urls, pwHash: `${'a'.repeat(32)}:${'b'.repeat(128)}` });
      await steps['after-restore'](ctx);
    } finally {
      console.error = realError;
    }
    assert.ok(log.some((l) => l === 'wb_ddl: refresh materialized view "data_aa"."r_one"'), log.join('\n'));
    assert.ok(log.some((l) => /wb_ddl: select set_config\('wb\.report_ws'.* 11111111/.test(l)));
    assert.ok(log.some((l) => /wb_ddl: select set_config\('wb\.report_ws'.* 22222222/.test(l)));
    assert.ok(log.includes('wb_ddl: rollback'));
    assert.match(errors.join('\n'), /1 report view\(s\) could not be refreshed now.*data_bb\.r_two/);
  });

  test('bootstrap gets an allow-listed env: no *_PASSWORD or other secret, so db.mjs generates random unused role passwords', async () => {
    const secrets = { WB_OWNER_PASSWORD: 'ownerpw-1', WB_SERVICE_PASSWORD: 'svcpw-2', WB_AUTH_PASSWORD: 'authpw-3', SECRETS_KEK: 'kek-4', SEED_DEMO_PASSWORD_FILE: '/run/pw', LIVE_RESTORE_SERVER_ENV_FILE: '/etc/x' };
    const e = bootstrapChildEnv({ ...env, ...secrets, PATH: '/usr/bin', HOME: '/h' }, env.DB_SUPERUSER_URL);
    assert.deepEqual(Object.keys(e).filter((k) => /PASSWORD|SECRET|KEK/.test(k)), []);
    assert.equal(e.DB_SUPERUSER_URL, env.DB_SUPERUSER_URL);
    assert.equal(e.PATH, '/usr/bin');
    const seen = [];
    const deps = { execFile: (bin, argv, opts) => { seen.push({ argv, opts }); return ''; }, session: async (_u, fn) => fn({ query: async () => ({ rows: [], rowCount: 1 }) }), runPg: () => '', preflightDeps: {} };
    const { ctx, ...steps } = buildSteps({ ...env, ...secrets }, { dir, deps });
    await steps.bootstrap(ctx);
    const blob = JSON.stringify(seen.map((x) => [x.argv, Object.entries(x.opts.env)]));
    for (const v of ['ownerpw-1', 'svcpw-2', 'authpw-3', 'kek-4']) assert.ok(!blob.includes(v), v);
    assert.ok(!Object.keys(seen[0].opts.env).some((k) => /^WB_.*_PASSWORD$/.test(k)));
  });

  test('DB_SUPERUSER_URL host guard: LIVE_RESTORE_ALLOWED_HOST, when set, must equal the host', () => {
    assert.doesNotThrow(() => buildSteps({ ...env, LIVE_RESTORE_ALLOWED_HOST: 'db.internal.test' }, { dir }));
    assert.throws(() => buildSteps({ ...env, LIVE_RESTORE_ALLOWED_HOST: 'other.internal.test' }, { dir }), (e) => e.cls === 'refused' && /LIVE_RESTORE_ALLOWED_HOST/.test(e.detail));
    assert.doesNotThrow(() => buildSteps(env, { dir }));
  });

  describe('revokes', () => {
    const fakeClient = ({ failRevoke = false } = {}) => {
      const events = [];
      return { events, ended: false, query: async (sql) => { events.push(String(sql)); if (failRevoke && /^revoke/i.test(String(sql))) throw new Error('boom'); return { rows: [{ rolsuper: false }], rowCount: 1 }; }, connect: async () => {}, end: async function () { this.ended = true; } };
    };

    test('session(): a failed revoke is recorded, the run can see it, and the result of the callback is still returned', async () => {
      resetLeftovers();
      const c = fakeClient({ failRevoke: true });
      const orig = console.error; console.error = () => {};
      try {
        const out = await session('postgresql://x@h:1/db', async () => 'fine', { roles: ['wb_owner', 'wb_ddl'], makeClient: () => c });
        assert.equal(out, 'fine');
      } finally { console.error = orig; }
      assert.equal(leftoverGrants().length, 1);
      assert.match(leftoverGrants()[0], /wb_owner, wb_ddl/);
      resetLeftovers();
    });

    test('session(): SIGTERM during the callback revokes the grant and exits 143; SIGINT exits 130; handlers are removed after', async () => {
      for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
        resetLeftovers();
        const before = process.listenerCount(sig);
        const clients = [];
        const exits = [];
        const makeClient = () => { const c = fakeClient(); clients.push(c); return c; };
        await session('postgresql://x@h:1/db', async () => {
          process.emit(sig, sig);
          await new Promise((r) => setTimeout(r, 20));
          return 1;
        }, { roles: ['wb_owner'], makeClient, exit: (n) => exits.push(n) });
        assert.deepEqual(exits, [code], sig);
        assert.ok(clients.some((c) => c.events.some((e) => /^revoke wb_owner from session_user/i.test(e))), sig);
        assert.equal(process.listenerCount(sig), before, 'handlers removed');
        resetLeftovers();
      }
    });

    test('runPg: exit 97 (the shell trap could not revoke) is recorded as a leftover grant', () => {
      resetLeftovers();
      const bad = path.join(dir, 'revoke-fails');
      fs.writeFileSync(bad, '#!/bin/sh\nexit 97\n', { mode: 0o755 });
      const su = path.join(dir, 'psql-super');
      fs.writeFileSync(su, '#!/bin/sh\necho t\n', { mode: 0o755 });
      runPg({ url: 'postgresql://postgres:pw@127.0.0.1:1/workflow_builder', owner: true, env: { ...process.env, SEED_PSQL: su }, argv: [bad] });
      assert.equal(leftoverGrants().length, 1);
      assert.match(leftoverGrants()[0], /wb_owner/);
      resetLeftovers();
    });

    test('pg-owner.sh exits 97 when the final revoke fails after a clean run, and keeps a failing run\'s own code', () => {
      const psqlStub = path.join(dir, 'psql-revoke');
      fs.writeFileSync(psqlStub, '#!/bin/sh\ncase "$*" in *rolsuper*) echo f;; *revoke*) exit 1;; esac\n', { mode: 0o755 });
      const run = (cmd) => spawnSync('bash', ['-c', `set -eu; PSQL=${psqlStub}; PG_URL_NOPW=x; . ${path.join(path.dirname(new URL(import.meta.url).pathname), 'pg-owner.sh')}; wb_seed_owner_mode; ${cmd}`], { encoding: 'utf8' });
      assert.equal(run('true').status, 97);
      assert.equal(run('exit 5').status, 5);
    });

    test('a failed revoke fails the run and is recorded in restore.json, whether the steps passed or one failed', async () => {
      const left = ['wb_owner can still be SET by the postgres login', 'wb_role_admin still has CREATE on schema private'];
      for (const failing of [false, true]) {
        const written = [];
        const logs = [];
        const steps = Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => { if (failing && n === 'rewrap') throw new StepFailure('rewrap-failed', 'x'); }]));
        await assert.rejects(
          runRestore({ sha: 'a'.repeat(40), world: null, steps, writeResult: (r) => written.push(r), log: (l) => logs.push(l), finalCheck: async () => left }),
          /temporary privileges are still granted|grants/,
        );
        const last = written.at(-1);
        assert.equal(last.ok, false);
        assert.deepEqual(last.grantsLeft, left);
        assert.equal(last.failedStep, failing ? 'rewrap' : 'grants');
        assert.ok(logs.some((l) => /WARNING: still granted: wb_owner/.test(l)));
      }
      // clean: ok, and no grantsLeft key
      const written = [];
      await runRestore({ sha: 'a'.repeat(40), world: null, steps: Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => {}])), writeResult: (r) => written.push(r), finalCheck: async () => [] });
      assert.equal(written.at(-1).ok, true);
      assert.ok(!('grantsLeft' in written.at(-1)));
      // a final check that itself throws is a failure, not a pass
      await assert.rejects(runRestore({ sha: 'a'.repeat(40), world: null, steps: Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => {}])), finalCheck: async () => { throw new Error('x'); } }));
    });
  });

  test('a destructive command appears exactly once in the CLI source', () => {
    const src = fs.readFileSync(new URL('./live-restore.mjs', import.meta.url), 'utf8');
    assert.equal(src.match(/drop database/g).length, 2, 'the live drop and the scratch drop');
    assert.equal(src.match(/'bootstrap'/g).length, 1);
    assert.equal(src.match(/pgRestoreLiveArgs\(/g).length, 1);
  });

  test('a failing client leaves its stderr out of the error', () => {
    const noisy = path.join(dir, 'noisy');
    fs.writeFileSync(noisy, '#!/bin/sh\necho "secret-in-stderr hunter2" >&2\nexit 3\n', { mode: 0o755 });
    assert.throws(() => runPg({ url: 'postgresql://postgres:pw@127.0.0.1:1/workflow_builder', argv: [noisy] }), (e) => {
      assert.equal(e.cls, 'tool-failed');
      assert.doesNotMatch(e.message + e.detail, /hunter2|secret/);
      assert.match(e.detail, /exited 3/);
      return true;
    });
  });
});

describe('[platform] live restore preflight', () => {
  const SHA = 'b'.repeat(40);
  const dumps = fs.mkdtempSync(path.join(os.tmpdir(), 'lrp-'));
  const serverFile = path.join(dir, 'pre-server.env');
  fs.writeFileSync(serverFile, 'DATABASE_URL=postgresql://svc:pw@db.internal.test:5432/workflow_builder\nSECRETS_KEK=gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k\n');
  const env = {
    DB_SUPERUSER_URL: 'postgresql://postgres:pw@db.internal.test:5432/workflow_builder', W1_FIRST_USER_EMAIL: 'admin@live.example.test', SEED_DEMO_PASSWORD_FILE: '/nope',
    LIVE_PLATFORM_URL: 'https://a.live.example.test', LIVE_MOCKS_URL: 'https://m.live.example.test', LIVE_BUILDER_URL: 'https://b.live.example.test', LIVE_OPS_URL: 'https://o.live.example.test',
    STORAGE_BACKEND: 'gcs', GCS_BUCKET_TABLE_FILES: 'files-bucket', GCS_BUCKET_INFLOW_IMPORTS: 'imports-bucket', LIVE_RESTORE_SERVER_ENV_FILE: serverFile,
    SEED_PSQL: '/opt/x/psql', PG_RESTORE_BIN: '/opt/x/pg_restore',
  };
  const recorder = (over = {}) => {
    const calls = [];
    const note = (what) => (...a) => { calls.push([what, ...a].join(' ')); return ''; };
    const deps = {
      runPg: note('runPg'), execFile: note('execFile'), spawn: note('spawn'), session: async (...a) => { calls.push('session'); return a; },
      preflightDeps: { readFile: (f) => fs.readFileSync(f, 'utf8'), hasBin: () => true, gcsList: () => {}, writableDir: () => true, cliExists: () => true, ...over },
    };
    return { calls, deps };
  };
  const withDumps = async (fn) => {
    process.env.LIVE_RESTORE_DUMP_DIR = dumps;
    try { return await fn(); } finally { delete process.env.LIVE_RESTORE_DUMP_DIR; }
  };

  test('the server need not be stopped for a preflight, and must be for the real run', () => {
    const args = { env, target: { host: 'db.internal.test', port: 5432, db: 'workflow_builder' }, serverEnvFile: serverFile, deps: recorder().deps.preflightDeps };
    assert.ok(preflightProblems(args).some((p) => /LIVE_RESTORE_SERVER_STOPPED/.test(p)));
    assert.ok(!preflightProblems({ ...args, requireStopped: false }).some((p) => /LIVE_RESTORE_SERVER_STOPPED/.test(p)));
  });

  test('a gcloud that cannot run as this user is reported (snap homedirs hint) and no bucket is listed', async () => {
    const listed = [];
    const { deps } = recorder({ hasBin: (b) => b !== 'gcloud', gcsList: (b) => listed.push(b) });
    await withDumps(() => assert.rejects(preflight(SHA, env, { deps }), (e) => e.cls === 'refused' && /gcloud is not installed or not runnable by this user.*outside \/home/.test(e.detail)));
    assert.deepEqual(listed, []);
  });

  test('a bucket that cannot be listed is reported before anything runs', async () => {
    const { calls, deps } = recorder({ gcsList: () => { throw new Error('denied'); } });
    await withDumps(() => assert.rejects(preflight(SHA, env, { deps }), (e) => e.cls === 'refused' && /cannot list the GCS_BUCKET_TABLE_FILES bucket/.test(e.detail)));
    assert.deepEqual(calls, []);
  });

  test('preflight runs no destructive command, writes no restore.json and is not blocked by a running server', async () => {
    const { calls, deps } = recorder();
    // no dump is shipped to this fictional dump dir, so the run ends at the first missing file; up to there it must have changed nothing
    await withDumps(() => assert.rejects(preflight(SHA, { ...env, LIVE_RESTORE_SERVER_STOPPED: 'no' }, { deps }), (e) => e.cls === 'refused' && /db\.dump is missing/.test(e.detail)));
    assert.deepEqual(calls.filter((c) => /drop database|bootstrap|--dbname|gcloud storage cp/.test(c)), []);
    assert.deepEqual(fs.readdirSync(dumps), []);
  });

  test('a loopback or malformed live url is a Refusal with a fixed text that does not echo the value', async () => {
    for (const bad of ['http://127.0.0.1:55702', 'http://localhost:3000', 'http://localhost.:3000', 'http://mocks.localhost', 'http://[::ffff:127.0.0.1]:3000', 'http://[::ffff:7f00:1]', 'http://[::1]:3000', 'not a url', 'ftp://m.live.example.test']) {
      const { deps } = recorder();
      await withDumps(() => assert.rejects(preflight(SHA, { ...env, LIVE_MOCKS_URL: bad }, { deps }), (e) => e.cls === 'refused' && /must each be an http\(s\) URL that is not a loopback host/.test(e.detail) && !e.detail.includes(bad)));
    }
  });

  // a fictional release: matching sha256s, a manifest the checks accept, stubbed tools
  const release = (name, over = {}) => {
    const sha = (name + 'c'.repeat(40)).slice(0, 40);
    const rel = path.join(dumps, sha);
    fs.mkdirSync(rel, { recursive: true });
    fs.writeFileSync(path.join(rel, 'db.dump'), 'fictional dump');
    fs.writeFileSync(path.join(rel, 'files.tar'), 'fictional files');
    const h = (f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(rel, f))).digest('hex');
    const manifest = {
      sha, world: 'demo', kek: 'local:dev', dumpSha256: h('db.dump'), filesSha256: h('files.tar'), schema: { fingerprint: 'e'.repeat(64), lineCount: 3 },
      counts: { 'identity.sessions': 0, 'public.rate_buckets': 0, 'identity.jwks': 0 },
      boxUrls: { platform: 'http://127.0.0.1:55703', mocks: 'http://127.0.0.1:55704', builder: 'http://127.0.0.1:55701', ops: 'http://127.0.0.1:55702' }, ...over,
    };
    fs.writeFileSync(path.join(rel, 'manifest.json'), JSON.stringify(manifest));
    return { sha, rel };
  };
  const HASH = `${'a'.repeat(32)}:${'b'.repeat(128)}`;
  const toolDeps = (over = {}) => {
    const exec = [];
    const sessions = [];
    const { calls, deps } = recorder();
    deps.execFile = (bin, argv) => { exec.push([bin, ...argv]); return argv.includes('--list') ? '; fictional list\n' : `${HASH}\n`; };
    deps.session = async (url, fn, opts) => { sessions.push({ url, opts }); return fn({ query: async (q) => { sessions.at(-1).sql = [...(sessions.at(-1).sql ?? []), q]; return { rows: [], rowCount: 0 }; } }); };
    return { calls, exec, sessions, deps: { ...deps, ...over } };
  };

  test('a full preflight lists the dump, hashes the password, opens one plain session running only select 1, and says nothing was changed', async () => {
    const { sha, rel } = release('d');
    const { calls, exec, sessions, deps } = toolDeps();
    const logs = [];
    const before = fs.readdirSync(rel).sort();
    await withDumps(() => preflight(sha, { ...env, LIVE_RESTORE_SERVER_STOPPED: undefined }, { deps, log: (l) => logs.push(l) }));
    assert.deepEqual(exec.map((c) => [path.basename(c[0]), ...c.slice(1).map((a) => path.basename(a))]), [['pg_restore', '--list', 'db.dump'], [path.basename(process.execPath), 'live-password-hash.mjs']]);
    assert.equal(sessions.length, 1);
    assert.match(sessions[0].url, /\/postgres$/);
    assert.ok(!sessions[0].opts?.roles?.length, 'no role, so no grant');
    assert.deepEqual(sessions[0].sql, ['select 1']);
    assert.deepEqual(calls, [], 'no runPg and no spawn');
    assert.deepEqual(fs.readdirSync(rel).sort(), before, 'no restore.json');
    assert.match(logs.join('\n'), /preflight: ok for .*Nothing was changed/);
  });

  test('a corrupt manifest, a failing pg_restore --list and a failing hash script are refusals with fixed texts', async () => {
    const bad = release('e');
    fs.writeFileSync(path.join(bad.rel, 'manifest.json'), '{ not json /secret/path');
    await withDumps(() => assert.rejects(preflight(bad.sha, env, { deps: toolDeps().deps }), (e) => e.cls === 'refused' && e.detail === 'manifest.json is missing, unreadable or not JSON'));
    const list = release('f');
    const failing = (which) => { const t = toolDeps(); const ok = t.deps.execFile; t.deps.execFile = (bin, argv) => { if (which(argv)) throw new Error('boom /secret/path'); return ok(bin, argv); }; return t.deps; };
    await withDumps(() => assert.rejects(preflight(list.sha, env, { deps: failing((a) => a.includes('--list')) }), (e) => e.cls === 'refused' && /pg_restore --list cannot read db\.dump/.test(e.detail) && !/secret/.test(e.detail)));
    await withDumps(() => assert.rejects(preflight(list.sha, env, { deps: failing((a) => /live-password-hash/.test(a[0])) }), (e) => e.cls === 'refused' && /password hash cannot be made/.test(e.detail) && !/secret/.test(e.detail)));
  });

  test('the local storage dir check creates nothing', async () => {
    const { sha } = release('9');
    const missing = path.join(dir, 'never-made', 'deeper');
    const local = { ...env, STORAGE_BACKEND: 'local', STORAGE_LOCAL_DIR: missing };
    delete local.GCS_BUCKET_TABLE_FILES;
    delete local.GCS_BUCKET_INFLOW_IMPORTS;
    const t = toolDeps();
    delete t.deps.preflightDeps.writableDir; // the real read-only check, not the stub
    await withDumps(() => preflight(sha, local, { deps: { ...t.deps, preflightDeps: { readFile: t.deps.preflightDeps.readFile, hasBin: () => true, cliExists: () => true } }, log: () => {} }));
    assert.ok(!fs.existsSync(path.join(dir, 'never-made')));
  });

  test('preflight refuses a sha that is not 40 lowercase hex', async () => {
    await assert.rejects(preflight('abc', env, { deps: recorder().deps }), (e) => e.cls === 'refused' && /usage/.test(e.detail));
  });
});

describe('[platform] live restore --rehearsal', () => {
  const envFile = path.join(dir, 'live.env');
  fs.writeFileSync(envFile, 'DATABASE_URL=postgresql://u:p@sql.live.example.test:5432/workflow_builder\n');
  const base = { DB_SUPERUSER_URL: 'postgresql://postgres:pw@127.0.0.1:57722/workflow_builder', LIVE_ENV_FILE: envFile, STORAGE_LOCAL_DIR: path.join(dir, 'rstore'), STORAGE_BACKEND: 'gcs' };

  test('rehearsalEnv refuses a target host listed in LIVE_ENV_FILE and a missing LIVE_ENV_FILE', () => {
    assert.throws(() => rehearsalEnv({ ...base, DB_SUPERUSER_URL: 'postgresql://postgres:pw@sql.live.example.test:5432/workflow_builder' }), /listed in the env file/);
    assert.throws(() => rehearsalEnv({ ...base, LIVE_ENV_FILE: undefined }), /LIVE_ENV_FILE/);
    assert.throws(() => rehearsalEnv({ ...base, LIVE_ENV_FILE: path.join(dir, 'absent.env') }), /LIVE_ENV_FILE/);
  });

  test('restore --rehearsal against a listed host runs no step at all', async () => {
    const calls = [];
    const never = (...a) => { calls.push(a); throw new Error('called'); };
    const deps = { runPg: never, execFile: never, spawn: never, session: never };
    await assert.rejects(restore('a'.repeat(40), { ...base, DB_SUPERUSER_URL: 'postgresql://postgres:pw@sql.live.example.test:5432/workflow_builder' }, { deps, rehearsal: true }), /listed in the env file/);
    assert.equal(calls.length, 0);
  });

  test('the files step copies into the local storage dir and never calls gcloud, even when the env says gcs', async () => {
    const env = rehearsalEnv(base);
    assert.equal(env.STORAGE_BACKEND, 'local');
    const calls = [];
    const execFile = (bin, argv) => {
      calls.push([bin, ...argv]);
      if (bin === 'tar' && argv[0] === '-tf') return 'table-files/\ntable-files/a.txt\n';
      if (bin === 'tar' && argv[0] === '-tvf') return 'drwx------ 0 x 0 table-files/\n-rw------- 0 x 1 table-files/a.txt\n';
      return '';
    };
    const { ctx, ...steps } = buildSteps(env, { dir, deps: { execFile } });
    await steps.files(ctx);
    assert.ok(calls.some((c) => c[0] === 'tar' && c.includes('-x') && c.includes(env.STORAGE_LOCAL_DIR)));
    assert.ok(!calls.some((c) => c[0] === 'gcloud'));
  });
});

describe('[platform] live smoke', () => {
  const pw = path.join(dir, 'pw');
  fs.writeFileSync(pw, 'a-private-demo-password\n', { mode: 0o400 });
  const manifest = { counts: { 'public.workspaces': 2, 'identity.sessions': 0, 'data_x.t': 5 } };
  // sign-in succeeds only with the private password; /v1/auth/token returns a token
  const fakeFetch = (over = {}) => async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/health/ready')) return { ok: over.ready ?? true, status: over.ready === false ? 503 : 200 };
    if (u.endsWith('/v1/auth/sign-in/email')) {
      const { password } = JSON.parse(init.body);
      const ok = password === 'a-private-demo-password' || (over.acceptDev && password === 'password123');
      return { ok, status: ok ? 200 : 401, headers: { getSetCookie: () => ['s=1; Path=/'], get: () => null } };
    }
    return { ok: true, status: 200, json: async () => ({ token: 't' }) };
  };
  const base = { platformUrl: 'https://api.live.example.test', builderUrl: 'https://build.live.example.test', demoEmail: 'demo@example.test', demoPasswordFile: pw, manifest };

  test('passes when ready, the private password signs in, the dev one is refused and the counts match', async () => {
    const p = await smoke({ ...base, fetch: fakeFetch(), readCounts: async () => ({ 'public.workspaces': '2', 'identity.sessions': '9', 'data_x.t': '5' }) });
    assert.deepEqual(p, []);
  });

  test('names every failed check', async () => {
    const p = await smoke({ ...base, fetch: fakeFetch({ ready: false, acceptDev: true }), readCounts: async () => ({ 'public.workspaces': '3', 'data_x.t': '5' }) });
    assert.ok(p.some((l) => /health\/ready answered 503/.test(l)));
    assert.ok(p.some((l) => /public dev password/.test(l)));
    assert.ok(p.some((l) => /row count public\.workspaces/.test(l)));
    assert.ok(!p.join('\n').includes('a-private-demo-password'));
  });

  test('the counts allow for what after-restore removes (3 demo staff users, accounts, profiles and platform memberships) and for the sign-in limiter', async () => {
    const m = { counts: { 'identity.users': 17, 'identity.accounts': 17, 'public.profiles': 17, 'public.platform_members': 3, 'identity.rate_limits': 1, 'public.workspaces': 2 } };
    const after = { 'identity.users': '14', 'identity.accounts': '14', 'public.profiles': '14', 'public.platform_members': '0', 'identity.rate_limits': '2', 'public.workspaces': '2' };
    assert.deepEqual(await smoke({ ...base, manifest: m, fetch: fakeFetch(), readCounts: async () => after }), []);
    const lost = await smoke({ ...base, manifest: m, fetch: fakeFetch(), readCounts: async () => ({ ...after, 'identity.users': '13' }) });
    assert.ok(lost.some((l) => /row count identity\.users/.test(l)), lost.join('|'));
    const kept = await smoke({ ...base, manifest: m, fetch: fakeFetch(), readCounts: async () => ({ ...after, 'public.platform_members': '3' }) });
    assert.ok(kept.some((l) => /row count public\.platform_members/.test(l)), kept.join('|'));
  });

  test('report views: waits for the scheduler to populate them (bounded), and says so when they stay empty', async () => {
    const m = { counts: { 'public.reports': 2 } };
    const answers = [2, 1, 0];
    let sleeps = 0;
    const ok = await smoke({ ...base, manifest: m, fetch: fakeFetch(), readCounts: async () => ({ 'public.reports': '2' }), unpopulatedViews: async () => answers.shift(), sleep: async () => { sleeps++; } });
    assert.deepEqual(ok, []);
    assert.equal(sleeps, 2);
    const stuck = await smoke({ ...base, manifest: m, fetch: fakeFetch(), readCounts: async () => ({ 'public.reports': '2' }), unpopulatedViews: async () => 1, waitMs: 15_000, sleep: async () => {} });
    assert.ok(stuck.some((l) => /1 report view\(s\) are still unpopulated after 15 s/.test(l)), stuck.join('|'));
    const none = await smoke({ ...base, manifest: { counts: {} }, fetch: fakeFetch(), readCounts: async () => ({}), unpopulatedViews: async () => { throw new Error('must not be asked'); } });
    assert.deepEqual(none, []);
  });

  test('the staff count smoke allows for is the staff array of live-after-restore.sql', () => {
    const sql = fs.readFileSync(new URL('./live-after-restore.sql', import.meta.url), 'utf8');
    const staff = /staff constant uuid\[\] := array\[([^\]]*)\]/.exec(sql)[1].split(',').length;
    assert.equal(staff, AFTER_RESTORE_STAFF);
  });

  test('a missing way to read counts or a missing argument is a problem, not a pass', async () => {
    assert.ok((await smoke({ ...base, fetch: fakeFetch() })).some((l) => /row counts/.test(l)));
    assert.ok((await smoke({ ...base, builderUrl: '' })).length > 0);
  });
});

const scratch = process.env.LIVE_RESTORE_SCRATCH_URL;
describe('[platform] live restore on a scratch Postgres (gated)', { skip: scratch ? false : 'set LIVE_RESTORE_SCRATCH_URL to a scratch Postgres 17 (non-superuser CREATEROLE login)' }, () => {
  // Each case needs a release dump of the scratch (LIVE_RESTORE_DUMP_DIR/<LIVE_RESTORE_SHA>) and the live-restore environment of
  // scripts/seed/live-restore.mjs; DB_SUPERUSER_URL is the scratch URL. The cases read the database after a real run.
  const sha = process.env.LIVE_RESTORE_SHA;
  const run = () => spawnSync(process.execPath, ['scripts/seed/live-restore.mjs', sha], { encoding: 'utf8', env: { ...process.env, DB_SUPERUSER_URL: scratch } });
  let result;
  const once = () => (result ??= run());
  const query = async (sql) => {
    const pg = (await import('pg')).default;
    const c = new pg.Client({ connectionString: scratch });
    await c.connect();
    try {
      await c.query('grant wb_owner to session_user with set true, inherit false').catch(() => {});
      await c.query('set role wb_owner');
      return (await c.query(sql)).rows;
    } finally {
      await c.query('reset role').catch(() => {});
      await c.query('revoke wb_owner from session_user').catch(() => {});
      await c.end();
    }
  };

  test('restores a release dump as a non-superuser and the fingerprint matches', () => {
    assert.ok(sha, 'set LIVE_RESTORE_SHA');
    const r = once();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const j = JSON.parse(fs.readFileSync(path.join(process.env.LIVE_RESTORE_DUMP_DIR, sha, 'restore.json'), 'utf8'));
    assert.equal(j.ok, true);
    assert.deepEqual(Object.keys(j.steps), ['verify', 'nonseed-check', 'drop', 'bootstrap', 'roles', 'pg-restore', 'fingerprint', 'after-restore', 'box-scan', 'rewrap', 'files', 'marker']);
  });

  test('rewrap leaves no DEK the live key cannot open', async () => {
    assert.equal(once().status, 0);
    // The CLI opens every DEK with the live key first (counted as alreadyTarget) and only then tries the dev key: a second run must find
    // all of them under the live key, rewrap none, and fail none. A count of rows would not show that they open.
    const serverEnv = parseDotenv(fs.readFileSync(process.env.LIVE_RESTORE_SERVER_ENV_FILE, 'utf8'));
    const ids = (await query('select distinct workspace_id::text as id from private.workspace_keys order by 1')).map((x) => x.id).join('\n');
    const r = spawnSync(process.execPath, [path.resolve('apps/server/dist/cli/rewrap-dev-kek.js'), '--workspaces', '-'], { cwd: path.resolve('apps/server'), encoding: 'utf8', input: `${ids}\n`, env: { PATH: process.env.PATH, ...serverEnv, ...(process.env.SECRETS_KEK ? { SECRETS_KEK: process.env.SECRETS_KEK } : {}) } });
    assert.equal(r.status, 0, r.stderr);
    const res = parseRewrapOutput(r.stdout);
    assert.deepEqual(rewrapProblems(res), []);
    assert.equal(res.rewrapped, 0, 'the first run re-wrapped every DEK');
    const keys = (await query('select count(*)::int as n from private.workspace_keys'))[0].n;
    assert.ok(keys >= 1 && res.alreadyTarget >= 1 && res.alreadyTarget <= keys, `${res.alreadyTarget} of ${keys} DEKs open with the live key`);
  });

  test('box-scan is empty after after-restore', async () => {
    assert.equal(once().status, 0);
    const rows = await query("select count(*)::int as n from identity.accounts where provider_id = 'credential' and password like 'd040f13f%'");
    assert.equal(rows[0].n, 0);
  });
});
