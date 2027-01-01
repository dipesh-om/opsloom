import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadTerms, termRe } from './forbidden-terms.mjs';
import { buildReleaseManifest } from './release-dump.mjs';
import { DEV_PASSWORD_HASH } from '../seed/core/identity.mjs';
import {
  BOX_SCAN_SQL, NONSEED_SQL, RESTORE_STEPS, STEPS_8_9_NOTICE, StepFailure, URL_COLUMNS, afterRestoreInput, afterRestoreVars, boxScanPattern, boxValueProblems,
  checkFingerprint, filesPlan, markerProblems, nonSeedProblems, parseDotenv, parseRewrapOutput, pgRestoreLiveArgs, preflightProblems, pwHashLine, systemAccountProblems,
  parseJobs, rehearsalProblems, restoreListFilter, restoredAtProblems, rewrapProblems, rewriteUrls, runRestore, verifyRelease,
} from './live-restore.mjs';
import { buildSteps, parseCli, restore, runCli } from '../seed/live-restore.mjs';

const SHA = 'a'.repeat(40);
const H64 = 'b'.repeat(64);
const F64 = 'c'.repeat(64);
const BOX = { platform: 'http://127.0.0.1:55703', mocks: 'http://127.0.0.1:55704', builder: 'http://127.0.0.1:55701', ops: 'http://127.0.0.1:55702' };
const LIVE = { platform: 'https://api.live.example.test', mocks: 'https://mocks.live.example.test', builder: 'https://build.live.example.test', ops: 'https://ops.live.example.test' };
const FP = 'e'.repeat(64);
const manifest = (over = {}) => ({
  ...buildReleaseManifest({
    sha: SHA,
    world: 'demo',
    snapshot: { key: 'd'.repeat(64), builtAt: '2026-10-21T00:00:00.000Z', buildSeconds: 420, counts: { 'public.workspaces': 2, 'identity.sessions': 0, 'public.rate_buckets': 0, 'identity.jwks': 0 } },
    dumpSha256: H64,
    filesSha256: F64,
    schema: { fingerprint: FP, lineCount: 1200 },
    boxUrls: BOX,
  }),
  ...over,
});
const good = (over = {}) => ({ manifest: manifest(), sha: SHA, dumpSha256: H64, filesSha256: F64, ...over });
const NEW_HASH = `${'0123456789abcdef'.repeat(2)}:${'fedcba9876543210'.repeat(8)}`;

