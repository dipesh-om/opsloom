#!/usr/bin/env node
// Creates the FIRST platform owner, out of band (Track X, Decision Q2; docs/reference/features/platform-admin.md#bootstrap).
//
//   PLATFORM_BOOTSTRAP_DATABASE_URL=postgresql://postgres:...@host:5432/postgres \
//     node scripts/platform-bootstrap.mjs --email <confirmed auth email>
//
// Needing direct database access is the point: it proves infrastructure control, and no HTTP route can create the first owner.
// The URL is a direct connection on the operator's machine (a superuser, or Cloud SQL's `postgres` holding ADMIN on wb_owner), separate from the tests-only DATABASE_URL_ADMIN, and
// the running server never reads it. Nothing here prints the URL or any credential.
//
// In one transaction holding `lock table platform_members in exclusive mode` (so two concurrent runs cannot both pass the
// check), it
//   1. refuses with "platform owner already exists" (exit 1) when any platform_owner row exists;
//   2. refuses an email with no identity.users row, no profile, or an unconfirmed address (exit 1);
//   3. inserts the platform_owner row and writes `platform.bootstrap` to platform_audit_log (actor null,
//      data {via: 'cli', host, osUser}).
// Exit codes: 0 created, 1 refused or failed, 2 bad usage.

import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--email') out.email = argv[++i];
    else if (argv[i].startsWith('--email=')) out.email = argv[i].slice('--email='.length);
    else return { error: `unknown argument ${argv[i]}` };
  }
  return out;
}

const req = createRequire(import.meta.url);
const pgParse = createRequire(req.resolve('pg'))('pg-connection-string').parse;

/**
 * The same rule as the create-user tool (apps/server/src/modules/identity/create-user.ts, `pgTarget`): the host and the TLS verdict are
 * read by pg's own parser, so this cannot disagree with the connection that is made. A loopback host or a unix socket may be plain;
 * any other host needs exactly one `sslmode=verify-ca|verify-full` with `uselibpqcompat=true`, no `ssl=`, and certificate checking on.
 * Anything pg cannot parse (including an unreadable `sslrootcert`), a repeated `host` or a `hostaddr` is refused.
 */
export function tlsProblem(url, pgHost = process.env.PGHOST) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'the database URL is not valid';
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return 'the database URL is not valid';
  if (/\s|%(?![0-9a-fA-F]{2})/.test(url)) return 'the database URL is not valid';
  const query = url.split('#')[0].split('?').slice(1).join('?');
  if (query.split('&').some((kv) => kv.split('=')[0].includes('%'))) return 'the database URL is not valid';
  if (u.searchParams.getAll('host').length > 1 || u.searchParams.has('hostaddr')) return 'the database URL is not valid';
  let cfg;
  try {
    cfg = pgParse(url);
  } catch {
    return 'the database URL is not valid (or its sslrootcert is unreadable)';
  }
  const raw = (cfg.host ?? '').toString().replace(/^\[|\]$/g, '').toLowerCase();
  const host = raw === '' ? (pgHost ? pgHost.toLowerCase() : '') : raw;
  if (host === '' || host.startsWith('/') || host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)) return null;
  const once = u.searchParams.getAll('sslmode').length === 1 && !u.searchParams.has('ssl');
  const compat = u.searchParams.getAll('uselibpqcompat').length === 1 && u.searchParams.get('uselibpqcompat') === 'true';
  const verified = once && compat && (cfg.sslmode === 'verify-ca' || cfg.sslmode === 'verify-full') && typeof cfg.ssl === 'object' && cfg.ssl !== null && cfg.ssl.rejectUnauthorized !== false;
  return verified ? null : 'a remote database needs verified TLS: exactly one sslmode=verify-ca or verify-full, with uselibpqcompat=true and sslrootcert (docs/operations/cloud-sql-baseline.md)';
}

/**
 * Returns `{code, message}`; never throws for an expected refusal.
 *
 * A true superuser does it all as itself. A login that is not (Cloud SQL's `postgres`, a cloudsqlsuperuser member: after the baseline it
 * holds only ADMIN on wb_owner, which owns platform_members and the audit function) gets SET on wb_owner for this run only: the grant,
 * the work as wb_owner (`set local role`) and the revoke are all INSIDE the one transaction, so any refusal, error, dropped connection
 * or kill rolls the grant back, and a success revokes it before the commit. Nothing is left to clean up after the transaction. A login
 * that is wb_owner itself, or already holds SET on it, is not granted anything (and an existing grant is never revoked).
 * The audit row does not depend on the role: actor is null and the data names the OS user and host.
 */
