// Helpers for creating a plain-Postgres database from db/bootstrap.sql + the baseline (scripts/db.mjs).
import crypto from 'node:crypto';
import { quoteIdent } from './wipe.mjs';
import { expandPsql } from './psql-vars.mjs';

export const BOOTSTRAP_PASSWORD_VARS = ['wb_owner_password', 'wb_service_password', 'wb_auth_password'];

// `<db>@<host>:<port>` as the flag day passes it.
export function parseDbTarget(arg) {
  const m = /^([A-Za-z0-9_]+)@([^@:\/\s]+):(\d{1,5})$/.exec(arg ?? '');
  if (!m) throw new Error(`expected <db>@<host>:<port>, got ${arg ?? '(nothing)'}`);
  return { db: m[1], host: m[2], port: m[3] };
}

// A superuser URL's credentials, pointed at another database on the host and port the caller names.
export function superUrlFor(superUrl, { db, host, port }) {
  const u = new URL(superUrl);
  u.hostname = host;
  u.port = String(port);
  u.pathname = `/${encodeURIComponent(db)}`;
  return u.toString();
}

// env passwords win; else `fallback` (local dev: a known value) or a random one nobody sees (the flag day rotates).
export function bootstrapVars(env, fallback = null) {
  const out = {};
  for (const v of BOOTSTRAP_PASSWORD_VARS) {
    out[v] = env[v.toUpperCase()] || fallback?.[v] || crypto.randomBytes(24).toString('base64url');
  }
  return out;
}

export function bootstrapSql(source, vars) {
  const missing = BOOTSTRAP_PASSWORD_VARS.filter((v) => !(v in vars));
  if (missing.length) throw new Error(`bootstrap needs ${missing.join(', ')}`);
  return expandPsql(source, vars);
}

const SYSTEM_SCHEMAS = `('information_schema', 'pg_catalog', 'pg_toast', 'public') or n.nspname like 'pg\\_%'`;

// A database is empty when it has no user schema and nothing of ours in public (extensions are allowed in neither).
export async function emptinessProblems(c) {
  const problems = [];
  const { rows: schemas } = await c.query(
    `select nspname from pg_namespace n where not (n.nspname in ${SYSTEM_SCHEMAS}) order by 1`,
  );
  if (schemas.length) problems.push(`schemas: ${schemas.map((r) => r.nspname).join(', ')}`);
  const { rows: objs } = await c.query(
    `select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','f','S') limit 5`,
  );
  if (objs.length) problems.push(`public relations: ${objs.map((r) => r.relname).join(', ')}`);
  const { rows: fns } = await c.query(
    `select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') limit 5`,
  );
  if (fns.length) problems.push(`public functions: ${fns.map((r) => r.proname).join(', ')}`);
  const { rows: ext } = await c.query(`select extname from pg_extension where extname <> 'plpgsql'`);
  if (ext.length) problems.push(`extensions: ${ext.map((r) => r.extname).join(', ')}`);
  return problems;
}

// What `baseline` and `bootstrap` do with their target before bootstrapping: `create` when the database is missing, `problem` (a
// refusal, exit 2) when it exists and is not empty. `m` is a connection to the maintenance database, `connectTo()` opens one to the target.
export async function emptyTargetPlan({ m, t, connectTo }) {
  try {
    await refuseSystemDatabase(m, t.db);
  } catch (e) {
    return { create: false, problem: e.message };
  }
  if (!(await databaseExists(m, t.db))) return { create: true, problem: null };
  const c = await connectTo();
  try {
    const problems = await emptinessProblems(c);
    return { create: false, problem: problems.length ? `${t.db}@${t.host}:${t.port} is not empty (${problems.join('; ')}); refusing` : null };
  } finally {
    await c.end();
  }
}

// Never bootstrap a template database or the maintenance database: every later create database would inherit it.
export async function refuseSystemDatabase(c, db) {
  const { rows } = await c.query('select datistemplate from pg_database where datname = $1', [db]);
  if (db === 'postgres' || rows[0]?.datistemplate) throw new Error(`refusing ${db}: a template or maintenance database`);
}

export async function databaseExists(c, db) {
  const { rows } = await c.query('select 1 from pg_database where datname = $1', [db]);
  return rows.length > 0;
}

// Drop (force) and create, as the superuser; the bootstrap hands ownership to wb_owner.
export async function recreateDatabase(c, db) {
  await c.query(`drop database if exists ${quoteIdent(db)} with (force)`);
  await c.query(`create database ${quoteIdent(db)}`);
}

// bootstrap.sql carries the role passwords as literals: keep them out of the server log. A true superuser can set both
// parameters; a managed-Postgres admin (Cloud SQL's `postgres`, a cloudsqlsuperuser member) cannot (42501): skip with a
// warning, the instance flags decide what is logged. Returns the names that could not be set.
export async function silenceLogging(c, warn = console.warn) {
  const skipped = [];
  for (const [name, value] of [['log_statement', 'none'], ['log_min_error_statement', 'panic']]) {
    try {
      await c.query(`set ${name} = '${value}'`);
    } catch (e) {
      if (e.code !== '42501') throw e;
      skipped.push(name);
    }
  }
  if (skipped.length) {
    warn(`warning: this login may not set ${skipped.join(' and ')} (not a superuser): the role passwords in bootstrap.sql can reach the server log `
      + 'if the instance logs statements or failing statements. Rotate wb_owner, wb_service and wb_auth after the baseline (the flag day does).');
  }
  return skipped;
}

export const MIGRATION_ROLES = ['wb_owner', 'wb_app', 'wb_ddl', 'wb_role_admin'];

// A CREATEROLE non-superuser (Cloud SQL's `postgres`) gets SET on the roles bootstrap.sql grants it only for the bootstrap
// (`alter database ... owner to wb_owner`, `set role wb_owner`). Called as that login with the role reset, once the migrations are done
// (or failed): the grants go again, so the login can no longer SET ROLE to wb_role_admin (only the migration role can). A superuser got
// no grant: nothing to do. The `with set true, inherit false` syntax and the ADMIN-only default for a creator are PG16+; bootstrap.sql
// does not support older servers for a non-superuser (Cloud SQL runs 17) and this does nothing there. What stays is the ADMIN the login
// got when it created the roles (no REVOKE by the same login can remove it): it is what lets it rotate wb_owner's, wb_service's and
// wb_auth's passwords later. It targets session_user: that is the login the grants were made to, whatever role is set right now.
export async function revokeMigrationSet(c) {
  const { rows } = await c.query('select rolsuper, current_setting(\'server_version_num\')::int as v from pg_roles where rolname = session_user');
  if (rows[0].rolsuper || rows[0].v < 160000) return false;
  await c.query(`revoke ${MIGRATION_ROLES.join(', ')} from session_user`);
  return true;
}

// Runs `fn` (bootstrap, migrations, seed) and then, success or not, resets the role and revokes the login's SET grants. A failure of the
// revoke never hides the error of `fn`: it is only warned about (and the docs give the manual revoke); with no earlier error it is thrown.
export async function withMigrationRevoke(c, fn, warn = (m) => console.error(m)) {
  let failed = false;
  try {
    return await fn();
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    await c.query('reset role').catch(() => {});
    try {
      await revokeMigrationSet(c);
    } catch (e) {
      if (!failed) throw e;
      warn(`warning: the bootstrap SET grants may still be in place, the check or revoke failed (${e.message}); see docs/operations/cloud-sql-baseline.md, "A failed baseline"`);
    }
  }
}
