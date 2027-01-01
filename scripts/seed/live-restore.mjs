#!/usr/bin/env node
// Live restore CLI (CLEAN2 Task 3): restores a release dump (scripts/seed/live-dump.mjs) into the Cloud SQL database, applies the live-only
// transforms and checks the result. Run on the VM from the release checkout, with the server STOPPED:
//   node scripts/seed/live-restore.mjs <sha>          the twelve RESTORE_STEPS (scripts/lib/live-restore.mjs), then restored.json
//   node scripts/seed/live-restore.mjs <sha> --rehearsal   on a SCRATCH database only: refuses a target host listed in the env file LIVE_ENV_FILE, copies the files to STORAGE_LOCAL_DIR (no GCS)
//   node scripts/seed/live-restore.mjs preflight <sha>   READ-ONLY: every check `verify` makes, while the server is still up; changes nothing, writes nothing
//   node scripts/seed/live-restore.mjs smoke <sha>    after the server is back: health, demo sign-in, row counts
// Nothing destructive starts before `verify` (sha, sha256s, manifest, env, preflights of everything that could otherwise fail only after the wipe,
// built rewrap CLI, private password hash) and `nonseed-check` (LIVE_RESTORE_CONFIRM_NONSEED equals <sha first 8>:<total>) have passed. Exit 0 ok, 1 a step failed (restore.json names it), 2 usage or a
// missing environment value (nothing was run).
//
// Environment (values come from the VM, never from this file):
//   DB_SUPERUSER_URL            the `postgres` login of the target, ending in /<database>; split by pg-env.sh
//   W1_FIRST_USER_EMAIL         the live admin
//   SEED_DEMO_PASSWORD_FILE     the private demo password (mode 0400); only its hash reaches psql, on stdin
//   LIVE_PLATFORM_URL, LIVE_MOCKS_URL, LIVE_BUILDER_URL, LIVE_OPS_URL    the live urls that replace the box urls
//   STORAGE_BACKEND (gcs|local), GCS_BUCKET_TABLE_FILES, GCS_BUCKET_INFLOW_IMPORTS, STORAGE_LOCAL_DIR
//   LIVE_RESTORE_CONFIRM_NONSEED   <first 8 hex of the release sha>:<the total the non-seed check reports> (also :0)
//   LIVE_RESTORE_SERVER_STOPPED    must be `yes`: the server and its workers are stopped
//   SECRETS_KEK (+ SECRETS_LOCAL_KEK[_FILE])   from the server .env or here: the live key, not the dev key
//   PG_RESTORE_BIN, SEED_PSQL      optional binaries
//   LIVE_RESTORE_ALLOWED_HOST      optional: when set, the host of DB_SUPERUSER_URL must equal it (a guard against a stale or wrong URL)
// The dump holds neither the live admin nor the platform owner: fresh-seed-1 steps 8 and 9 follow the server start (STEPS_8_9_NOTICE).
//   LIVE_RESTORE_DUMP_DIR       where the shipped dumps are (default /srv/wb/dumps); restore.json and restored.json go there
//   LIVE_RESTORE_SERVER_ENV_FILE  the server's env file (explicit path). Parsed line by line, never sourced; its values become the rewrap CLI's process env only. Nothing is copied.
//   smoke only: LIVE_SMOKE_DEMO_EMAIL
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  BOX_SCAN_SQL, NONSEED_SQL, RESTORE_STEPS, STEPS_8_9_NOTICE, StepFailure, afterRestoreInput, afterRestoreVars, boxScanPattern, checkFingerprint, filesPlan,
  markerProblems, nonSeedProblems, parseDotenv, parseJobs, parseRewrapOutput, pgRestoreLiveArgs, preflightProblems, pwHashLine, systemAccountProblems, rehearsalProblems, restoreListFilter, restoredAtProblems,
  liveUrlsProblem, rewrapProblems, runRestore, verifyRelease,
} from '../lib/live-restore.mjs';
import { FINGERPRINT_SQL, fingerprint } from '../lib/schema-fingerprint.mjs';
import { refreshReportViewsIn, UNPOPULATED_REPORT_VIEWS_SQL } from '../lib/report-views.mjs';
import { readManifest } from '../lib/snapshot-cache.mjs';
import { createRolesSql, workspaceRolesIn } from '../lib/snapshot-restore.mjs';
import { smoke } from './live-smoke.mjs';

/** The workspaces that have no system account @external (a snapshot older than the workspace trigger has none). */
const SQL_MISSING_EXTERNAL =
  "select w.slug from public.workspaces w where not exists (select 1 from public.ledger_accounts a where a.workspace_id = w.id and a.key = '@external' and a.system) order by w.slug";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const dumpRoot = () => process.env.LIVE_RESTORE_DUMP_DIR || '/srv/wb/dumps';
const SHA = /^[0-9a-f]{40}$/;

/** A refusal before anything destructive ran: its message is operator text without values. */
class Refusal extends StepFailure {
  constructor(message) {
    super('refused', message);
    this.message = message;
  }
}

// ---- plumbing --------------------------------------------------------------------------------------------------------------

/** Temporary grants that a revoke could not take back during this run (fixed texts, no values): the run fails at its end and restore.json lists them. */
const leftovers = [];
export const leftoverGrants = () => [...leftovers];
export const resetLeftovers = () => { leftovers.length = 0; };
const noteLeftover = (text) => { if (!leftovers.includes(text)) leftovers.push(text); };

