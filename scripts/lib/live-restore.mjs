// Live restore (CLEAN2 Task 3): decisions of restoring a release dump (scripts/lib/release-dump.mjs) into the live Cloud SQL database.
// Pure helpers and the step runner; scripts/seed/live-restore.mjs does the psql / pg_restore / gcloud work. Everything fails closed:
// a problem is a thrown Error or a non-empty list, never a warning. Nothing here reads or prints a secret.
import fs from 'node:fs';
import { URL_COLUMNS } from './url-columns.mjs';
import { checkReleaseDump } from './release-dump.mjs';
import { isMatviewDataEntry } from './report-views.mjs';
import { fingerprint } from './schema-fingerprint.mjs';
import { DEV_PASSWORD_HASH } from '../seed/core/identity.mjs';

export const RESTORE_STEPS = Object.freeze(['verify', 'nonseed-check', 'drop', 'bootstrap', 'roles', 'pg-restore', 'fingerprint', 'after-restore', 'box-scan', 'rewrap', 'files', 'marker']);

const SHA = /^[0-9a-f]{40}$/;
const WORLDS = ['demo', 'sample-ops'];
const URL_KEYS = ['platform', 'mocks', 'builder', 'ops'];

/** A failure whose `cls` (a fixed word) is all that restore.json and the thrown message carry. `detail` is operator text without values (names, counts), logged only. */
export class StepFailure extends Error {
  constructor(cls, detail) {
    super(cls);
    this.name = 'StepFailure';
    this.cls = /^[a-z][a-z0-9-]{0,40}$/.test(cls) ? cls : 'error';
    this.detail = detail === undefined ? undefined : String(detail).replace(/\s+/g, ' ').slice(0, 400);
  }
}

/** The restore brings the database back WITHOUT the live admin and the platform owner; fresh-seed-1 steps 8 and 9 create them after the server starts. */
export const STEPS_8_9_NOTICE = 'the live admin (fresh-seed-1 step 8, first user) and the platform owner (step 9) are NOT in the dump: run steps 8 and 9 after the server is started';

// ---- preflights ------------------------------------------------------------------------------------------------------------

// The public dev KEK (apps/server/src/common/secrets/local-key.ts DEV_LOCAL_KEK_HEX; a test keeps the two equal).
const DEV_KEK_HEX = '77622d6465762d6f6e6c792d6c6f63616c2d6b656b2d303030303030303030ff';

/**
 * KEY=VALUE lines of a .env file, read the way systemd reads an EnvironmentFile (systemd.exec(5)) and never evaluated. LIMITATION: systemd
 * also interprets backslash escapes (inside double quotes and unquoted) and a trailing backslash as a line continuation; this reader does
 * NOT, a backslash is data. A file whose values hold a backslash would therefore be read differently by the server, so preflightProblems
 * refuses it rather than guess. Implemented: LF or CRLF, a leading BOM, `export`,
 * `#` comment lines. A value in single or double quotes is what is inside the quotes (a `#` inside stays; text after the closing quote is
 * dropped); an unquoted value ends at whitespace followed by `#` (a `#` glued to text stays). `&` and `=` in a value are plain. Never logged.
 */