describe('[platform] live restore', () => {
  test('RESTORE_STEPS is the plan order, with the checks before anything destructive', () => {
    assert.deepEqual([...RESTORE_STEPS], ['verify', 'nonseed-check', 'drop', 'bootstrap', 'roles', 'pg-restore', 'fingerprint', 'after-restore', 'box-scan', 'rewrap', 'files', 'marker']);
    assert.equal(Object.isFrozen(RESTORE_STEPS), true);
  });

  test('refuses a dump whose sha is not the release', () => {
    assert.deepEqual(verifyRelease(good()), []);
    const p = verifyRelease(good({ sha: 'f'.repeat(40) }));
    assert.ok(p.some((l) => /manifest sha .* is not the release/.test(l)), p.join('\n'));
    assert.ok(verifyRelease(good({ sha: 'abc' })).some((l) => /40 lowercase hex/.test(l)));
    assert.ok(verifyRelease({ ...good(), manifest: null }).some((l) => /no manifest/.test(l)));
  });

  test('refuses a dump whose sha256 differs', () => {
    const p = verifyRelease(good({ dumpSha256: '1'.repeat(64), filesSha256: '2'.repeat(64) }));
    assert.ok(p.some((l) => /db\.dump sha256/.test(l)));
    assert.ok(p.some((l) => /files\.tar sha256/.test(l)));
  });

  test('refuses a manifest that is not a dev-KEK dump of a known world or lacks box urls', () => {
    assert.ok(verifyRelease(good({ manifest: manifest({ kek: 'gcp:live' }) })).some((l) => /kek/.test(l)));
    assert.ok(verifyRelease(good({ manifest: manifest({ world: 'other' }) })).some((l) => /world/.test(l)));
    assert.ok(verifyRelease(good({ manifest: manifest({ boxUrls: { platform: BOX.platform } }) })).some((l) => /boxUrls/.test(l)));
  });

  test('nonseed: refuses without a confirm bound to the sha and the total, passes with it', () => {
    assert.match(NONSEED_SQL, /row_history/);
    const facts = { restoredAt: '2026-10-20T10:00:00Z', usersCreatedAfter: 2, rowHistoryAfter: 5, workspacesNotInManifest: ['w1'] };
    const now = Date.parse('2026-10-21T00:00:00Z');
    const p = (c, f = facts) => nonSeedProblems(f, c, SHA, now);
    assert.match(p(undefined).join('\n'), /LIVE_RESTORE_CONFIRM_NONSEED=aaaaaaaa:8/);
    assert.match(p('8').join('\n'), /does not equal aaaaaaaa:8/, 'the bare total no longer confirms');
    assert.match(p('aaaaaaaa:7').join('\n'), /does not equal/);
    assert.match(p('bbbbbbbb:8').join('\n'), /does not equal/, 'a confirm made for another release is refused');
    assert.match(p('aaaaaaaa:08').join('\n'), /does not equal/);
    assert.deepEqual(p('aaaaaaaa:8'), []);
    // a clean database still needs the explicit :0: the human approves every wipe
    const clean = { restoredAt: null, usersCreatedAfter: 0, rowHistoryAfter: 0, workspacesNotInManifest: [] };
    assert.notDeepEqual(p(undefined, clean), []);
    assert.deepEqual(p('aaaaaaaa:0', clean), []);
    assert.throws(() => p('aaaaaaaa:8', { ...facts, usersCreatedAfter: -1 }), /usersCreatedAfter/);
    assert.throws(() => p('aaaaaaaa:8', { ...facts, workspacesNotInManifest: 'w1' }), /workspacesNotInManifest/);
    assert.throws(() => nonSeedProblems(facts, 'x:8', 'abc'), /sha/);
  });

  test('nonseed: a restoredAt in the future or unparseable refuses, even with the right confirm', () => {
    const now = Date.parse('2026-10-21T00:00:00Z');
    const f = (restoredAt) => ({ restoredAt, usersCreatedAfter: 0, rowHistoryAfter: 0, workspacesNotInManifest: [] });
    assert.match(nonSeedProblems(f('2027-01-01T00:00:00Z'), 'aaaaaaaa:0', SHA, now).join(), /future/);
    assert.match(nonSeedProblems(f('yesterday-ish'), 'aaaaaaaa:0', SHA, now).join(), /valid time/);
    assert.deepEqual(restoredAtProblems(null, now), []);
    assert.deepEqual(restoredAtProblems('2026-10-20T00:00:00Z', now), []);
    assert.notDeepEqual(restoredAtProblems(12345, now), []);
  });

  test('restore list keeps tables and data, drops extensions and bootstrap schemas', () => {
    const list = [
      '; Archive created at 2026-10-21',
      '10; 3079 16401 EXTENSION - pgcrypto',
      '11; 0 0 COMMENT - EXTENSION pgcrypto',
      '12; 2615 16402 SCHEMA - private wb_owner',
      '13; 2615 16403 SCHEMA - public pg_database_owner',
      '14; 2615 16404 SCHEMA - data_abc wb_ddl',
      '15; 3079 16405 EXTENSION - "uuid-ossp"',
      '200; 1259 16410 TABLE public workspaces wb_owner',
      '300; 0 16410 TABLE DATA public workspaces wb_owner',
      '400; 0 0 COMMENT public TABLE workspaces wb_owner',
    ].join('\n');
    const out = restoreListFilter(list, { extensions: ['pgcrypto'], schemas: ['private', 'public'] }).split('\n');
    assert.equal(out[0], '; Archive created at 2026-10-21');
    assert.equal(out[1], ';10; 3079 16401 EXTENSION - pgcrypto');
    assert.equal(out[2], ';11; 0 0 COMMENT - EXTENSION pgcrypto');
    assert.equal(out[3], ';12; 2615 16402 SCHEMA - private wb_owner');
    assert.equal(out[4], ';13; 2615 16403 SCHEMA - public pg_database_owner');
    assert.equal(out[5], '14; 2615 16404 SCHEMA - data_abc wb_ddl', 'a schema bootstrap did not create is restored');
    assert.equal(out[6], '15; 3079 16405 EXTENSION - "uuid-ossp"', 'an extension bootstrap did not create is kept');
    assert.deepEqual(out.slice(7), ['200; 1259 16410 TABLE public workspaces wb_owner', '300; 0 16410 TABLE DATA public workspaces wb_owner', '400; 0 0 COMMENT public TABLE workspaces wb_owner']);
    assert.throws(() => restoreListFilter(list, { extensions: 'x', schemas: [] }), /existing/);
  });

  test('the auth.uid() function bootstrap.sql created is not restored again, its grants are', () => {
    const list = ['514; 1255 16661 FUNCTION auth uid() wb_owner', '8725; 0 0 ACL auth FUNCTION uid() wb_owner', '531; 1255 19991 FUNCTION identity is_platform_member(uuid) wb_owner'].join('\n');
    const out = restoreListFilter(list, { extensions: [], schemas: [] }).split('\n');
    assert.equal(out[0], ';514; 1255 16661 FUNCTION auth uid() wb_owner');
    assert.equal(out[1], '8725; 0 0 ACL auth FUNCTION uid() wb_owner');
    assert.equal(out[2], '531; 1255 19991 FUNCTION identity is_platform_member(uuid) wb_owner');
  });

  test('a materialized view is restored without its data: the refresh runs as the view owner under row security and fails for wb_owner', () => {
    const list = ['494; 1259 24790 MATERIALIZED VIEW data_x r_v wb_ddl', '8705; 0 24790 MATERIALIZED VIEW DATA data_x r_v wb_ddl', '300; 0 16410 TABLE DATA public workspaces wb_owner'].join('\n');
    const out = restoreListFilter(list, { extensions: [], schemas: [] }).split('\n');
    assert.equal(out[0], '494; 1259 24790 MATERIALIZED VIEW data_x r_v wb_ddl');
    assert.equal(out[1], ';8705; 0 24790 MATERIALIZED VIEW DATA data_x r_v wb_ddl');
    assert.equal(out[2], '300; 0 16410 TABLE DATA public workspaces wb_owner');
  });

  test('pg_restore args restore owners as wb_owner and stop on the first error', () => {
    const a = pgRestoreLiveArgs({ dumpPath: '/d/db.dump', listPath: '/d/list.txt' });
    assert.deepEqual(a, ['pg_restore', '--jobs', '4', '--role=wb_owner', '--exit-on-error', '--use-list', '/d/list.txt', '--dbname', 'workflow_builder', '/d/db.dump']);
    assert.ok(!a.includes('--no-owner') && !a.includes('-O') && !a.includes('--clean'));
    assert.ok(a.includes('--exit-on-error'));
    assert.equal(pgRestoreLiveArgs({ dumpPath: 'x', listPath: 'y', jobs: 2, db: '@PGURL@' })[2], '2');
    assert.throws(() => pgRestoreLiveArgs({ dumpPath: 'x', listPath: 'y', jobs: 0 }), /jobs/);
    assert.throws(() => pgRestoreLiveArgs({ dumpPath: 'x', listPath: 'y', db: 'a b; drop' }), /db/);
  });

  test('records_step_timings', async () => {
    let t = 5_000_000;
    const lens = { verify: 1500, drop: 40, 'pg-restore': 91_250 };
    const steps = Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => { t += lens[n] ?? 10; }]));
    const written = [];
    const r = await runRestore({ sha: SHA, world: 'demo', steps, clock: () => t, writeResult: (x) => written.push(x) });
    assert.deepEqual(Object.keys(r.stepMs), [...RESTORE_STEPS]);
    assert.equal(r.stepMs.verify, 1500);
    assert.equal(r.stepMs.drop, 40);
    assert.equal(r.stepMs['pg-restore'], 91_250);
    assert.equal(r.steps['pg-restore'], 91); // seconds stay as they were
    assert.ok(Object.values(r.stepMs).every((ms) => Number.isInteger(ms) && ms >= 0));
    assert.deepEqual(written[0].stepMs, r.stepMs);
    // a failed run records the timings of the steps that ran, including the one that failed
    const bad = [];
    const failing = { ...steps, bootstrap: async () => { t += 77; throw new StepFailure('tool-failed', 'x'); } };
    await assert.rejects(runRestore({ sha: SHA, world: 'demo', steps: failing, clock: () => t, writeResult: (x) => bad.push(x) }), /bootstrap/);
    assert.equal(bad[0].ok, false);
    assert.equal(bad[0].stepMs.bootstrap, 77);
    assert.ok(!('roles' in bad[0].stepMs));
    assert.doesNotMatch(JSON.stringify(bad[0]), /postgresql:|password/i);
  });

  test('jobs are an integer from 1 to 32, default 4', () => {
    assert.equal(parseJobs(undefined), 4);
    assert.equal(parseJobs('1'), 1);
    assert.equal(parseJobs('32'), 32);
    assert.equal(parseJobs(8), 8);
    for (const bad of [[4], ['4'], {}, true, () => 4, 4n, '0', '33', '-1', '2.5', 'abc', '', '4x', '1e1', ' 4', '0x10', null, NaN]) assert.throws(() => parseJobs(bad), /jobs/, String(bad));
    assert.equal(pgRestoreLiveArgs({ dumpPath: 'x', listPath: 'y', jobs: 32 })[2], '32');
    assert.throws(() => pgRestoreLiveArgs({ dumpPath: 'x', listPath: 'y', jobs: 33 }), /jobs/);
    assert.throws(() => pgRestoreLiveArgs({ dumpPath: 'x', listPath: 'y', jobs: 2.5 }), /jobs/);
  });

  test('passes_jobs_to_pg_restore', async () => {
    const run = async (opts) => {
      const calls = [];
      const client = { query: async () => ({ rows: [], rowCount: 1 }) };
      const deps = {
        runPg: (o) => { calls.push(o.argv); return '{}'; },
        execFile: () => '',
        spawn: () => ({ status: 0, stdout: '' }),
        session: async (_u, fn) => fn(client),
        preflightDeps: { readFile: () => '', hasBin: () => true, gcsList: () => {}, writableDir: () => true, cliExists: () => true },
      };
      const env = { DB_SUPERUSER_URL: 'postgresql://postgres:pw@db.internal.test:5432/workflow_builder', STORAGE_BACKEND: 'local', STORAGE_LOCAL_DIR: '/nope', SEED_PSQL: '/opt/x/psql', PG_RESTORE_BIN: '/opt/x/pg_restore' };
      const { ctx, ...steps } = buildSteps(env, { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'lrj-')), deps, ...opts });
      Object.assign(ctx, { sha: SHA, restoreList: '' });
      await steps['pg-restore'](ctx);
      return calls.find((a) => a.includes('--dbname'));
    };
    const at = (argv) => argv[argv.indexOf('--jobs') + 1];
    assert.equal(at(await run({})), '4');
    assert.equal(at(await run({ jobs: 8 })), '8');
    assert.equal(at(await run({ jobs: 32 })), '32');
    assert.ok(!(await run({ jobs: 8 })).includes('--single-transaction'), '--jobs and --single-transaction cannot be combined');
    assert.throws(() => buildSteps({ DB_SUPERUSER_URL: 'postgresql://postgres:pw@db.internal.test:5432/workflow_builder' }, { dir: '/x', jobs: 99 }), /jobs/);
  });

  describe('command line', () => {
    test('parseCli reads --jobs in both spellings, --rehearsal anywhere, and the sha', () => {
      assert.deepEqual(parseCli([SHA]), { cmd: 'restore', sha: SHA, rehearsal: false, jobs: undefined });
      assert.deepEqual(parseCli([SHA, '--jobs', '8']), { cmd: 'restore', sha: SHA, rehearsal: false, jobs: 8 });
      assert.deepEqual(parseCli(['--rehearsal', '--jobs=16', SHA]), { cmd: 'restore', sha: SHA, rehearsal: true, jobs: 16 });
      assert.deepEqual(parseCli(['preflight', SHA]), { cmd: 'preflight', sha: SHA, rehearsal: false, jobs: undefined });
    });

    test('parseCli refuses a bad, repeated or missing --jobs value and --jobs on preflight or smoke', () => {
      for (const bad of [['--jobs', '0'], ['--jobs', '33'], ['--jobs=abc'], ['--jobs='], ['--jobs'], ['--jobs', '--rehearsal'], ['--jobs', '4', '--jobs=5'], ['--jobs=4', '--jobs=4']]) {
        assert.throws(() => parseCli([SHA, ...bad]), /jobs/, bad.join(' '));
      }
      for (const cmd of ['preflight', 'smoke']) assert.throws(() => parseCli([cmd, SHA, '--jobs', '4']), /--jobs applies to the restore only/);
    });

    test('runCli exits 2 on a refusal, before anything runs', async () => {
      const err = console.error;
      const seen = [];
      console.error = (m) => seen.push(String(m));
      try {
        assert.equal(await runCli([SHA, '--jobs', '99'], {}), 2);
        assert.equal(await runCli(['preflight', SHA, '--jobs', '4'], {}), 2);
        assert.equal(await runCli(['smoke', SHA, '--jobs', '4'], {}), 2);
        assert.equal(await runCli([SHA, '--jobs', '--rehearsal'], {}), 2);
        assert.equal(await runCli([SHA, '--jobs', '4', '--jobs', '5'], {}), 2);
      } finally {
        console.error = err;
      }
      assert.equal(seen.length, 5);
    });

    const restoreEnv = (root) => ({
      DB_SUPERUSER_URL: 'postgresql://postgres:pw@db.internal.test:5432/workflow_builder', W1_FIRST_USER_EMAIL: 'admin@live.example.test', SEED_DEMO_PASSWORD_FILE: '/nope',
      LIVE_PLATFORM_URL: 'https://a.live.example.test', LIVE_MOCKS_URL: 'https://m.live.example.test', LIVE_BUILDER_URL: 'https://b.live.example.test', LIVE_OPS_URL: 'https://o.live.example.test',
      STORAGE_BACKEND: 'local', STORAGE_LOCAL_DIR: path.join(root, 'store'), SEED_PSQL: '/opt/x/psql', PG_RESTORE_BIN: '/opt/x/pg_restore',
    });
    const withDumpDir = async (fn) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrc-'));
      const prev = process.env.LIVE_RESTORE_DUMP_DIR;
      process.env.LIVE_RESTORE_DUMP_DIR = root;
      fs.mkdirSync(path.join(root, SHA));
      try {
        return await fn(root);
      } finally {
        if (prev === undefined) delete process.env.LIVE_RESTORE_DUMP_DIR;
        else process.env.LIVE_RESTORE_DUMP_DIR = prev;
        fs.rmSync(root, { recursive: true, force: true });
      }
    };
    const deps = { grantsCheck: async () => [], runPg: () => { throw new Error('must not run'); }, execFile: () => { throw new Error('must not run'); }, spawn: () => { throw new Error('must not run'); }, session: async () => { throw new Error('must not connect'); }, preflightDeps: { readFile: () => '', hasBin: () => true, gcsList: () => {}, writableDir: () => true, cliExists: () => true } };

    test('restore passes --jobs to buildSteps: a bad value stops it before any step', async () => {
      await withDumpDir(async (root) => {
        await assert.rejects(restore(SHA, restoreEnv(root), { deps, jobs: 99 }), /jobs/);
        assert.ok(!fs.existsSync(path.join(root, SHA, 'restore.json')), 'nothing ran, nothing was recorded');
      });
    });

    test('restore writes restore.json with stepMs for the steps that ran (a stop at verify; injected fakes, no database)', async () => {
      await withDumpDir(async (root) => {
        await assert.rejects(restore(SHA, restoreEnv(root), { deps, jobs: 8 }), /stopped at step verify/);
        const rec = JSON.parse(fs.readFileSync(path.join(root, SHA, 'restore.json'), 'utf8'));
        assert.equal(rec.ok, false);
        assert.equal(rec.failedStep, 'verify');
        assert.deepEqual(Object.keys(rec.stepMs), ['verify']);
        assert.ok(Number.isInteger(rec.stepMs.verify) && rec.stepMs.verify >= 0);
        assert.doesNotMatch(JSON.stringify(rec), /postgresql:|pw@|admin@live/);
      });
    });
  });

  test('stops before start when the restored fingerprint differs', async () => {
    const m = manifest();
    const calls = [];
    const step = (name, fn) => async (ctx) => { calls.push(name); if (fn) await fn(ctx); };
    const steps = Object.fromEntries(RESTORE_STEPS.map((n) => [n, step(n)]));
    steps.fingerprint = step('fingerprint', () => {
      const p = checkFingerprint({ lines: ['column public.x.a text'], manifest: m });
      if (p.length) throw new Error(p.join('; '));
    });
    const written = [];
    await assert.rejects(runRestore({ sha: SHA, world: 'demo', steps, writeResult: (r) => written.push(r) }), /fingerprint/);
    assert.deepEqual(calls, ['verify', 'nonseed-check', 'drop', 'bootstrap', 'roles', 'pg-restore', 'fingerprint']);
    for (const never of ['after-restore', 'box-scan', 'rewrap', 'files', 'marker']) assert.ok(!calls.includes(never), never);
    assert.equal(written.at(-1).ok, false);
    assert.equal(written.at(-1).failedStep, 'fingerprint');
  });

  test('checkFingerprint passes for the manifest fingerprint and names a difference', async () => {
    const { fingerprint } = await import('./schema-fingerprint.mjs');
    const lines = ['b', 'a'];
    const m = manifest({ schema: { fingerprint: fingerprint(lines), lineCount: 2 } });
    assert.deepEqual(checkFingerprint({ lines, manifest: m }), []);
    assert.match(checkFingerprint({ lines: ['a'], manifest: m }).join(' '), /fingerprint/);
    assert.match(checkFingerprint({ lines, manifest: manifest({ schema: { fingerprint: 'zz', lineCount: 2 } }) }).join(' '), /fingerprint/);
  });

  test('no destructive step starts before verify and the nonseed check pass', async () => {
    for (const failing of ['verify', 'nonseed-check']) {
      const calls = [];
      const steps = Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => { calls.push(n); if (n === failing) throw new Error('refused'); }]));
      await assert.rejects(runRestore({ sha: SHA, world: 'demo', steps }), new RegExp(`step ${failing}`));
      assert.deepEqual(calls, failing === 'verify' ? ['verify'] : ['verify', 'nonseed-check']);
    }
    // a missing step is a refusal before anything runs
    const calls = [];
    const steps = Object.fromEntries(RESTORE_STEPS.filter((n) => n !== 'marker').map((n) => [n, async () => { calls.push(n); }]));
    await assert.rejects(runRestore({ sha: SHA, world: 'demo', steps }), /marker/);
    assert.deepEqual(calls, []);
  });

  test('a finished restore writes restore.json with a time per step', async () => {
    let t = 1_000_000;
    const steps = Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => { t += 2000; }]));
    const written = [];
    const r = await runRestore({ sha: SHA, world: 'demo', steps, clock: () => t, writeResult: (x) => written.push(x) });
    assert.equal(written.length, 1);
    assert.deepEqual(Object.keys(r).sort(), ['finishedAt', 'ok', 'seconds', 'sha', 'startedAt', 'stepMs', 'steps', 'world']);
    assert.equal(r.sha, SHA);
    assert.equal(r.world, 'demo');
    assert.equal(r.seconds, 24);
    assert.deepEqual(Object.keys(r.steps), [...RESTORE_STEPS]);
    assert.ok(Object.values(r.steps).every((s) => s === 2));
  });

  test('URL_COLUMNS are valid, unique schema.table columns and cover the connector base url', () => {
    assert.ok(URL_COLUMNS.length > 0);
    const seen = new Set();
    for (const c of URL_COLUMNS) {
      assert.match(c.table, /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/);
      assert.match(c.column, /^[a-z_][a-z0-9_]*$/);
      assert.ok(c.json === undefined || c.json === true);
      const k = `${c.table}.${c.column}`;
      assert.ok(!seen.has(k), `duplicate ${k}`);
      seen.add(k);
    }
    assert.ok(URL_COLUMNS.some((c) => c.table === 'public.connectors' && c.column === 'base_url'));
    assert.ok(URL_COLUMNS.some((c) => c.table === 'public.inflow_connections' && c.column === 'config' && c.json));
  });

  test('after-restore leaves no box url', () => {
    const re = new RegExp(boxScanPattern(BOX));
    const fixture = [
      { table: 'public.connectors', column: 'base_url', value: `${BOX.mocks}/partner/api` },
      { table: 'public.inflow_connections', column: 'config', value: { baseUrl: BOX.mocks, tokenUrl: `${BOX.mocks}/oauth/token`, auth: 'oauth2_client_credentials' } },
      { table: 'public.invokers', column: 'config', value: { hooks: [{ url: `${BOX.platform}/v1/inflow/webhooks/abc` }, { back: `${BOX.builder}/x` }, { ops: `${BOX.ops}/y` }] } },
      { table: 'public.payment_requests', column: 'payment_url', value: `${BOX.platform}/pay/1` },
      { table: 'public.workspaces', column: 'settings', value: { note: 'no url here', n: 3 } },
    ];
    const hits = (rows) => rows.filter((r) => re.test(typeof r.value === 'string' ? r.value : JSON.stringify(r.value))).map((r) => ({ table: r.table, column: r.column, sample: String(JSON.stringify(r.value)).match(re)[0] }));
    assert.equal(boxValueProblems(hits(fixture)).length, 4, 'the fixture really holds box urls');
    const after = fixture.map((r) => ({ ...r, value: rewriteUrls(r.value, BOX, LIVE) }));
    assert.deepEqual(boxValueProblems(hits(after)), []);
    assert.equal(after[0].value, `${LIVE.mocks}/partner/api`);
    assert.equal(after[1].value.tokenUrl, `${LIVE.mocks}/oauth/token`);
    assert.equal(after[2].value.hooks[0].url, `${LIVE.platform}/v1/inflow/webhooks/abc`);
    assert.equal(after[4].value.n, 3);
    // a stack port that is not in the manifest is not rewritten, and the scan catches it
    const stray = { table: 'public.jobs', column: 'payload', value: { u: 'http://127.0.0.1:55999/x' } };
    const left = rewriteUrls(stray.value, BOX, LIVE);
    assert.equal(left.u, 'http://127.0.0.1:55999/x');
    assert.match(boxValueProblems(hits([{ ...stray, value: left }])).join('\n'), /public\.jobs\.payload/);
    // trailing slashes in the manifest do not matter
    assert.equal(rewriteUrls(`${BOX.mocks}/a`, { ...BOX, mocks: `${BOX.mocks}/` }, LIVE), `${LIVE.mocks}/a`);
  });

  test('rewriteUrls and the scan refuse bad live urls', () => {
    assert.throws(() => rewriteUrls('x', BOX, { ...LIVE, mocks: undefined }), /liveUrls\.mocks/);
    assert.throws(() => rewriteUrls('x', BOX, { ...LIVE, mocks: 'http://127.0.0.1:3004' }), /liveUrls\.mocks/);
    assert.throws(() => rewriteUrls('x', BOX, { ...LIVE, platform: 'not a url' }), /liveUrls\.platform/);
    assert.throws(() => rewriteUrls('x', { ...BOX, ops: undefined }, LIVE), /boxUrls\.ops/);
  });

  test('the box scan covers every text and jsonb column and prints a match, not the value', () => {
    assert.match(BOX_SCAN_SQL, /jsonb/);
    assert.match(BOX_SCAN_SQL, /text/);
    assert.match(BOX_SCAN_SQL, /\$1/);
    assert.match(BOX_SCAN_SQL, /substring\(/);
    const re = new RegExp(boxScanPattern(BOX));
    assert.ok(re.test('http://127.0.0.1:55703/x') && re.test('x 127.0.0.1:51234 y') && re.test('localhost:50001'));
    assert.ok(!re.test('https://api.live.example.test') && !re.test('127.0.0.1:3004'));
    const problems = boxValueProblems([{ table: 'public.connectors', column: 'base_url', sample: `${BOX.mocks}/${'z'.repeat(200)}` }]);
    assert.equal(problems.length, 1);
    assert.ok(problems[0].length < 200);
    assert.deepEqual(boxValueProblems([]), []);
  });

  test('the box scan widens to json, citext, name, arrays and domains over them, and says what is out of scope', () => {
    for (const t of ['text', 'varchar', 'bpchar', 'name', 'citext', 'json', 'jsonb', '_text', '_varchar', '_json', '_jsonb', '_citext']) {
      assert.ok(BOX_SCAN_SQL.includes(`'${t}'`), `type ${t}`);
    }
    assert.match(BOX_SCAN_SQL, /typtype = 'd'/);
    assert.match(BOX_SCAN_SQL, /typbasetype/);
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'live-restore.mjs'), 'utf8');
    assert.match(src, /enum labels[^]*bytea[^]*materialized views/);
  });

  test('urls are replaced longest first, in the JS mirror and in the SQL', () => {
    // platform's url is a prefix of mocks': replacing it first would turn the mocks url into <live platform>3
    const box = { platform: 'http://127.0.0.1:5570', mocks: 'http://127.0.0.1:55703', builder: 'http://127.0.0.1:55701', ops: 'http://127.0.0.1:55702' };
    assert.equal(rewriteUrls('http://127.0.0.1:55703/a http://127.0.0.1:5570/b', box, LIVE), `${LIVE.mocks}/a ${LIVE.platform}/b`);
    assert.deepEqual(rewriteUrls({ u: 'http://127.0.0.1:55703' }, box, LIVE), { u: LIVE.mocks });
    const sql = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../seed/live-after-restore.sql'), 'utf8');
    assert.match(sql, /order by length\(rtrim\(box\[g\], '\/'\)\) desc/);
  });

  test('the private hash is moved into a setting inside a DO block: no select returns it to stdout', () => {
    const sql = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../seed/live-after-restore.sql'), 'utf8');
    assert.doesNotMatch(sql, /^\s*select\b[^;]*wb_pw/im);
    assert.match(sql, /do \$\$ begin perform set_config\('wb\.pwhash', \(select h from wb_pw\), true\); end \$\$;/);
  });

  test('the demo platform owner is deleted with the last-owner trigger off, and the trigger is back on in the same transaction', () => {
    const sql = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../seed/live-after-restore.sql'), 'utf8');
    const off = sql.search(/alter table public\.platform_members disable trigger keep_last_platform_owner/i);
    const del = sql.search(/delete from public\.platform_members where user_id = any \(staff\)/i);
    const on = sql.search(/alter table public\.platform_members enable trigger keep_last_platform_owner/i);
    assert.ok(off >= 0 && off < del && del < on, `trigger off ${off}, delete ${del}, trigger on ${on}`);
  });

  // GATED: a scratch database the login can create a schema in. A table with no match must not break the scan (query_to_xml of no row is an empty document).
  const scanUrl = process.env.BOX_SCAN_TEST_URL;
  test('the box scan runs on tables with and without a match and names only the matching column', { skip: scanUrl ? false : 'set BOX_SCAN_TEST_URL to a scratch database' }, async () => {
    const pg = (await import('pg')).default;
    const c = new pg.Client({ connectionString: scanUrl });
    await c.connect();
    try {
      await c.query('drop schema if exists tmp_boxscan_test cascade');
      await c.query("create schema tmp_boxscan_test; create table tmp_boxscan_test.hit (t text); create table tmp_boxscan_test.clean (t text, j jsonb); insert into tmp_boxscan_test.hit values ('see http://127.0.0.1:55703/x'); insert into tmp_boxscan_test.clean values ('fine', '{\"u\":\"https://a.live.example.test\"}')");
      const rows = (await c.query(BOX_SCAN_SQL, [boxScanPattern(BOX), false])).rows.filter((r) => r.table.startsWith('tmp_boxscan_test.'));
      assert.deepEqual(rows.map((r) => `${r.table}.${r.column}`), ['tmp_boxscan_test.hit.t']);
      assert.equal(rows[0].sample, 'http://127.0.0.1:55703');
    } finally {
      await c.query('drop schema if exists tmp_boxscan_test cascade').catch(() => {});
      await c.end();
    }
  });

  test('after-restore makes ready reports due now, so the scheduler refreshes the unpopulated views right after start', () => {
    const sql = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../seed/live-after-restore.sql'), 'utf8');
    assert.match(sql, /update public\.reports set next_refresh_at = now\(\) where status = 'ready' and deleted_at is null and live_definition is not null;/);
  });

  test('the rewrap output is parsed, and only a proven rewrap passes', () => {
    const ok = parseRewrapOutput('workspaces=3 rewrapped=2 alreadyTarget=1 failed=0\n');
    assert.deepEqual(ok, { dryRun: false, workspaces: 3, rewrapped: 2, alreadyTarget: 1, failed: 0 });
    assert.deepEqual(rewrapProblems(ok), []);
    assert.deepEqual(rewrapProblems(parseRewrapOutput('workspaces=1 rewrapped=0 alreadyTarget=1 failed=0')), []);
    assert.match(rewrapProblems(parseRewrapOutput('workspaces=0 rewrapped=0 alreadyTarget=0 failed=0')).join(), /no workspace/);
    assert.match(rewrapProblems(parseRewrapOutput('workspaces=2 rewrapped=0 alreadyTarget=0 failed=0')).join(), /no DEK/);
    assert.match(rewrapProblems(parseRewrapOutput('workspaces=2 rewrapped=1 alreadyTarget=0 failed=1')).join(), /failed/);
    assert.match(rewrapProblems(parseRewrapOutput('dry run: workspaces=2 rewrapped=2 alreadyTarget=0 failed=0')).join(), /dry run/);
    for (const bad of ['', 'ok', 'workspaces=1 rewrapped=1 alreadyTarget=0', 'workspaces=1 rewrapped=1 alreadyTarget=0 failed=0\nworkspaces=1 rewrapped=1 alreadyTarget=0 failed=0']) {
      assert.throws(() => parseRewrapOutput(bad), (e) => e instanceof StepFailure && e.cls === 'rewrap-output');
    }
  });

  describe('verify-time preflights', () => {
    const target = { host: 'db.internal.test', port: '5432', db: 'workflow_builder' };
    const serverEnv = [
      '# server', 'DATABASE_URL=postgresql://svc:pw@db.internal.test:5432/workflow_builder',
      'DATABASE_URL_DIRECT="postgresql://own:pw@db.internal.test:5432/workflow_builder"', 'SECRETS_KEK=gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k',
    ].join('\n');
    const env = { LIVE_RESTORE_SERVER_STOPPED: 'yes', STORAGE_BACKEND: 'gcs', GCS_BUCKET_TABLE_FILES: 'tbl', GCS_BUCKET_INFLOW_IMPORTS: 'imp' };
    const fakes = (over = {}) => {
      const calls = [];
      return {
        calls,
        readFile: (f) => { calls.push(['read', f]); if (over.readFile) return over.readFile(f); return serverEnv; },
        hasBin: (b) => { calls.push(['bin', b]); return !(over.missing ?? []).includes(b); },
        gcsList: (b) => { calls.push(['ls', b]); if ((over.badBucket ?? []).includes(b)) throw new Error('403'); },
        writableDir: (d) => { calls.push(['writable', d]); return over.writable ?? true; },
      };
    };
    const run = (e = env, f = fakes(), t = target) => preflightProblems({ env: e, target: t, serverEnvFile: '/srv/apps/server/.env', deps: f });

    test('passes when everything is in place, listing both buckets and checking the binaries', () => {
      const f = fakes();
      assert.deepEqual(run(env, f), []);
      assert.deepEqual(f.calls.filter((c) => c[0] === 'ls').map((c) => c[1]), ['tbl', 'imp']);
      assert.ok(['gcloud', 'pg_restore', 'psql'].every((b) => f.calls.some((c) => c[0] === 'bin' && c[1] === b)));
    });

    test('a backslash in a server env value is refused: systemd would read it as an escape, parseDotenv does not', () => {
      const f = fakes({ readFile: () => `${serverEnv}\nSECRETS_X=a\\nb` });
      assert.match(run(env, f).join(), /backslash in SECRETS_X/);
      assert.ok(!/backslash/.test(run(env, fakes()).join()));
    });

    test('requires the server to be stopped explicitly', () => {
      assert.match(run({ ...env, LIVE_RESTORE_SERVER_STOPPED: 'true' }).join(), /SERVER_STOPPED=yes/);
      assert.match(run({ ...env, LIVE_RESTORE_SERVER_STOPPED: undefined }).join(), /SERVER_STOPPED=yes/);
    });

    test('a server .env that is missing, or points at another database, is a problem that prints no credential', () => {
      assert.match(run(env, fakes({ readFile: () => { throw new Error('ENOENT'); } })).join(), /server env file .* is missing/);
      const other = serverEnv.replace(/workflow_builder/g, 'other_db');
      const p = run(env, fakes({ readFile: () => other })).join();
      assert.match(p, /DATABASE_URL_DIRECT is not the same database/);
      assert.match(p, /DATABASE_URL is not the same database/);
      assert.doesNotMatch(p, /pw|own|svc|other_db/);
      assert.match(run(env, fakes({ readFile: () => serverEnv.replace(':5432/', ':5433/') })).join(), /not the same database/);
      assert.match(run(env, fakes({ readFile: () => serverEnv.replace('db.internal.test', 'elsewhere.test') })).join(), /not the same database/);
      // REWRAP_DATABASE_URL, when set, is still checked (the restore no longer needs it)
      assert.match(run(env, fakes({ readFile: () => `${serverEnv}\nREWRAP_DATABASE_URL=postgresql://x@elsewhere.test:5432/workflow_builder` })).join(), /REWRAP_DATABASE_URL is not the same/);
    });

    test('needs DATABASE_URL (wb_service) but no owner credential: DATABASE_URL_DIRECT and REWRAP_DATABASE_URL are optional', () => {
      const noOwner = serverEnv.replace(/DATABASE_URL_DIRECT=.*\n/, '');
      assert.ok(!noOwner.includes('DIRECT'));
      assert.deepEqual(run(env, fakes({ readFile: () => noOwner })), []);
      const noUrl = noOwner.replace(/DATABASE_URL=.*\n/, '');
      assert.match(run(env, fakes({ readFile: () => noUrl })).join(), /no DATABASE_URL/);
    });

    test('an unquoted & in a url does not break the literal parse', () => {
      const amp = serverEnv.replace('workflow_builder\n', 'workflow_builder?sslmode=verify-ca&sslrootcert=/ca.pem\n');
      assert.equal(parseDotenv(amp).DATABASE_URL, 'postgresql://svc:pw@db.internal.test:5432/workflow_builder?sslmode=verify-ca&sslrootcert=/ca.pem');
      assert.deepEqual(run(env, fakes({ readFile: () => amp })), []);
    });

    test('missing binaries and unlistable buckets are problems', () => {
      const p = run(env, fakes({ missing: ['gcloud', 'pg_restore'], badBucket: ['imp'] })).join();
      assert.match(p, /gcloud is not installed/);
      assert.match(p, /pg_restore is not installed/);
      assert.doesNotMatch(p, /psql is not/);
      assert.match(run(env, fakes({ badBucket: ['tbl'] })).join(), /GCS_BUCKET_TABLE_FILES bucket/);
      assert.match(run({ ...env, PG_RESTORE_BIN: '/opt/pg/pg_restore', SEED_PSQL: '/opt/pg/psql' }, fakes({ missing: ['/opt/pg/psql'] })).join(), /psql is not installed/);
    });

    test('with local storage the directory must be writable and gcloud is not needed', () => {
      const local = { LIVE_RESTORE_SERVER_STOPPED: 'yes', STORAGE_BACKEND: 'local', STORAGE_LOCAL_DIR: '/var/store' };
      const f = fakes({ missing: ['gcloud'] });
      assert.deepEqual(run(local, f), []);
      assert.ok(f.calls.some((c) => c[0] === 'writable' && c[1] === '/var/store'));
      assert.match(run(local, fakes({ writable: false })).join(), /STORAGE_LOCAL_DIR is not writable/);
    });

    test('SECRETS_KEK must be present and not the dev key', () => {
      const noKek = serverEnv.replace(/SECRETS_KEK=.*/, '');
      assert.match(run(env, fakes({ readFile: () => noKek })).join(), /SECRETS_KEK is not set/);
      assert.match(run(env, fakes({ readFile: () => `${noKek}\nSECRETS_KEK=nonsense` })).join(), /neither "local" nor a gcp-kms/);
      const devHex = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../apps/server/src/common/secrets/local-key.ts'), 'utf8').match(/DEV_LOCAL_KEK_HEX = '([0-9a-f]+)'/)[1];
      assert.match(run(env, fakes({ readFile: () => `${noKek}\nSECRETS_KEK=local\nSECRETS_LOCAL_KEK=${devHex.toUpperCase()}` })).join(), /public dev key/);
      assert.match(run(env, fakes({ readFile: (f) => (f.endsWith('.env') ? `${noKek}\nSECRETS_KEK=local\nSECRETS_LOCAL_KEK_FILE=/k` : devHex) })).join(), /public dev key/);
      assert.deepEqual(run(env, fakes({ readFile: () => `${noKek}\nSECRETS_KEK=local\nSECRETS_LOCAL_KEK=${'ab'.repeat(32)}` })), []);
      assert.deepEqual(run({ ...env, SECRETS_KEK: 'gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k' }, fakes({ readFile: () => noKek })), []);
    });

    test('parseDotenv: CRLF, a BOM, export and quotes, & in a value, a trailing # comment only outside quotes', () => {
      const text = '\uFEFF# c\r\nA=1\r\nexport B="two words" # tail\r\nC=\'x#y\'\r\nD=postgresql://u:p@h:5432/d?a=1&b=2\r\nE=val # comment\r\nF=no#space\r\nG="a # b"\r\nH=\r\n';
      assert.deepEqual(parseDotenv(text), { A: '1', B: 'two words', C: 'x#y', D: 'postgresql://u:p@h:5432/d?a=1&b=2', E: 'val', F: 'no#space', G: 'a # b', H: '' });
    });

    test('parseDotenv reads pairs and ignores comments', () => {
      assert.deepEqual(parseDotenv('# c\nA=1\nexport B="two"\n\n  C = \'3\'  \n#D=4'), { A: '1', B: 'two', C: '3' });
    });
  });

  test('restore.json and the thrown error carry the step and a fixed class, not the message', async () => {
    const written = [];
    const logs = [];
    const steps = Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => { if (n === 'pg-restore') throw new Error('postgresql://u:hunter2@h/db failed'); }]));
    await assert.rejects(runRestore({ sha: SHA, world: 'demo', steps, writeResult: (x) => written.push(x), log: (l) => logs.push(l) }), (e) => {
      assert.equal(e.message, 'live-restore: stopped at step pg-restore (error)');
      return true;
    });
    assert.equal(written.at(-1).error, 'error');
    assert.doesNotMatch(JSON.stringify(written) + logs.join('\n'), /hunter2/);
    steps['pg-restore'] = async () => { throw new StepFailure('tool-failed', 'pg_restore exited 1'); };
    await assert.rejects(runRestore({ sha: SHA, world: 'demo', steps, writeResult: (x) => written.push(x), log: (l) => logs.push(l) }), /\(tool-failed\)/);
    assert.equal(written.at(-1).error, 'tool-failed');
    assert.ok(logs.some((l) => /pg_restore exited 1/.test(l)), 'the operator detail is logged');
  });

  test('restored.json is written before the run is declared ok, and a failed write fails the run', async () => {
    const order = [];
    const steps = Object.fromEntries(RESTORE_STEPS.map((n) => [n, async () => {}]));
    await runRestore({ sha: SHA, world: 'demo', steps, beforeOk: async () => order.push('restored'), writeResult: (x) => order.push(x.ok ? 'ok' : 'fail') });
    assert.deepEqual(order, ['restored', 'ok']);
    const w = [];
    await assert.rejects(runRestore({ sha: SHA, world: 'demo', steps, beforeOk: async () => { throw new Error('disk full'); }, writeResult: (x) => w.push(x) }), /record/);
    assert.equal(w.length, 1);
    assert.equal(w[0].ok, false);
    assert.equal(w[0].failedStep, 'record');
  });

  test('after-restore stdin carries the hash as COPY data only, never in the text of a statement (a statement log cannot hold it)', () => {
    const input = afterRestoreInput(NEW_HASH);
    const lines = input.split('\n');
    assert.equal(lines.filter((l) => l.includes(NEW_HASH)).length, 1, 'the hash appears on exactly one line');
    const at = lines.findIndex((l) => l.includes(NEW_HASH));
    assert.equal(lines[at], NEW_HASH, 'a bare data line');
    assert.match(lines[at - 1], /^copy wb_pw from stdin;$/i);
    assert.equal(lines[at + 1], '\\.');
    assert.doesNotMatch(input, /\\set wb_pwhash/);
    // the role is set before the temp table is created, and the table drops with the transaction
    const order = ['set local role wb_owner;', 'create temp table wb_pw', 'copy wb_pw from stdin;', NEW_HASH, '\\.'].map((m) => lines.findIndex((l) => l.includes(m)));
    assert.ok(order.every((i) => i >= 0), `every statement is present: ${order}`);
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'role, temp table, copy, data, end marker run in this order');
    assert.match(input, /create temp table wb_pw \(h text\) on commit drop;/);
    // the best-effort switch-off stays, before the data, and warns instead of failing
    const off = lines.findIndex((l) => l.includes("'log_statement'"));
    assert.ok(off >= 0 && off < at, 'the logging switch-off comes before the data');
    assert.match(input, /exception when insufficient_privilege/);
    assert.match(input, /statement text never holds the hash/);
    assert.throws(() => afterRestoreInput(DEV_PASSWORD_HASH), /public dev password/);
  });

  test('the sql artifacts are structurally sound and refer to the baseline schema', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const baseline = fs.readFileSync(path.join(here, '../../db/migrations/0001_init.sql'), 'utf8');
    const body = (qualified) => {
      const m = new RegExp(`^CREATE TABLE ${qualified.replace('.', '\\.')} \\(\n([^]*?)\n\\);`, 'm').exec(baseline);
      assert.ok(m, `${qualified} is created in 0001_init.sql`);
      return m[1];
    };
    const colType = (qualified, column) => {
      const m = new RegExp(`^\\s+"?${column}"? ([^\\s,]+)`, 'm').exec(body(qualified));
      assert.ok(m, `${qualified}.${column} exists in 0001_init.sql`);
      return m[1];
    };
    for (const c of URL_COLUMNS) {
      const type = colType(c.table, c.column);
      assert.match(type, c.json ? /^jsonb?$/ : /^text$/, `${c.table}.${c.column} is ${type}`);
    }
    const after = fs.readFileSync(path.join(here, '../seed/live-after-restore.sql'), 'utf8');
    const nonseed = fs.readFileSync(path.join(here, '../seed/live-nonseed.sql'), 'utf8');
    // every schema.table named in the sql files exists in the baseline, and so do the columns they use
    for (const [sql, tables] of [[after, ['public.platform_members', 'identity.users', 'identity.accounts']], [nonseed, ['identity.users', 'public.row_history', 'public.workspaces']]]) {
      for (const tbl of tables) assert.ok(sql.includes(tbl), `${tbl} is used`);
      for (const m of sql.matchAll(/\b(public|identity)\.([a-z_]+)\b/g)) body(`${m[1]}.${m[2]}`);
    }
    for (const [tbl, col] of [['public.platform_members', 'user_id'], ['identity.users', 'email'], ['identity.users', 'created_at'], ['identity.accounts', 'provider_id'], ['identity.accounts', 'password'], ['public.row_history', 'created_at'], ['public.workspaces', 'created_at']]) colType(tbl, col);
    // balanced: transaction statements (the after-restore file is run with psql -1, so it has none of its own), dollar quotes, parentheses, quotes
    for (const [name, sql] of [['after-restore', after], ['nonseed', nonseed], ['box-scan', BOX_SCAN_SQL]]) {
      const code = sql.replace(/--.*$/gm, '');
      assert.equal((code.match(/^\s*(begin|start transaction)\s*;/gim) ?? []).length, (code.match(/^\s*(commit|end)\s*;/gim) ?? []).length, `${name}: begin/commit`);
      assert.equal((code.match(/\$\$/g) ?? []).length % 2, 0, `${name}: $$`);
      assert.equal((code.match(/\(/g) ?? []).length, (code.match(/\)/g) ?? []).length, `${name}: parentheses`);
      assert.equal((code.replace(/'(?:[^']|'')*'/g, '').match(/'/g) ?? []).length, 0, `${name}: quotes`);
    }
    assert.match(after, /^do \$\$ begin perform set_config\('wb\.pwhash', \(select h from wb_pw\), true\); end \$\$;/m);
    assert.doesNotMatch(after.replace(/--.*$/gm, ''), /:'wb_pwhash'/, 'the hash is read from the temp table, never interpolated into a statement');
    assert.match(after.replace(/--.*$/gm, ''), /\bend \$\$;\s*$/);
    assert.match(nonseed.replace(/--.*$/gm, '').trim(), /;$/);
    assert.match(BOX_SCAN_SQL, /\$1/);
    assert.match(BOX_SCAN_SQL, /\$2::boolean/);
  });

  test('no demo account keeps the dev password hash', () => {
    const base = { boxUrls: BOX, liveUrls: LIVE };
    assert.throws(() => afterRestoreVars(base), /wb_pwhash/);
    assert.throws(() => afterRestoreVars({ ...base, pwHash: DEV_PASSWORD_HASH }), /public dev password/);
    assert.throws(() => afterRestoreVars({ ...base, pwHash: 'nonsense' }), /Better Auth hash/);
    assert.throws(() => pwHashLine(DEV_PASSWORD_HASH), /public dev password/);
    const vars = afterRestoreVars({ ...base, pwHash: NEW_HASH });
    assert.equal('admin_email' in vars, false, 'the admin is not in the dump and not needed here (steps 8 and 9)');
    assert.deepEqual(JSON.parse(vars.box_urls), [BOX.platform, BOX.mocks, BOX.builder, BOX.ops]);
    assert.deepEqual(JSON.parse(vars.live_urls), [LIVE.platform, LIVE.mocks, LIVE.builder, LIVE.ops]);
    assert.deepEqual(JSON.parse(vars.url_columns), URL_COLUMNS);
    assert.ok(!JSON.stringify(vars).includes(NEW_HASH), 'the hash goes on stdin, never into -v');
    assert.equal(pwHashLine(NEW_HASH), `\\set wb_pwhash '${NEW_HASH}'\n`);
    const sql = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../seed/live-after-restore.sql'), 'utf8');
    assert.match(sql, /17171717-1717-1717-1717-171717171717/);
    assert.match(sql, /d040f13f1985af651c8e5ec2bf670e9d/);
    assert.match(sql, /still has the public password/);
    // F2: the staff delete is unconditional, and the header says what must follow
    assert.doesNotMatch(sql, /admin_email/);
    assert.match(sql, /delete from public\.platform_members where user_id = any \(staff\);/);
    assert.match(sql.split('do $$')[0], /steps 8 and 9/);
    assert.match(STEPS_8_9_NOTICE, /steps 8 and 9/);
  });

  test('files go to the bucket named by the live env', () => {
    const entries = ['./', './table-files/', './table-files/ws1/a.png', './inflow-imports/ws1/i.csv'];
    const gcs = { STORAGE_BACKEND: 'gcs', GCS_BUCKET_TABLE_FILES: 'example-tbl-bucket', GCS_BUCKET_INFLOW_IMPORTS: 'example-imp-bucket' };
    assert.deepEqual(filesPlan(entries, gcs), [
      { from: 'table-files/ws1/a.png', to: 'gs://example-tbl-bucket/ws1/a.png' },
      { from: 'inflow-imports/ws1/i.csv', to: 'gs://example-imp-bucket/ws1/i.csv' },
    ]);
    assert.deepEqual(filesPlan(['table-files/ws1/a.png'], { STORAGE_BACKEND: 'local', STORAGE_LOCAL_DIR: '/var/store' }), [{ from: 'table-files/ws1/a.png', to: '/var/store/table-files/ws1/a.png' }]);
    assert.throws(() => filesPlan(entries, { STORAGE_BACKEND: 'gcs', GCS_BUCKET_TABLE_FILES: 'example-tbl-bucket' }), /GCS_BUCKET_INFLOW_IMPORTS/);
    assert.throws(() => filesPlan(entries, { STORAGE_BACKEND: 'local' }), /STORAGE_LOCAL_DIR/);
    assert.throws(() => filesPlan(entries, {}), /STORAGE_BACKEND/);
  });

  test('unknown storage bucket in files.tar is refused', () => {
    const env = { STORAGE_BACKEND: 'gcs', GCS_BUCKET_TABLE_FILES: 'a', GCS_BUCKET_INFLOW_IMPORTS: 'b' };
    assert.throws(() => filesPlan(['mystery/ws1/x'], env), /unknown storage bucket mystery/);
    assert.throws(() => filesPlan(['loose-file'], env), /unknown storage bucket/);
    assert.throws(() => filesPlan(['table-files/../../etc/passwd'], env), /unsafe/);
    assert.throws(() => filesPlan(['/abs/x'], env), /unsafe|unknown/);
  });

  test('directory entries of files.tar are validated like files', () => {
    const env = { STORAGE_BACKEND: 'gcs', GCS_BUCKET_TABLE_FILES: 'a', GCS_BUCKET_INFLOW_IMPORTS: 'b' };
    assert.throws(() => filesPlan(['table-files/../../etc/'], env), /unsafe/);
    assert.throws(() => filesPlan(['/etc/'], env), /unsafe/);
    assert.throws(() => filesPlan(['mystery/'], env), /unknown storage bucket mystery/);
    assert.throws(() => filesPlan(['table-files//x/'], env), /unsafe/);
    assert.deepEqual(filesPlan(['./', 'table-files/', 'table-files/ws/', 'inflow-imports/'], env), []);
  });

  test('marker: demo world needs demoSeed complete', () => {
    assert.deepEqual(markerProblems({ world: 'demo', settings: { demoSeed: 'complete' } }), []);
    assert.match(markerProblems({ world: 'demo', settings: { demoSeed: 'running' } }).join(), /demoSeed/);
    assert.match(markerProblems({ world: 'demo', settings: {} }).join(), /demoSeed/);
    assert.match(markerProblems({ world: 'demo', settings: { sampleOpsSeed: 'complete' } }).join(), /demoSeed/);
    assert.deepEqual(markerProblems({ world: 'sample-ops', settings: { sampleOpsSeed: 'complete' } }), []);
    assert.match(markerProblems({ world: 'sample-ops', settings: { demoSeed: 'complete' } }).join(), /sampleOpsSeed/);
    assert.match(markerProblems({ world: 'nope', settings: {} }).join(), /world/);
  });

  test('system accounts: every workspace must have @external', () => {
    assert.deepEqual(systemAccountProblems({ missing: [] }), []);
    assert.match(systemAccountProblems({ missing: ['acme', 'globex-test'] }).join(), /@external.*acme, globex-test/);
    assert.equal(systemAccountProblems({ missing: ['acme'] }).length, 1);
  });

  test('the marker step asks as wb_owner and passes when no workspace lacks @external; it fails naming one that does', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-marker-'));
    const env = {
      DB_SUPERUSER_URL: 'postgresql://postgres:pw@db.internal.test:5432/workflow_builder', W1_FIRST_USER_EMAIL: 'admin@live.example.test', SEED_DEMO_PASSWORD_FILE: '/nope',
      LIVE_PLATFORM_URL: 'https://a.live.example.test', LIVE_MOCKS_URL: 'https://m.live.example.test', LIVE_BUILDER_URL: 'https://b.live.example.test', LIVE_OPS_URL: 'https://o.live.example.test',
      STORAGE_BACKEND: 'local', STORAGE_LOCAL_DIR: path.join(dir, 'store'), SEED_PSQL: '/opt/x/psql', PG_RESTORE_BIN: '/opt/x/pg_restore',
    };
    const run = async (missing) => {
      const seen = [];
      const deps = {
        session: async (_url, fn, opts) =>
          fn({
            query: async (q) => {
              seen.push({ q, roles: opts?.roles });
              if (/settings from public\.workspaces/.test(q)) return { rows: [{ settings: { demoSeed: 'complete' } }], rowCount: 1 };
              if (/@external/.test(q)) return { rows: missing.map((slug) => ({ slug })), rowCount: missing.length };
              throw new Error(`unexpected sql ${q}`);
            },
          }),
      };
      const { ctx, ...steps } = buildSteps(env, { dir, deps });
      ctx.manifest = { world: 'demo' };
      await steps.marker(ctx);
      return seen;
    };
    try {
      const seen = await run([]);
      assert.equal(seen.length, 2);
      assert.deepEqual(seen[1].roles, ['wb_owner']);
      await assert.rejects(run(['ws-without']), (e) => e.cls === 'marker' && /@external: ws-without/.test(e.detail ?? e.message));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('no live host, zone, project, bucket or domain literal appears in the sources', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const terms = termRe(loadTerms(path.join(here, '../..')));
    for (const f of ['live-restore.mjs', '../seed/live-restore.mjs', '../seed/live-smoke.mjs', '../seed/live-after-restore.sql', '../seed/live-nonseed.sql']) {
      const src = fs.readFileSync(path.join(here, f), 'utf8');
      assert.doesNotMatch(src, /asia-|europe-|us-central|us-east|us-west|\.co\.in/i, f);
      if (terms) assert.doesNotMatch(src, terms, f);
    }
  });
});