export async function bootstrap({ url, email, host = os.hostname(), osUser = safeUser(), newClient = (u) => new pg.Client({ connectionString: u, application_name: 'wb-platform-bootstrap' }) }) {
  const problem = tlsProblem(url);
  if (problem) return { code: 1, message: `refusing: ${problem}` };
  const client = newClient(url);
  try {
    await client.connect();
  } catch (err) {
    return { code: 1, message: `cannot connect to the database (${err?.code ?? 'error'})` };
  }
  let result;
  try {
    const su = await client.query('select rolsuper from pg_roles where rolname = session_user');
    let mode = 'super';
    if (su.rows[0]?.rolsuper !== true) {
      // PG16+ only (`SET` usage); a superuser never asks, so an older server's superuser path is untouched
      const have = await client.query(`select (session_user = 'wb_owner') as is_owner, pg_has_role(session_user, 'wb_owner', 'SET') as can_set`);
      mode = have.rows[0]?.is_owner === true ? 'owner' : have.rows[0]?.can_set === true ? 'has-set' : 'grant';
    }
    result = await run(client, { email, host, osUser, mode });
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    result = { code: 1, message: `bootstrap failed (${err?.code ?? 'error'})` };
  } finally {
    await client.end().catch(() => undefined);
  }
  return result;
}

async function run(client, { email, host, osUser, mode }) {
  await client.query('begin');
  if (mode === 'grant') await client.query('grant wb_owner to session_user with set true, inherit false');
  if (mode === 'grant' || mode === 'has-set') await client.query('set local role wb_owner');
  await client.query(`set local lock_timeout = '5s'`);
  await client.query('lock table public.platform_members in exclusive mode');
  const owners = await client.query(`select 1 from public.platform_members where role = 'platform_owner' limit 1`);
  if (owners.rowCount > 0) {
    await client.query('rollback');
    return { code: 1, message: 'platform owner already exists' };
  }
  const u = await client.query(
    `select u.id, u.email_verified as confirmed, (p.id is not null) as has_profile
     from identity.users u left join public.profiles p on p.id = u.id
     where lower(u.email::text) = $1
     order by u.created_at, u.id
     limit 1`,
    [email],
  );
  if (u.rowCount === 0) {
    await client.query('rollback');
    return { code: 1, message: 'no user has that email' };
  }
  const { id, confirmed, has_profile: hasProfile } = u.rows[0];
  if (!confirmed) {
    await client.query('rollback');
    return { code: 1, message: 'that email is not confirmed' };
  }
  if (!hasProfile) {
    await client.query('rollback');
    return { code: 1, message: 'that user has no profile' };
  }
  await client.query(`insert into public.platform_members (user_id, role, granted_by) values ($1, 'platform_owner', null)`, [id]);
  await client.query(
    `select private.platform_audit_insert(null, 'platform.bootstrap', 'platform_member', $1, null, null, $2::jsonb, $3, null)`,
    [id, JSON.stringify({ via: 'cli', host, osUser }), `bootstrap-${randomUUID()}`],
  );
  if (mode === 'grant') {
    await client.query('reset role'); // the revoke is the login's own statement, not wb_owner's
    await client.query('revoke wb_owner from session_user');
  }
  await client.query('commit');
  return { code: 0, message: `platform owner created for ${email}` };
}

function safeUser() {
  try {
    return os.userInfo().username;
  } catch {
    return 'unknown';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.PLATFORM_BOOTSTRAP_DATABASE_URL;
  const email = typeof args.email === 'string' ? args.email.trim().toLowerCase() : '';
  if (args.error || !email || !email.includes('@')) {
    console.error(`${args.error ? `${args.error}\n` : ''}usage: PLATFORM_BOOTSTRAP_DATABASE_URL=<direct url: a superuser, or the Cloud SQL postgres login> node scripts/platform-bootstrap.mjs --email <confirmed auth email>`);
    process.exit(2);
  }
  if (!url) {
    console.error('PLATFORM_BOOTSTRAP_DATABASE_URL is required (a direct connection; the server never reads it)');
    process.exit(2);
  }
  const r = await bootstrap({ url, email });
  (r.code === 0 ? console.log : console.error)(r.message);
  process.exit(r.code);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