export function parseDotenv(text) {
  const out = {};
  for (const line of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const raw = m[2];
    const q = /^(["'])(.*?)\1/.exec(raw);
    out[m[1]] = q ? q[2] : raw.replace(/\s+#.*$/, '').trim();
  }
  return out;
}

const dbOf = (u) => {
  try {
    const x = new URL(u);
    return { host: x.hostname.toLowerCase(), port: x.port || '5432', db: decodeURIComponent(x.pathname.slice(1)) };
  } catch {
    return null;
  }
};

/**
 * The --rehearsal guard (CLEAN2 Task 4): problems (empty = fine) when the run could reach a deployment the env file names. `envFileText` is the
 * text of the file named by LIVE_ENV_FILE (null when unreadable). Every host in it (the host of each URL value, the value of each *HOST key) is
 * a live host; the target host must not be one. A file that lists no host proves nothing, so it refuses too. Host values stay out of the messages.
 */
export function rehearsalProblems({ target, envFileText, env }) {
  if (envFileText === null || envFileText === undefined) return ['--rehearsal needs LIVE_ENV_FILE to name a readable env file listing the live hosts'];
  const hosts = new Set();
  for (const [k, v] of Object.entries(parseDotenv(envFileText))) {
    try {
      const h = new URL(v).hostname.toLowerCase();
      if (h) hosts.add(h);
    } catch {
      if (/HOST$/i.test(k) && v) hosts.add(v.toLowerCase());
    }
  }
  const problems = [];
  if (hosts.size === 0) problems.push('the env file named by LIVE_ENV_FILE lists no host, so --rehearsal cannot tell live from scratch');
  else if (hosts.has(String(target.host).toLowerCase())) problems.push('the target host of DB_SUPERUSER_URL is listed in the env file named by LIVE_ENV_FILE: --rehearsal refuses a live host');
  if (!env.STORAGE_LOCAL_DIR) problems.push('--rehearsal copies the files to a local directory: STORAGE_LOCAL_DIR is required');
  return problems;
}

/**
 * Everything that would otherwise fail only AFTER the wipe, as problems (empty = fine). Values (URLs, keys) never appear in a problem.
 * `target` is {host, port, db} of DB_SUPERUSER_URL. `deps` are injected: readFile(path) (throws when absent), hasBin(name), gcsList(bucket)
 * (throws when it cannot list), writableDir(dir). `serverEnvFile` is LIVE_RESTORE_SERVER_ENV_FILE. `requireStopped` is false for the read-only
 * `preflight` run, which is made while the server is still up.
 */
export function preflightProblems({ env, target, serverEnvFile, deps, requireStopped = true }) {
  const problems = [];
  if (requireStopped && env.LIVE_RESTORE_SERVER_STOPPED !== 'yes') problems.push('LIVE_RESTORE_SERVER_STOPPED=yes is required: stop the server (and its workers) first, then set it');
  for (const [label, bin] of [['gcloud', 'gcloud'], ['pg_restore', env.PG_RESTORE_BIN || 'pg_restore'], ['psql', env.SEED_PSQL || 'psql']]) {
    if (label === 'gcloud' && env.STORAGE_BACKEND !== 'gcs') continue;
    if (!deps.hasBin(bin)) problems.push(`${label} is not installed or not runnable by this user${label === 'gcloud' ? ' (a snap gcloud refuses a user whose home is outside /home: run gcloud --version as this user)' : ''}`);
  }
  let server = null;
  try {
    server = parseDotenv(deps.readFile(serverEnvFile));
  } catch {
    problems.push('the server env file (LIVE_RESTORE_SERVER_ENV_FILE) is missing or unreadable (the rewrap step reads it)');
  }
  if (server) {
    const bs = Object.keys(server).filter((k) => server[k].includes('\\'));
    if (bs.length) problems.push(`the server env file has a backslash in ${bs.join(', ')}: systemd would interpret it as an escape, this reader does not; remove it or quote the value without one`);
    // DATABASE_URL (wb_service) is the one the CLI connects with; no owner credential is needed (the ids come from the restore). The others, when present, are checked too.
    if (server.DATABASE_URL === undefined) problems.push('the server env file has no DATABASE_URL');
    for (const name of ['DATABASE_URL', 'DATABASE_URL_DIRECT', 'REWRAP_DATABASE_URL']) {
      if (server[name] === undefined) continue;
      const d = dbOf(server[name]);
      if (!d) problems.push(`the server env file ${name} is not a URL`);
      else if (d.host !== target.host.toLowerCase() || d.port !== String(target.port) || d.db !== target.db) problems.push(`the server env file ${name} is not the same database (host, port, dbname) as DB_SUPERUSER_URL`);
    }
    const kek = env.SECRETS_KEK ?? server.SECRETS_KEK;
    if (!kek) problems.push('SECRETS_KEK is not set (server .env or environment): the rewrap step needs the live key');
    else if (kek === 'local') {
      let hex = env.SECRETS_LOCAL_KEK ?? server.SECRETS_LOCAL_KEK;
      const file = env.SECRETS_LOCAL_KEK_FILE ?? server.SECRETS_LOCAL_KEK_FILE;
      if (hex === undefined && file) {
        try {
          hex = String(deps.readFile(file)).trim();
        } catch {
          problems.push('SECRETS_LOCAL_KEK_FILE is unreadable');
        }
      }
      if (hex === undefined) problems.push('SECRETS_KEK=local needs SECRETS_LOCAL_KEK or SECRETS_LOCAL_KEK_FILE');
      else if (hex.toLowerCase() === DEV_KEK_HEX) problems.push('SECRETS_KEK is the public dev key: the rewrap would refuse');
    } else if (!/^gcp-kms:\/\//.test(kek)) problems.push('SECRETS_KEK is neither "local" nor a gcp-kms:// key');
  }
  if (env.STORAGE_BACKEND === 'gcs') {
    for (const k of ['GCS_BUCKET_TABLE_FILES', 'GCS_BUCKET_INFLOW_IMPORTS']) {
      if (!env[k]) problems.push(`${k} is not set`);
      else if (deps.hasBin('gcloud')) {
        try {
          deps.gcsList(env[k]);
        } catch {
          problems.push(`gcloud storage ls cannot list the ${k} bucket`);
        }
      }
    }
  } else if (env.STORAGE_LOCAL_DIR) {
    if (!deps.writableDir(env.STORAGE_LOCAL_DIR)) problems.push('STORAGE_LOCAL_DIR is not writable');
  }
  return problems;
}

/** The counts line of the rewrap CLI (`workspaces=N rewrapped=N alreadyTarget=N failed=N`), or a throw when the output is not that. */
export function parseRewrapOutput(stdout) {
  const lines = String(stdout).split('\n').map((l) => l.trim()).filter(Boolean);
  const hits = lines.map((l) => /^(dry run: )?workspaces=(\d+) rewrapped=(\d+) alreadyTarget=(\d+) failed=(\d+)$/.exec(l)).filter(Boolean);
  if (hits.length !== 1) throw new StepFailure('rewrap-output', 'the rewrap CLI printed no (or more than one) counts line');
  const [, dry, w, r, a, f] = hits[0];
  return { dryRun: Boolean(dry), workspaces: Number(w), rewrapped: Number(r), alreadyTarget: Number(a), failed: Number(f) };
}

/** Problems unless the rewrap provably touched keys: at least one workspace, none failed, and at least one DEK now under the live key. */
export function rewrapProblems(r) {
  const p = [];
  if (r.dryRun) p.push('the rewrap ran as a dry run');
  if (r.workspaces < 1) p.push('the rewrap saw no workspace');
  if (r.failed !== 0) p.push(`${r.failed} workspace(s) failed to re-wrap`);
  if (r.rewrapped + r.alreadyTarget < 1) p.push('no DEK is under the live key');
  return p;
}

// ---- verify ----------------------------------------------------------------------------------------------------------------

/**
 * Problems with a release dump before anything is dropped (empty = fine). `sha` is the release the caller wants; the sha256s are those of
 * the files on disk; `restoreList` (`pg_restore --list`) is optional here and checked for the builder-stack schema when given.
 */
export function verifyRelease({ manifest, sha, dumpSha256, filesSha256, restoreList = '' }) {
  if (typeof sha !== 'string' || !SHA.test(sha)) return ['the release sha must be 40 lowercase hex characters'];
  const problems = checkReleaseDump({ manifest, sha, dumpSha256, filesSha256, restoreList });
  if (!manifest) return problems;
  if (manifest.kek !== 'local:dev') problems.push(`manifest kek is ${JSON.stringify(manifest.kek)}, not local:dev: this is not a dev-built dump`);
  if (!WORLDS.includes(manifest.world)) problems.push(`manifest world ${JSON.stringify(manifest.world)} is not one of ${WORLDS.join(', ')}`);
  for (const k of URL_KEYS) if (typeof manifest.boxUrls?.[k] !== 'string' || !manifest.boxUrls[k]) problems.push(`manifest boxUrls.${k} is missing`);
  return problems;
}

/** Problems when the restored schema's fingerprint lines do not hash to the manifest's. */
export function checkFingerprint({ lines, manifest }) {
  const want = manifest?.schema?.fingerprint;
  if (!want) return ['the manifest has no schema fingerprint'];
  const got = fingerprint(lines);
  const problems = [];
  if (got !== want) problems.push(`schema fingerprint ${got.slice(0, 12)} of the restored database differs from the manifest's ${String(want).slice(0, 12)}`);
  if (manifest.schema.lineCount !== undefined && manifest.schema.lineCount !== lines.length) problems.push(`restored schema has ${lines.length} fingerprint lines, the manifest ${manifest.schema.lineCount}`);
  return problems;
}

// ---- non-seed check --------------------------------------------------------------------------------------------------------

/** The check of data a wipe would destroy: scripts/seed/live-nonseed.sql, one JSON row. */
export const NONSEED_SQL = fs.readFileSync(new URL('../seed/live-nonseed.sql', import.meta.url), 'utf8');

const count = (v, name) => {
  if (!Number.isInteger(v) || v < 0) throw new Error(`nonSeedProblems: ${name} must be a non-negative integer`);
  return v;
};

/** Problem text when a restored.json time cannot be trusted: unparseable or in the future (empty = fine). `null` is a first run. */
export function restoredAtProblems(restoredAt, now = Date.now()) {
  if (restoredAt === null || restoredAt === undefined) return [];
  const t = typeof restoredAt === 'string' ? Date.parse(restoredAt) : Number.NaN;
  if (Number.isNaN(t)) return ['restoredAt is not a valid time'];
  if (t > now) return ['restoredAt is in the future'];
  return [];
}

/**
 * `facts` as the SQL reports them. The wipe is refused unless `confirm` (LIVE_RESTORE_CONFIRM_NONSEED) is exactly `<first 8 of the release sha>:<total>`
 * (also for a total of 0): the human approves every live wipe, for this release. A restoredAt that is unparseable or in the future refuses.
 * Malformed facts throw (the check could not be read).
 */
export function nonSeedProblems(facts, confirm, sha, now = Date.now()) {
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('nonSeedProblems: sha must be the 40-hex release sha');
  const users = count(facts?.usersCreatedAfter, 'usersCreatedAfter');
  const history = count(facts?.rowHistoryAfter, 'rowHistoryAfter');
  if (!Array.isArray(facts?.workspacesNotInManifest)) throw new Error('nonSeedProblems: workspacesNotInManifest must be an array');
  const bad = restoredAtProblems(facts.restoredAt, now);
  if (bad.length) return [`non-seed data check: ${bad[0]}`];
  const total = users + history + facts.workspacesNotInManifest.length;
  const want = `${sha.slice(0, 8)}:${total}`;
  const what = `${users} user(s) and ${history} row history entries created${facts.restoredAt ? ` since ${facts.restoredAt}` : ' (first run: no restored.json)'}, ${facts.workspacesNotInManifest.length} workspace(s) not from the dump`;
  if (confirm === undefined || confirm === null || confirm === '') return [`non-seed data check: ${what}; total ${total}. Set LIVE_RESTORE_CONFIRM_NONSEED=${want} to wipe it.`];
  if (String(confirm) !== want) return [`non-seed data check: LIVE_RESTORE_CONFIRM_NONSEED does not equal ${want} (${what}).`];
  return [];
}

// ---- pg_restore ------------------------------------------------------------------------------------------------------------

const stripQuotes = (s) => s.replace(/^"(.*)"$/, '$1');

/**
 * Comments out (`;`) the list entries bootstrap.sql already created: EXTENSION, COMMENT - EXTENSION, SCHEMA and FUNCTION auth.uid(). Everything else (tables,
 * data, sequences, functions, policies) stays. `existing` is read from the database after the bootstrap step.
 */
export function restoreListFilter(list, existing) {
  if (!Array.isArray(existing?.extensions) || !Array.isArray(existing?.schemas)) throw new Error('restoreListFilter: existing.extensions and existing.schemas must be arrays');
  const ext = new Set(existing.extensions);
  const sch = new Set(existing.schemas);
  return String(list)
    .split('\n')
    .map((line) => {
      const m = /^\d+;\s+\d+\s+\d+\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(\S+))?/.exec(line);
      if (!m) return line;
      const [, type, schema, a, b] = m;
      const drop = (type === 'EXTENSION' && schema === '-' && ext.has(stripQuotes(a)))
        || (type === 'COMMENT' && schema === '-' && a === 'EXTENSION' && ext.has(stripQuotes(b ?? '')))
        || (type === 'SCHEMA' && schema === '-' && sch.has(stripQuotes(a)))
        || isMatviewDataEntry(line) // the refresh would run as the view owner under row security (report_refresh policy) and fail
        || (type === 'FUNCTION' && schema === 'auth' && a === 'uid()'); // bootstrap.sql creates the shim; its ACL entry is kept
      return drop ? `;${line}` : line;
    })
    .join('\n');
}

export const DEFAULT_JOBS = 4;
export const MAX_JOBS = 32;

/**
 * The parallel workers of `pg_restore --jobs`: a decimal integer from 1 to 32 (a number or its digits), `undefined` is the default 4. Anything
 * else throws. `--jobs` cannot be combined with `--single-transaction`; the restore uses neither that flag nor `--clean`, so no conflict
 * exists, and `--exit-on-error` still stops the run (the workers are told to stop).
 */
export function parseJobs(raw) {
  if (raw === undefined) return DEFAULT_JOBS;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^[0-9]{1,3}$/.test(raw) ? Number(raw) : Number.NaN; // an array or object is never coerced
  if (!Number.isInteger(n) || n < 1 || n > MAX_JOBS) throw new Error(`jobs must be an integer from 1 to ${MAX_JOBS}`);
  return n;
}

/** `db` is a database name, or '@PGURL@', which the caller replaces by the login's connection string (it keeps sslmode and sslrootcert). */
export function pgRestoreLiveArgs({ dumpPath, listPath, jobs = DEFAULT_JOBS, db = 'workflow_builder' }) {
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > MAX_JOBS) throw new Error(`pgRestoreLiveArgs: jobs must be an integer from 1 to ${MAX_JOBS}`);
  if (db !== '@PGURL@' && !/^[A-Za-z0-9_]+$/.test(db)) throw new Error('pgRestoreLiveArgs: db must be a plain database name');
  if (!dumpPath || !listPath) throw new Error('pgRestoreLiveArgs: dumpPath and listPath are required');
  return ['pg_restore', '--jobs', String(jobs), '--role=wb_owner', '--exit-on-error', '--use-list', listPath, '--dbname', db, dumpPath];
}

// ---- after-restore ---------------------------------------------------------------------------------------------------------

// URL_COLUMNS lives in ./url-columns.mjs (the snapshot restore uses it too, without this module's imports)
export { URL_COLUMNS };

const trimSlash = (u) => String(u).replace(/\/+$/, '');
const LOOPBACK_RE = /^(localhost|127(\.\d+){3}|\[?::1\]?|0\.0\.0\.0|\[?::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|127(\.\d+){3})\]?)$/i;
/** localhost, *.localhost (also with a trailing dot), 127.x, ::1, 0.0.0.0 and their IPv4-mapped forms. */
const LOOPBACK = { test: (host) => { const h = String(host).replace(/\.$/, ''); return LOOPBACK_RE.test(h) || /\.localhost$/i.test(h); } };

/** The fixed text for live urls that are missing, not http(s) or loopback (never the value), or null when they are fine. */
export function liveUrlsProblem(liveUrls) {
  for (const k of URL_KEYS) {
    try {
      const u = new URL(String(liveUrls?.[k]));
      if (/^https?:$/.test(u.protocol) && !LOOPBACK.test(u.hostname)) continue;
    } catch { /* not a URL */ }
    return 'LIVE_PLATFORM_URL, LIVE_MOCKS_URL, LIVE_BUILDER_URL and LIVE_OPS_URL must each be an http(s) URL that is not a loopback host (not 127.0.0.1 or localhost)';
  }
  return null;
}

function checkUrls(boxUrls, liveUrls) {
  for (const k of URL_KEYS) {
    if (typeof boxUrls?.[k] !== 'string' || !boxUrls[k]) throw new Error(`boxUrls.${k} is missing`);
    let u;
    try {
      u = new URL(String(liveUrls?.[k]));
    } catch {
      throw new Error(`liveUrls.${k} is missing or not a URL`);
    }
    if (!/^https?:$/.test(u.protocol) || LOOPBACK.test(u.hostname)) throw new Error(`liveUrls.${k} must be an http(s) URL that is not a loopback host`);
  }
}

/** JS mirror of the URL rewrite in live-after-restore.sql: each box URL replaced by its live one, in strings, and in JSON through its text form. */
export function rewriteUrls(value, boxUrls, liveUrls) {
  checkUrls(boxUrls, liveUrls);
  // longest box url first, so a url that is a prefix of another (a port 5570 inside 55703) cannot clip it; live-after-restore.sql does the same
  const order = [...URL_KEYS].sort((a, b) => trimSlash(boxUrls[b]).length - trimSlash(boxUrls[a]).length);
  const swap = (s) => order.reduce((t, k) => t.split(trimSlash(boxUrls[k])).join(trimSlash(liveUrls[k])), s);
  if (typeof value === 'string') return swap(value);
  if (value === null || value === undefined) return value;
  return JSON.parse(swap(JSON.stringify(value)));
}

/** A credential line for psql stdin: refuses anything that is not a Better Auth hash and the public dev hash. The hash never goes into -v. */
export function pwHashLine(hash) {
  if (typeof hash !== 'string' || !hash) throw new Error('wb_pwhash is required: hash the private demo password first');
  if (hash === DEV_PASSWORD_HASH) throw new Error('wb_pwhash is the public dev password hash: refusing');
  if (!/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(hash)) throw new Error('wb_pwhash is not a Better Auth hash');
  return `\\set wb_pwhash '${hash}'\n`;
}

/**
 * The stdin of the after-restore psql run, in this order: the best-effort logging switch-off, the role, a temp table and the hash as COPY data.
 * A login that may not set log_statement (Cloud SQL's `postgres`) gets a warning instead of a failure, like silenceLogging in scripts/lib/db/create.mjs.
 * Because that switch-off can be refused, the hash is never part of a statement's text: `copy wb_pw from stdin` is logged without its data rows
 * (log_statement=all and log_min_duration_statement=0 show only the COPY command), and live-after-restore.sql reads the hash from the temp table.
 */
export function afterRestoreInput(hash) {
  pwHashLine(hash); // validates: not the dev hash, a Better Auth hash (hex and one colon: nothing COPY text would escape)
  return [
    'do $$ begin',
    "  perform set_config('log_statement', 'none', true);",
    "  perform set_config('log_min_error_statement', 'panic', true);",
    'exception when insufficient_privilege then',
    "  raise warning 'this login may not set log_statement: the statement text never holds the hash (it is COPY data), but check the server log for it';",
    'end $$;',
    'set local role wb_owner;',
    'create temp table wb_pw (h text) on commit drop;',
    'copy wb_pw from stdin;',
    hash,
    '\\.',
    '',
  ].join('\n');
}

/**
 * The psql `-v` variables of live-after-restore.sql. `pwHash` is validated (see pwHashLine) but NOT returned: it goes to psql on stdin.
 */
export function afterRestoreVars({ boxUrls, liveUrls, pwHash }) {
  pwHashLine(pwHash);
  checkUrls(boxUrls, liveUrls);
  return {
    box_urls: JSON.stringify(URL_KEYS.map((k) => boxUrls[k])),
    live_urls: JSON.stringify(URL_KEYS.map((k) => liveUrls[k])),
    url_columns: JSON.stringify(URL_COLUMNS),
  };
}

// ---- box scan --------------------------------------------------------------------------------------------------------------

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');

/** The POSIX / JS regular expression of a box value: a manifest box URL, or `127.0.0.1:5` / `localhost:5` and four digits (a stack port). */
export function boxScanPattern(boxUrls) {
  for (const k of URL_KEYS) if (typeof boxUrls?.[k] !== 'string' || !boxUrls[k]) throw new Error(`boxUrls.${k} is missing`);
  return [...URL_KEYS.map((k) => reEscape(trimSlash(boxUrls[k]))), '127\\.0\\.0\\.1:5[0-9]{4}', 'localhost:5[0-9]{4}'].join('|');
}

/**
 * Every text-like column of every user table, one row per column holding a match: `$1` is boxScanPattern, `$2` false for the platform
 * schemas (run as wb_owner) and true for the per-workspace `data_*` schemas (run as wb_ddl, which owns them). `sample` is the match
 * itself (a URL), never the value around it.
 * Covered: text, varchar, bpchar, name, citext, json, jsonb, their arrays, and DOMAINS over any of them (the recursive `ty` follows typbasetype).
 * OUT OF SCOPE, deliberately: enum labels (a fixed vocabulary), bytea (binary, not a place a url is written), and materialized views
 * (relkind 'm' is not scanned; they are derived and refreshed from the tables above).
 */
export const BOX_SCAN_SQL = `
with recursive ty(root, cur) as (
  select oid, oid from pg_type
  union all
  select ty.root, t.typbasetype from ty join pg_type t on t.oid = ty.cur where t.typtype = 'd'
)
select table_name as "table", column_name as "column", sample from (
  select n.nspname || '.' || c.relname as table_name, a.attname as column_name,
    (xpath('/*/row/s/text()', query_to_xml(format(
      'select substring(%1$I::text from %4$L) as s from %2$I.%3$I where %1$I::text ~ %4$L limit 1',
      a.attname, n.nspname, c.relname, $1::text), false, false, '')))[1]::text as sample
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid
  join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
    and exists (select 1 from ty join pg_type x on x.oid = ty.cur
      where ty.root = a.atttypid
        and x.typname in ('text', 'varchar', 'bpchar', 'name', 'citext', 'json', 'jsonb', '_text', '_varchar', '_bpchar', '_name', '_citext', '_json', '_jsonb'))
    and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and n.nspname !~ '^pg_'
    and (n.nspname like 'data\\_%') = $2::boolean
) s where sample is not null
order by 1, 2`;

/** One line per column that still holds a box value (empty = clean). */
export function boxValueProblems(rows) {
  return rows.map((r) => `${r.table}.${r.column} still holds a box value: ${String(r.sample).slice(0, 60)}`);
}

// ---- files -----------------------------------------------------------------------------------------------------------------

const BUCKET_ENV = Object.freeze({ 'table-files': 'GCS_BUCKET_TABLE_FILES', 'inflow-imports': 'GCS_BUCKET_INFLOW_IMPORTS' });

/**
 * Where each file of files.tar goes. An entry is `<bucket>/<path>` (a leading `./` and directory entries are ignored). With
 * STORAGE_BACKEND=gcs the destination is `gs://<the env bucket>/<path>`, with local it is `<STORAGE_LOCAL_DIR>/<bucket>/<path>`.
 * An unknown bucket, a missing env bucket or an unsafe path throws.
 */
export function filesPlan(entries, env) {
  const backend = env.STORAGE_BACKEND;
  if (backend !== 'gcs' && backend !== 'local') throw new Error('STORAGE_BACKEND must be gcs or local');
  if (backend === 'local' && !env.STORAGE_LOCAL_DIR) throw new Error('STORAGE_LOCAL_DIR is required when STORAGE_BACKEND=local');
  const out = [];
  for (const raw of entries) {
    const entry = raw.replace(/^(\.\/)+/, '');
    if (entry === '' || entry === '.') continue;
    const isDir = entry.endsWith('/');
    const name = isDir ? entry.replace(/\/+$/, '') : entry;
    // directory entries are validated like files: a `..` or absolute directory is as unsafe as a file
    if (name === '' || name.startsWith('/') || name.split('/').some((s) => s === '..' || s === '.' || s === '') || /[\\\0\n\r]/.test(name)) throw new Error(`unsafe path in files.tar: ${JSON.stringify(raw)}`);
    if (isDir) {
      const top = name.split('/')[0];
      if (!Object.hasOwn(BUCKET_ENV, top)) throw new Error(`unknown storage bucket ${top} in files.tar (entry ${JSON.stringify(raw)})`);
      continue;
    }
    const slash = entry.indexOf('/');
    const bucket = slash < 0 ? entry : entry.slice(0, slash);
    const key = slash < 0 ? '' : entry.slice(slash + 1);
    if (!Object.hasOwn(BUCKET_ENV, bucket) || !key) throw new Error(`unknown storage bucket ${bucket} in files.tar (entry ${JSON.stringify(raw)})`);
    if (backend === 'gcs') {
      const name = env[BUCKET_ENV[bucket]];
      if (!name) throw new Error(`${BUCKET_ENV[bucket]} is required for the ${bucket} files`);
      out.push({ from: entry, to: `gs://${name}/${key}` });
    } else {
      out.push({ from: entry, to: `${env.STORAGE_LOCAL_DIR.replace(/\/+$/, '')}/${bucket}/${key}` });
    }
  }
  return out;
}

// ---- marker ----------------------------------------------------------------------------------------------------------------

const MARKER = Object.freeze({ demo: 'demoSeed', 'sample-ops': 'sampleOpsSeed' });

/** The seed marker of the world's workspace (`settings` is its jsonb) must say complete. */
export function markerProblems({ world, settings }) {
  const key = MARKER[world];
  if (!key) return [`unknown world ${JSON.stringify(world)}: no seed marker to check`];
  return settings?.[key] === 'complete' ? [] : [`workspace settings.${key} is ${JSON.stringify(settings?.[key] ?? null)}, not "complete": the seed did not finish`];
}

/** Every workspace must have the system account "@external" after a restore (a restore of an older snapshot has none). `missing` is the slugs of the workspaces without it. */
export function systemAccountProblems({ missing }) {
  return missing.length ? [`workspaces without the system account @external: ${missing.join(', ')}`] : [];
}

// ---- the runner ------------------------------------------------------------------------------------------------------------

/**
 * `world` may be a function (the manifest is read by the first step). Runs RESTORE_STEPS in order with `steps[name](ctx)`, timing each. Every step must exist before the first one runs. The first throw
 * stops the run: later steps are never called, `writeResult` gets `{ ok: false, failedStep, error }` and the error names the step.
 * On success `writeResult` gets `{ sha, world, startedAt, finishedAt, seconds, steps: { <name>: seconds }, stepMs: { <name>: milliseconds }, ok: true }` and it is returned.
 */
export async function runRestore({ sha, world, steps, ctx = {}, clock = Date.now, writeResult = () => {}, log = () => {}, beforeOk = async () => {}, finalCheck = async () => [] }) {
  const missing = RESTORE_STEPS.filter((n) => typeof steps?.[n] !== 'function');
  if (missing.length) throw new Error(`live-restore: no implementation for step(s) ${missing.join(', ')}; nothing was run`);
  const t0 = clock();
  const timings = {};
  const stepMs = {}; // milliseconds per step that ran (names and numbers only)
  const result = () => ({ sha, world: typeof world === 'function' ? world() : world, startedAt: new Date(t0).toISOString(), finishedAt: new Date(clock()).toISOString(), seconds: Math.round((clock() - t0) / 1000), steps: timings, stepMs });
  // restore.json and the thrown message carry the step and a fixed class only, never an error message (it could echo a value); `detail` of a StepFailure is logged
  // `finalCheck` returns the temporary privileges (fixed texts, no values) that are STILL granted: it runs on every path, and anything it
  // reports is in restore.json (grantsLeft), in the log, and makes the run fail even when every step passed.
  const grants = async () => {
    try {
      return await finalCheck();
    } catch {
      return ['could not verify that the temporary grants are gone'];
    }
  };
  const fail = async (name, e, cls) => {
    const left = cls === 'refused' ? [] : await grants(); // a refusal means nothing ran: nothing was granted
    writeResult({ ...result(), ok: false, failedStep: name, error: cls, ...(left.length ? { grantsLeft: left } : {}) });
    if (e instanceof StepFailure && e.detail) log(`step ${name} failed: ${e.detail}`);
    for (const l of left) log(`WARNING: still granted: ${l}`);
    return new Error(`live-restore: stopped at step ${name} (${cls})${left.length ? '; temporary privileges are still granted (see restore.json)' : ''}`, { cause: e });
  };
  for (const name of RESTORE_STEPS) {
    const s0 = clock();
    log(`step ${name} ...`);
    try {
      await steps[name](ctx);
    } catch (e) {
      stepMs[name] = Math.max(0, clock() - s0);
      timings[name] = Math.round(stepMs[name] / 1000);
      throw await fail(name, e, e instanceof StepFailure ? e.cls : 'error');
    }
    stepMs[name] = Math.max(0, clock() - s0);
    timings[name] = Math.round(stepMs[name] / 1000);
    log(`step ${name} ok (${timings[name]} s)`);
  }
  const left = await grants();
  if (left.length) throw await fail('grants', new StepFailure('grants-left', left.join('; ')), 'grants-left');
  // restored.json (the nonseed baseline) is written BEFORE the run is declared ok: a failed write leaves ok:false and a loud error
  try {
    await beforeOk();
  } catch (e) {
    throw await fail('record', e, 'record-failed');
  }
  const done = { ...result(), ok: true };
  writeResult(done);
  return done;
}