const withDb = (url, db) => { const u = new URL(url); u.pathname = `/${encodeURIComponent(db)}`; return u.toString(); };

/**
 * Runs `argv` with the login's password split off into PGPASSWORD (pg-env.sh) and, when `owner`, with SET on wb_owner granted for the run
 * and revoked by pg-owner.sh's EXIT trap. `@PGURL@` in an argument becomes the password-less connection string. stdin passes through.
 */
export function runPg({ url, owner = false, argv, input, env = process.env, maxBuffer = 1 << 28 }) {
  const script = [
    'set -euo pipefail',
    'here=$1; owner=$2; shift 2',
    'PSQL="${SEED_PSQL:-psql}"',
    '. "$here/pg-env.sh"',
    'if [ "$owner" = 1 ]; then . "$here/pg-owner.sh"; wb_seed_owner_mode; fi',
    'args=(); for a in "$@"; do args+=("${a//@PGURL@/"$PG_URL_NOPW"}"); done',
    '"${args[@]}"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script, 'live-restore', here, owner ? '1' : '0', ...argv], {
    env: { ...env, DB_SUPERUSER_URL: url }, input, encoding: 'utf8', maxBuffer, stdio: ['pipe', 'pipe', 'pipe'],
  });
  // the client's stderr is dropped on purpose: it can echo SQL, a hash or a URL
  // 97: the command succeeded but pg-owner.sh's trap could not revoke wb_owner (it warned on stderr, which is dropped): the run goes on, the end of it fails
  if (r.status === 97 && owner) {
    noteLeftover('wb_owner can still be SET by the postgres login (the revoke after a psql/pg_restore step failed)');
    return r.stdout;
  }
  if (r.status !== 0) throw new StepFailure('tool-failed', `${path.basename(argv[0])} exited ${r.status ?? 'abnormally'}`);
  return r.stdout;
}


/**
 * node-pg session on the target, optionally as `roles[0]` with SET on the roles granted for the run (a superuser needs no grant) and revoked
 * after. A revoke that fails is logged and recorded (leftoverGrants): the final check of the run turns it into a non-zero exit. A SIGINT or
 * SIGTERM while the grant is held revokes it on a fresh connection and exits 130/143 (`exit` and `makeClient` are for tests).
 */
export async function session(url, fn, { roles = [], makeClient = () => new pg.Client({ connectionString: url }), exit = (n) => process.exit(n) } = {}) {
  const c = makeClient();
  await c.connect();
  let granted = false;
  let result;
  const text = roles.join(', ');
  const revoke = async (client) => {
    try {
      await client.query(`revoke ${text} from session_user`);
      return true;
    } catch {
      console.error(`warning: could not revoke ${text} from this login; run as that login: revoke ${text} from session_user; `);
      noteLeftover(`${text} can still be SET by the postgres login (a revoke failed)`);
      return false;
    }
  };
  const onSignal = (sig) => {
    // the callback may be mid-query on c: a second connection takes the grant back, then the process ends with the shell's code for the signal
    const code = sig === 'SIGINT' ? 130 : 143;
    const d = makeClient();
    d.connect().then(() => (granted ? revoke(d) : true)).catch(() => { noteLeftover(`${text} can still be SET by the postgres login (interrupted; the revoke could not run)`); })
      .finally(async () => { await d.end().catch(() => {}); granted = false; exit(code); });
  };
  const sigs = roles.length ? ['SIGINT', 'SIGTERM'] : [];
  for (const sg of sigs) process.on(sg, onSignal);
  try {
    if (roles.length) {
      const su = (await c.query('select rolsuper from pg_roles where rolname = session_user')).rows[0]?.rolsuper;
      if (su !== true && su !== false) throw new Error('cannot tell whether the login is a superuser; not running');
      if (!su) {
        granted = true; // set before the statement: a grant that failed half way is revoked too
        for (const r of roles) await c.query(`grant ${r} to session_user with set true, inherit false`);
      }
      await c.query(`set role ${roles[0]}`);
    }
    result = await fn(c);
  } finally {
    for (const sg of sigs) process.off(sg, onSignal);
    await c.query('reset role').catch(() => {});
    if (granted) await revoke(c);
    await c.end().catch(() => {});
  }
  return result;
}

const sha256File = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});

const need = (env, keys) => {
  const missing = keys.filter((k) => !env[k]);
  if (missing.length) throw new Refusal(`${missing.join(', ')} must be set in the environment`);
};

function target(env) {
  need(env, ['DB_SUPERUSER_URL']);
  let u;
  try {
    u = new URL(env.DB_SUPERUSER_URL);
  } catch {
    throw new Refusal('DB_SUPERUSER_URL is not a URL');
  }
  const db = decodeURIComponent(u.pathname.slice(1));
  if (!/^[a-z][a-z0-9_]*$/.test(db) || db === 'postgres' || db.startsWith('template')) throw new Refusal('DB_SUPERUSER_URL must end in /<the application database> (not postgres or a template)');
  if (!u.hostname || !u.port) throw new Refusal('DB_SUPERUSER_URL needs an explicit host and port');
  if (env.LIVE_RESTORE_ALLOWED_HOST && u.hostname.toLowerCase() !== env.LIVE_RESTORE_ALLOWED_HOST.toLowerCase()) throw new Refusal('DB_SUPERUSER_URL host is not LIVE_RESTORE_ALLOWED_HOST');
  if (['6543', '8000'].includes(u.port)) throw new Refusal(`refusing port ${u.port} (pooler/gateway, not a direct session connection)`);
  return { url: env.DB_SUPERUSER_URL, db, host: u.hostname, port: u.port, maintUrl: withDb(env.DB_SUPERUSER_URL, 'postgres') };
}