describe('[platform] rehearsal guard', () => {
  const live = ['DATABASE_URL=postgresql://u:p@10.9.8.7:5432/workflow_builder', 'PUBLIC_URL="https://api.live.example.test/x"', 'DB_HOST=Sql.live.example.test', '# OLD=https://old.live.example.test'].join('\n');
  const scratch = { host: '127.0.0.1', port: '57722' };

  test('refuses a target host listed in the env file, whatever the case, as a URL host or a *_HOST value', () => {
    assert.deepEqual(rehearsalProblems({ target: scratch, envFileText: live, env: { STORAGE_LOCAL_DIR: '/x' } }), []);
    for (const host of ['10.9.8.7', 'api.live.example.test', 'SQL.live.example.test']) {
      const p = rehearsalProblems({ target: { host, port: '5432' }, envFileText: live, env: { STORAGE_LOCAL_DIR: '/x' } });
      assert.equal(p.length, 1);
      assert.match(p[0], /listed in the env file/);
      assert.ok(!p[0].includes(host), 'the host value stays out of the message');
    }
  });

  test('refuses when the env file is unreadable or lists no host (it could not prove anything), and without a local storage dir', () => {
    assert.match(rehearsalProblems({ target: scratch, envFileText: null, env: { STORAGE_LOCAL_DIR: '/x' } })[0], /LIVE_ENV_FILE/);
    assert.match(rehearsalProblems({ target: scratch, envFileText: 'A=1\n', env: { STORAGE_LOCAL_DIR: '/x' } })[0], /no host/);
    assert.match(rehearsalProblems({ target: scratch, envFileText: live, env: {} })[0], /STORAGE_LOCAL_DIR/);
  });
});