const LIVE_URL_ENV = { platform: 'LIVE_PLATFORM_URL', mocks: 'LIVE_MOCKS_URL', builder: 'LIVE_BUILDER_URL', ops: 'LIVE_OPS_URL' };
const liveUrls = (env) => {
  need(env, Object.values(LIVE_URL_ENV));
  const urls = Object.fromEntries(Object.entries(LIVE_URL_ENV).map(([k, v]) => [k, env[v]]));
  const bad = liveUrlsProblem(urls);
  if (bad) throw new Refusal(bad);
  return urls;
};

const tarList = (exec, file, flags) => exec('tar', [flags, file], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter((l) => l !== '');

/** The real effects, each replaceable in a test (a recording runner shows which step runs which command). */
export const realDeps = () => ({
  runPg,
  execFile: execFileSync,
  spawn: spawnSync,
  session,
  preflightDeps: {
    readFile: (f) => fs.readFileSync(f, 'utf8'),
    hasBin: (name) => spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0,
    gcsList: (bucket) => {
      if (spawnSync('gcloud', ['storage', 'ls', `gs://${bucket}/`], { stdio: 'ignore' }).status !== 0) throw new Error('cannot list');
    },
    cliExists: (f) => fs.existsSync(f),
    // the same test as writableDir, but it creates nothing: the directory, or its nearest existing parent, must be writable
    writableDirReadOnly: (dir) => {
      try {
        let at = path.resolve(dir);
        while (!fs.existsSync(at)) at = path.dirname(at);
        fs.accessSync(at, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    writableDir: (dir) => {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.accessSync(dir, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
  },
});

/**
 * The environment of the `db.mjs bootstrap` child: an allow-list. Without WB_OWNER/SERVICE/AUTH_PASSWORD bootstrapVars generates random
 * role passwords that nobody keeps (the real ones are set by the operator afterwards), so no password or key of the restore reaches the
 * child, the SQL it sends or the statement log.
 */
export function bootstrapChildEnv(env, url) {
  const out = Object.fromEntries(['PATH', 'HOME', 'LANG', 'TMPDIR', 'WB_DB_DIR'].filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
  return { ...out, DB_SUPERUSER_URL: url };
}

// ---- steps -----------------------------------------------------------------------------------------------------------------

export function buildSteps(env = process.env, { dir, deps, preflight = false, jobs } = {}) {
  const restoreJobs = parseJobs(jobs); // refuses before anything is built
  const real = realDeps();
  const d = { ...real, ...deps, preflightDeps: { ...real.preflightDeps, ...deps?.preflightDeps } };
  const t = target(env);
  const ownerSession = (fn, roles = ['wb_owner']) => d.session(t.url, fn, { roles });
  const psqlBin = env.SEED_PSQL || 'psql';
  const pgRestoreBin = env.PG_RESTORE_BIN || 'pg_restore';
  const psql = (url, args, opts = {}) => d.runPg({ url, env, argv: [psqlBin, '@PGURL@', '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...args], ...opts });
  const serverDir = path.join(root, 'apps/server'); // the CLI's cwd; it reads no .env there when the env is passed
  const serverEnvFile = () => {
    if (!env.LIVE_RESTORE_SERVER_ENV_FILE) throw new StepFailure('rewrap-failed', 'LIVE_RESTORE_SERVER_ENV_FILE must name the server env file');
    return env.LIVE_RESTORE_SERVER_ENV_FILE;
  };
  const ctx = {};
  const dumpPath = () => path.join(dir, 'db.dump');
  const filesPath = () => path.join(dir, 'files.tar');
  const dbExists = async () => d.session(t.maintUrl, async (c) => (await c.query('select 1 from pg_database where datname = $1', [t.db])).rowCount > 0);

  // ---- bootstrap, roles and pg_restore on a target: the real database, or the scratch one of the dry restore ----
  const sessionOn = (tt, fn, roles = ['wb_owner']) => d.session(tt.url, fn, { roles });
  const bootstrapOn = (tt) => {
    d.execFile(process.execPath, [path.join(root, 'scripts/db.mjs'), 'bootstrap', `${tt.db}@${tt.host}:${tt.port}`], { cwd: root, stdio: 'inherit', env: bootstrapChildEnv(env, tt.url) });
  };
  const rolesOn = (tt) => {
    const schema = d.execFile(pgRestoreBin, ['-s', '-f', '-', dumpPath()], { encoding: 'utf8', maxBuffer: 1 << 30 });
    const sql = createRolesSql(workspaceRolesIn(schema));
    if (sql) psql(tt.url, ['-1', '-f', '-'], { input: `${sql};\n` });
  };
  const pgRestoreOn = async (tt) => {
    const existing = await d.session(tt.url, async (c) => ({
      extensions: (await c.query('select extname from pg_extension')).rows.map((r) => r.extname),
      schemas: (await c.query('select nspname from pg_namespace')).rows.map((r) => r.nspname),
    }));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-restore-'));
    // temporary grants for the run, taken back after it whatever the outcome: CREATE on schema private for wb_role_admin (the dump hands three
    // functions there over, ALTER FUNCTION ... OWNER TO), and wb_ddl INHERIT for wb_owner (wb_owner is a NOINHERIT member of wb_ddl, and pg_restore
    // --role=wb_owner must create objects in the data_* schemas, which wb_ddl owns). The login holds ADMIN on wb_ddl, wb_owner does not
    let inheritGranted = false;
    let signal = null;
    const onSignal = (sig) => { signal = sig; };
    try {
      const listPath = path.join(tmp, 'restore.list');
      fs.writeFileSync(listPath, restoreListFilter(ctx.restoreList, existing), { mode: 0o600 });
      const [, ...rest] = pgRestoreLiveArgs({ dumpPath: dumpPath(), listPath, jobs: restoreJobs, db: '@PGURL@' });
      await sessionOn(tt, (c) => c.query('grant create on schema private to wb_role_admin'));
      inheritGranted = true; // set before the statement: a grant that failed half way is taken back too
      await d.session(tt.url, (c) => c.query('grant wb_ddl to wb_owner with inherit true'));
      // a SIGINT or SIGTERM is only noticed once the child has returned (spawnSync): a handler keeps the process alive so the revokes below run
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      try {
        d.runPg({ url: tt.url, owner: true, env, argv: [pgRestoreBin, ...rest] });
      } finally {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      try {
        await sessionOn(tt, (c) => c.query('revoke create on schema private from wb_role_admin'));
      } catch {
        // loud, and it never replaces the error that is already on its way
        noteLeftover('wb_role_admin still has CREATE on schema private (the revoke failed)');
        console.error('WARNING: could not revoke the temporary grant. As the postgres login run: revoke create on schema private from wb_role_admin;  (check: select has_schema_privilege(\'wb_role_admin\', \'private\', \'CREATE\');)');
      }
      if (inheritGranted) {
        try {
          await d.session(tt.url, (c) => c.query('grant wb_ddl to wb_owner with inherit false'));
        } catch {
          noteLeftover('wb_owner still INHERITs wb_ddl (the revert failed)');
          console.error('WARNING: could not revert the temporary grant. As the postgres login run: grant wb_ddl to wb_owner with inherit false;  (check: select inherit_option from pg_auth_members where roleid = \'wb_ddl\'::regrole and member = \'wb_owner\'::regrole;)');
        }
      }
    }
    if (signal) throw new StepFailure('interrupted', `pg-restore interrupted by ${signal}`);
  };
  // Every unpopulated report view (data_<key>.*) is refreshed as wb_ddl with wb.report_ws set to its workspace, which the report_refresh policies read.
  // A view that cannot be refreshed is named (no value) and left to the queued refresh of after-restore; the smoke test then says what is left.
  const refreshReportViews = async () => {
    const views = await ownerSession(async (c) => (await c.query(UNPOPULATED_REPORT_VIEWS_SQL)).rows);
    if (!views.length) return;
    let failed = [];
    await d.session(t.url, async (c) => { failed = await refreshReportViewsIn(c, views); }, { roles: ['wb_ddl'] });
    if (failed.length) console.error(`warning: ${failed.length} report view(s) could not be refreshed now (the scheduler retries the ready reports): ${failed.join(', ')}`);
  };
  const dryRestore = async () => {
    const dryDb = `${t.db}_dry`;
    const tt = { ...t, db: dryDb, url: withDb(t.url, dryDb) };
    const dropDry = () => psql(t.maintUrl, ['-c', 'set role wb_owner', '-c', `drop database if exists "${dryDb}" with (force)`], { owner: true });
    dropDry(); // a scratch database left by an earlier run
    try {
      bootstrapOn(tt);
      rolesOn(tt);
      await pgRestoreOn(tt);
    } catch (e) {
      if (e instanceof StepFailure) throw new StepFailure(e.cls, `dry restore into the scratch database ${dryDb} failed, the live database was not touched: ${e.detail ?? e.message}`);
      throw e;
    } finally {
      try { dropDry(); } catch { noteLeftover(`the scratch database ${dryDb} still exists (its drop failed)`); }
    }
  };

  return {
    async verify() {
      need(env, ['W1_FIRST_USER_EMAIL', 'SEED_DEMO_PASSWORD_FILE']);
      if (!/^[^\s@]+@[^\s@]+$/.test(env.W1_FIRST_USER_EMAIL)) throw new Refusal('W1_FIRST_USER_EMAIL is not an email address');
      const urls = liveUrls(env);
      try {
        filesPlan([], env); // STORAGE_BACKEND and its destination env are valid before anything is dropped
      } catch (e) {
        throw new Refusal(e.message);
      }
      // everything that would otherwise fail only after the wipe: stopped server, binaries, the server .env (same database, live key), buckets or the local dir
      if (!env.LIVE_RESTORE_SERVER_ENV_FILE) throw new Refusal('LIVE_RESTORE_SERVER_ENV_FILE must name the server env file');
      const pdeps = preflight ? { ...d.preflightDeps, writableDir: deps?.preflightDeps?.writableDir ?? d.preflightDeps.writableDirReadOnly } : d.preflightDeps; // preflight creates no directory
      const pre = preflightProblems({ env, target: t, serverEnvFile: serverEnvFile(), deps: pdeps, requireStopped: !preflight });
      if (pre.length) throw new Refusal(pre.join('; '));
      ctx.serverEnv = parseDotenv(d.preflightDeps.readFile(serverEnvFile())); // validated above; the rewrap step uses this copy, so no read can fail after the wipe
      const cli = path.join(root, 'apps/server/dist/cli/rewrap-dev-kek.js');
      if (!d.preflightDeps.cliExists(cli)) throw new Refusal('apps/server/dist/cli/rewrap-dev-kek.js is not built: run npm run build -w apps/server first');
      for (const f of ['db.dump', 'files.tar', 'manifest.json']) if (!fs.existsSync(path.join(dir, f))) throw new Refusal(`${path.join(dir, f)} is missing`);
      // each read below can fail on a bad file or tool: a fixed text (exit 2, nothing ran), never the raw message (it could echo a path, a hash or SQL)
      const refuseOn = (text, fn) => { try { return fn(); } catch (e) { if (e instanceof Refusal) throw e; throw new Refusal(text); } };
      const manifest = refuseOn('manifest.json is missing, unreadable or not JSON', () => readManifest(dir) ?? (() => { throw new Error('none'); })());
      const dumpSha256 = await sha256File(dumpPath()).catch(() => { throw new Refusal('db.dump cannot be read'); });
      const filesSha256 = await sha256File(filesPath()).catch(() => { throw new Refusal('files.tar cannot be read'); });
      const restoreList = refuseOn('pg_restore --list cannot read db.dump (is pg_restore 17 installed, and is the dump whole?)', () => d.execFile(pgRestoreBin, ['--list', dumpPath()], { encoding: 'utf8', maxBuffer: 1 << 28 }));
      const problems = refuseOn('the manifest is not a release manifest', () => verifyRelease({ manifest, sha: ctx.sha, dumpSha256, filesSha256, restoreList }));
      if (problems.length) throw new Refusal(problems.join('; '));
      // the private demo password hash, computed now so a missing or public password stops the run before anything is dropped
      const hash = refuseOn('the private demo password hash cannot be made (SEED_DEMO_PASSWORD_FILE missing, unreadable, or the public password)', () => {
        const h = d.execFile(process.execPath, [path.join(here, 'live-password-hash.mjs')], { encoding: 'utf8', env }).trim();
        pwHashLine(h);
        return h;
      });
      Object.assign(ctx, { manifest, restoreList, pwHash: hash, urls });
      try {
        afterRestoreVars({ boxUrls: manifest.boxUrls, liveUrls: urls, pwHash: hash });
      } catch {
        // a fixed text: restore.json would otherwise say only 'error'. The live urls must be http(s) and not loopback (a box url is one)
        throw new Refusal('the url rewrite is not possible: the manifest has no box urls, or a live url is not usable');
      }
      // a read-only connection test of the target (no grant, no role): a wrong URL or password shows now, not after the server was stopped
      if (preflight) {
        try {
          await d.session(t.maintUrl, (c) => c.query('select 1'));
        } catch {
          throw new Refusal('cannot connect to the target database with DB_SUPERUSER_URL');
        }
      }
    },

    async 'nonseed-check'() {
      const restoredFile = path.join(dumpRoot(), 'restored.json');
      let restoredAt = null;
      if (fs.existsSync(restoredFile)) {
        const r = JSON.parse(fs.readFileSync(restoredFile, 'utf8'));
        const bad = restoredAtProblems(r?.restoredAt ?? 'invalid');
        if (bad.length) throw new Refusal(`${restoredFile}: ${bad[0]}`);
        restoredAt = r.restoredAt;
      }
      let facts = { restoredAt, usersCreatedAfter: 0, rowHistoryAfter: 0, workspacesNotInManifest: [] };
      let present = false;
      if (await dbExists()) {
        present = await ownerSession(async (c) => (await c.query("select to_regclass('identity.users') is not null and to_regclass('public.row_history') is not null and to_regclass('public.workspaces') is not null as p")).rows[0].p);
      }
      if (present) {
        const out = psql(t.url, ['-At', '-v', `restored_at=${restoredAt ?? ''}`, '-v', `admin_email=${env.W1_FIRST_USER_EMAIL}`, '-f', '-'], { owner: true, input: `set role wb_owner;\n${NONSEED_SQL}` });
        facts = JSON.parse(out.trim());
      }
      const problems = nonSeedProblems(facts, env.LIVE_RESTORE_CONFIRM_NONSEED, ctx.sha);
      if (problems.length) throw new Refusal(problems.join('; '));
    },

    async drop() {
      if (!(await dbExists())) return;
      // the last safe point: the whole restore (bootstrap, roles, pg_restore) into a scratch database on this instance, so a permission or
      // dump problem stops the run while the live database is still there. The scratch database is dropped again whatever the outcome
      await dryRestore();
      // the login holds SET on wb_owner only for this call (pg-owner.sh revokes it again), and wb_owner owns the database
      psql(t.maintUrl, ['-c', 'set role wb_owner', '-c', `drop database "${t.db}" with (force)`], { owner: true });
    },

    async bootstrap() {
      bootstrapOn(t);
    },

    async roles() {
      rolesOn(t);
    },

    async 'pg-restore'() {
      await pgRestoreOn(t);
    },

    async fingerprint() {
      const lines = await d.session(t.url, async (c) => (await c.query(FINGERPRINT_SQL)).rows.map((r) => r.line));
      const problems = checkFingerprint({ lines, manifest: ctx.manifest });
      if (problems.length) throw new StepFailure('fingerprint-mismatch', problems.join('; '));
      ctx.fingerprint = fingerprint(lines);
    },

    async 'after-restore'() {
      const vars = afterRestoreVars({ boxUrls: ctx.manifest.boxUrls, liveUrls: ctx.urls, pwHash: ctx.pwHash });
      const args = ['-1', ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]), '-f', '-', '-f', path.join(here, 'live-after-restore.sql')];
      // the SQL disables the last-owner trigger for one delete, which only the table's owner may do: say so here, since the client's stderr is dropped
      const owns = await ownerSession(async (c) => (await c.query("select pg_get_userbyid(relowner) = current_user as own from pg_class where oid = 'public.platform_members'::regclass")).rows[0]?.own);
      if (owns !== true) throw new StepFailure('after-restore-privilege', 'the login, acting as wb_owner, does not own public.platform_members, so it cannot disable the trigger keep_last_platform_owner that after-restore needs for one delete (ALTER TABLE ... DISABLE TRIGGER needs table ownership); nothing was changed');
      // stdin, the first file: logging off, the hash and the role switch; the transaction is one (-1)
      psql(t.url, args, { owner: true, input: afterRestoreInput(ctx.pwHash) });
      // the report views came back unpopulated and the scheduler only queues due ready reports: fill every one now, as the server does
      await refreshReportViews();
    },

    async 'box-scan'() {
      const pattern = boxScanPattern(ctx.manifest.boxUrls);
      const rows = [
        ...(await ownerSession(async (c) => (await c.query(BOX_SCAN_SQL, [pattern, false])).rows, ['wb_owner'])),
        ...(await ownerSession(async (c) => (await c.query(BOX_SCAN_SQL, [pattern, true])).rows, ['wb_ddl'])),
      ];
      // columns only: the matched value stays out of the log and out of restore.json
      if (rows.length) throw new StepFailure('box-value', `a box value remains in: ${rows.map((r) => `${r.table}.${r.column}`).join(', ')}`);
    },

    async rewrap() {
      // normally the copy verify validated before the wipe; a step is never a Refusal (exit 2 = nothing ran), so a late failure here is exit 1
      let server = ctx.serverEnv;
      if (!server) {
        try {
          server = parseDotenv(fs.readFileSync(serverEnvFile(), 'utf8')); // literal KEY=VALUE lines: the file is never sourced or evaluated
        } catch (e) {
          if (e instanceof StepFailure) throw e;
          throw new StepFailure('rewrap-failed', 'LIVE_RESTORE_SERVER_ENV_FILE cannot be read');
        }
      }
      // The workspaces that hold a DEK, listed with the temporary SET-wb_owner grant on the postgres login (revoked after). No owner password exists anywhere.
      const ids = await ownerSession(async (c) => (await c.query('select distinct workspace_id::text as id from private.workspace_keys order by 1')).rows.map((r) => r.id));
      if (ids.length === 0) throw new StepFailure('rewrap-unproven', 'no workspace holds a DEK: nothing to re-wrap, so the dump cannot be right');
      // The child's environment is the server's own file, a few process basics and the restore's key override; not the restore login, the demo password or an owner url.
      const childEnv = { ...Object.fromEntries(['PATH', 'HOME', 'LANG', 'TMPDIR'].filter((k) => env[k] !== undefined).map((k) => [k, env[k]])), ...server };
      for (const k of ['SECRETS_KEK', 'SECRETS_LOCAL_KEK', 'SECRETS_LOCAL_KEK_FILE']) if (env[k] !== undefined) childEnv[k] = env[k];
      delete childEnv.REWRAP_DATABASE_URL;
      const r = d.spawn(process.execPath, [path.join(root, 'apps/server/dist/cli/rewrap-dev-kek.js'), '--workspaces', '-'], { cwd: serverDir, env: childEnv, input: `${ids.join('\n')}\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
      if (r.status !== 0) throw new StepFailure('rewrap-failed', `rewrap-dev-kek exited ${r.status}: ${r.status === 1 ? 'a DEK could not be re-wrapped, or the target KEK is the dev key' : 'usage'}`);
      // exit 0 alone proves nothing (an empty database exits 0): the counts must show re-wrapped DEKs and no failure
      const res = parseRewrapOutput(r.stdout);
      const problems = rewrapProblems(res);
      if (problems.length) throw new StepFailure('rewrap-unproven', problems.join('; '));
      console.log(`rewrap: workspaces=${res.workspaces} rewrapped=${res.rewrapped} alreadyTarget=${res.alreadyTarget} failed=${res.failed}`);
    },

    async files() {
      const entries = tarList(d.execFile, filesPath(), '-tf');
      const types = tarList(d.execFile, filesPath(), '-tvf').map((l) => l[0]);
      if (types.length !== entries.length || types.some((c) => c !== '-' && c !== 'd')) throw new StepFailure('files-unsafe', 'files.tar holds a link or a special file: refusing');
      let plan;
      try {
        plan = filesPlan(entries, env);
      } catch (e) {
        throw new StepFailure('files-plan', e.message);
      }
      // The copy only ADDS: objects already in the destination that this dump does not hold stay (stale objects are not deleted).
      // Files come out of the tar owned by the running user with the umask's modes, never the archive's.
      const untar = ['-x', '--no-same-owner', '--no-same-permissions'];
      if (env.STORAGE_BACKEND === 'local') {
        fs.mkdirSync(env.STORAGE_LOCAL_DIR, { recursive: true, mode: 0o700 });
        d.execFile('tar', [...untar, '-C', env.STORAGE_LOCAL_DIR, '-f', filesPath()], { stdio: 'inherit' });
        return;
      }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-files-'));
      try {
        d.execFile('tar', [...untar, '-C', tmp, '-f', filesPath()], { stdio: 'inherit' });
        const dests = new Map();
        for (const { from, to } of plan) dests.set(from.split('/')[0], to.slice(0, to.length - (from.length - from.indexOf('/') - 1)));
        for (const [bucket, dest] of dests) {
          const top = fs.readdirSync(path.join(tmp, bucket)).map((n) => path.join(tmp, bucket, n));
          if (top.length) d.execFile('gcloud', ['storage', 'cp', '--recursive', ...top, dest], { stdio: 'inherit' });
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },

    async marker() {
      const rows = await ownerSession(async (c) => (await c.query('select settings from public.workspaces')).rows);
      const key = ctx.manifest.world === 'demo' ? 'demoSeed' : 'sampleOpsSeed';
      const settings = rows.map((r) => r.settings).find((s) => s && s[key] !== undefined) ?? {};
      const problems = markerProblems({ world: ctx.manifest.world, settings });
      const missing = await ownerSession(async (c) => (await c.query(SQL_MISSING_EXTERNAL)).rows.map((r) => r.slug));
      problems.push(...systemAccountProblems({ missing }));
      if (problems.length) throw new StepFailure('marker', problems.join('; '));
    },
    ctx,
  };
}

// ---- commands --------------------------------------------------------------------------------------------------------------

/**
 * What is still granted to the login after the run, as fixed texts: the registry of failed revokes, then the catalog (SET on wb_owner, wb_ddl,
 * wb_role_admin for the session user; CREATE on private for wb_role_admin). A superuser holds everything and is skipped. Never throws.
 */
export async function verifyNoGrants(t) {
  const out = [...leftoverGrants()];
  const probe = async (url, sql) => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return (await c.query(sql)).rows;
    } finally {
      await c.end().catch(() => {});
    }
  };
  try {
    const rows = await probe(t.maintUrl, `select r.rolname from pg_roles r where r.rolname in ('wb_owner', 'wb_ddl', 'wb_role_admin')
      and not (select rolsuper from pg_roles where rolname = session_user) and pg_has_role(session_user, r.oid, 'SET')`);
    for (const r of rows) noteText(out, `${r.rolname} can still be SET by the postgres login`);
  } catch {
    noteText(out, 'could not verify the role grants of the postgres login');
  }
  try {
    const rows = await probe(t.url, `select 1 from pg_namespace n join pg_roles r on r.rolname = 'wb_role_admin' where n.nspname = 'private' and has_schema_privilege(r.oid, n.oid, 'CREATE')`);
    if (rows.length) noteText(out, 'wb_role_admin still has CREATE on schema private');
  } catch (e) {
    if (e?.code !== '3D000') noteText(out, 'could not verify the private schema grant'); // 3D000: the database does not exist (yet): nothing to revoke
  }
  return out;
}
const noteText = (list, text) => { if (!list.includes(text)) list.push(text); };


/**
 * --rehearsal: refuses (before any step) a target host listed in the env file named by LIVE_ENV_FILE, and swaps the files destination for the local
 * STORAGE_LOCAL_DIR, so no GCS call is made. Returns the environment the steps run with.
 */
export function rehearsalEnv(env, readFile = (f) => fs.readFileSync(f, 'utf8')) {
  let text = null;
  try {
    if (env.LIVE_ENV_FILE) text = readFile(env.LIVE_ENV_FILE);
  } catch {
    text = null;
  }
  const problems = rehearsalProblems({ target: target(env), envFileText: text, env });
  if (problems.length) throw new Refusal(problems.join('; '));
  return { ...env, STORAGE_BACKEND: 'local' };
}

export async function restore(sha, env = process.env, { deps, rehearsal = false, jobs } = {}) {
  if (!SHA.test(sha ?? '')) throw new Refusal('usage: node scripts/seed/live-restore.mjs <40-hex release sha> [--rehearsal] [--jobs <1-32>]');
  if (rehearsal) env = rehearsalEnv(env);
  const dir = path.join(dumpRoot(), sha);
  resetLeftovers();
  const { ctx, ...steps } = buildSteps(env, { dir, deps, jobs });
  ctx.sha = sha;
  const finalCheck = (deps?.grantsCheck ?? (() => verifyNoGrants(target(env))));
  const write = (r) => {
    try {
      fs.writeFileSync(path.join(dir, 'restore.json'), `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
    } catch (e) {
      // the ok result must be on disk: a failed write there fails the run (runRestore); for a failure that is already being reported it only warns
      if (r.ok) throw e;
      console.error(`warning: could not write restore.json: ${e.code ?? 'error'}`);
    }
  };
  // restored.json is the baseline of the next non-seed check: written before restore.json says ok
  const beforeOk = async () => fs.writeFileSync(path.join(dumpRoot(), 'restored.json'), `${JSON.stringify({ sha, restoredAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  // the world is not known until verify has read the manifest
  const result = await runRestore({ sha, world: () => ctx.manifest?.world ?? null, steps, ctx, log: (l) => console.log(l), writeResult: write, beforeOk, finalCheck });
  console.log(`live-restore: ok in ${result.seconds} s (${RESTORE_STEPS.map((n) => `${n} ${result.steps[n]}`).join(', ')})`);
  console.log(`Next: start the server, then node scripts/seed/live-restore.mjs smoke <sha>. NOTE: ${STEPS_8_9_NOTICE}.`);
}

/**
 * READ-ONLY: every check `verify` makes (env, binaries incl. gcloud as this user, bucket listing, the server env file, the built rewrap CLI,
 * the dump's sha256s, manifest and schema list, the password hash, the live urls) plus a connection test, with the server still running. It
 * stops nothing, drops nothing and writes no file (not restore.json). Returns after logging; a failure is a Refusal (exit 2).
 */
export async function preflight(sha, env = process.env, { deps, log = (l) => console.log(l) } = {}) {
  if (!SHA.test(sha ?? '')) throw new Refusal('usage: node scripts/seed/live-restore.mjs preflight <40-hex release sha>');
  const dir = path.join(dumpRoot(), sha);
  const { ctx, ...steps } = buildSteps(env, { dir, deps, preflight: true });
  ctx.sha = sha;
  await steps.verify(ctx);
  log(`live-restore preflight: ok for ${sha.slice(0, 12)}. Nothing was changed. Still ahead, once the server is stopped: LIVE_RESTORE_SERVER_STOPPED=yes and the non-seed check (LIVE_RESTORE_CONFIRM_NONSEED).`);
}

export async function runSmoke(sha, env = process.env) {
  if (!SHA.test(sha ?? '')) throw new Refusal('usage: node scripts/seed/live-restore.mjs smoke <40-hex release sha>');
  need(env, ['LIVE_PLATFORM_URL', 'LIVE_BUILDER_URL', 'LIVE_SMOKE_DEMO_EMAIL', 'SEED_DEMO_PASSWORD_FILE']);
  const t = target(env);
  const manifest = readManifest(path.join(dumpRoot(), sha));
  if (!manifest || manifest.sha !== sha) throw new Refusal('no manifest for this release sha');
  const counts = async (url, roles, where) => session(url, async (c) => Object.fromEntries((await c.query(
    `select table_schema || '.' || table_name as t,
       (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text as n
     from information_schema.tables where table_type = 'BASE TABLE' and ${where}`)).rows.map((r) => [r.t, r.n])), { roles });
  const problems = await smoke({
    platformUrl: env.LIVE_PLATFORM_URL,
    builderUrl: env.LIVE_BUILDER_URL,
    demoEmail: env.LIVE_SMOKE_DEMO_EMAIL,
    demoPasswordFile: env.SEED_DEMO_PASSWORD_FILE,
    manifest,
    unpopulatedViews: async () => session(t.url, async (c) => Number((await c.query("select count(*) as n from pg_matviews where schemaname like 'data\\_%' and not ispopulated")).rows[0].n)),
    readCounts: async () => ({
      ...(await counts(t.url, ['wb_owner'], "table_schema in ('public', 'identity')")),
      ...(await counts(t.url, ['wb_ddl'], "table_schema like 'data\\_%'")),
    }),
  });
  if (leftoverGrants().length) throw new Error(`smoke ran, but a temporary grant could not be revoked: ${leftoverGrants().join('; ')}`);
  if (problems.length) throw new Error(`smoke failed:\n${problems.join('\n')}`);
  console.log(`live-restore smoke: ok. NOTE: ${STEPS_8_9_NOTICE}.`);
}

/**
 * The command line, without running anything: `[preflight|smoke] <sha> [--rehearsal] [--jobs <n>|--jobs=<n>]`. Returns
 * `{ cmd: 'restore'|'preflight'|'smoke', sha, rehearsal, jobs }` (`jobs` is a number, or undefined when not given). A bad, repeated or
 * missing --jobs value (`--jobs --rehearsal` is missing), or --jobs on preflight or smoke, is a Refusal (exit 2).
 */
export function parseCli(argv) {
  let jobs;
  let rehearsal = false;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--rehearsal') rehearsal = true;
    else if (x === '--jobs' || x.startsWith('--jobs=')) {
      if (jobs !== undefined) throw new Refusal('--jobs is given twice');
      let raw;
      if (x === '--jobs') {
        raw = argv[i + 1];
        if (raw === undefined || raw.startsWith('--')) throw new Refusal('--jobs needs a value: an integer from 1 to 32');
        i++;
      } else raw = x.slice('--jobs='.length);
      try {
        jobs = parseJobs(raw);
      } catch (e) {
        throw new Refusal(e.message);
      }
    } else rest.push(x);
  }
  const named = rest[0] === 'smoke' || rest[0] === 'preflight';
  const cmd = named ? rest[0] : 'restore';
  if (jobs !== undefined && cmd !== 'restore') throw new Refusal('--jobs applies to the restore only');
  return { cmd, sha: named ? rest[1] : rest[0], rehearsal, jobs };
}

/** Runs the command line and returns the exit code (0 ok, 2 a refusal, 1 any other failure); the error text goes to stderr. */
export async function runCli(argv, env = process.env) {
  try {
    const { cmd, sha, rehearsal, jobs } = parseCli(argv);
    if (cmd === 'smoke') await runSmoke(sha, env);
    else if (cmd === 'preflight') await preflight(sha, env);
    else await restore(sha, env, { rehearsal, jobs });
    return 0;
  } catch (e) {
    console.error(e instanceof Refusal ? e.detail : e.message);
    return e instanceof Refusal || e.cause instanceof Refusal ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await runCli(process.argv.slice(2)));
}
