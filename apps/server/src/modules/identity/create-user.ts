import { createRequire } from 'node:module';
import { Client } from 'pg';
import { allowUserCreate, buildAuth } from './auth';
import type { IdentityConfig } from './identity.config';

/** Same bounds as sign-up (Better Auth's emailAndPassword). */
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 128;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isLocalHost = (host: string): boolean => host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('/');

// pg's own connection-string parser, resolved from the pg package itself (the copy the driver will run): the guard decides on exactly
// what the driver will use, never on a second reading of the URL.
const pgParse = createRequire(require.resolve('pg'))('pg-connection-string').parse as (url: string) => { host?: string | null; sslmode?: string; ssl?: unknown };

type PgTarget = { host: string; sslVerified: boolean };

/**
 * What pg will connect to for `url`, or null when the URL must be refused: another scheme than postgres/postgresql, a space or an
 * invalid `%` escape (pg then re-encodes the whole URL), a percent-encoded query key (the two readers could pick different keys),
 * a repeated `host` or a `hostaddr`, or anything pg's own parser cannot read (which includes an unreadable `sslrootcert`).
 * `host` and the TLS verdict come from pg's parser; an empty host is PGHOST's, as in pg.
 */
function pgTarget(url: string, pgHost: string | undefined): PgTarget | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return null;
  if (/[\s]|%(?![0-9a-fA-F]{2})/.test(url)) return null;
  const query = url.split('#')[0].split('?').slice(1).join('?');
  if (query.split('&').some((kv) => kv.split('=')[0].includes('%'))) return null;
  if (u.searchParams.getAll('host').length > 1 || u.searchParams.has('hostaddr')) return null;
  let cfg: ReturnType<typeof pgParse>;
  try {
    cfg = pgParse(url);
  } catch {
    return null;
  }
  const raw = (cfg.host ?? '').toString().replace(/^\[|\]$/g, '').toLowerCase();
  const host = raw === '' ? (pgHost ? pgHost.toLowerCase() : '') : raw;
  const ssl = cfg.ssl as { rejectUnauthorized?: boolean } | boolean | undefined;
  const once = u.searchParams.getAll('sslmode').length === 1 && !u.searchParams.has('ssl'); // stricter than pg (last wins): ambiguity is not verified TLS
  const sslVerified = once && (cfg.sslmode === 'verify-ca' || cfg.sslmode === 'verify-full') && typeof ssl === 'object' && ssl !== null && ssl.rejectUnauthorized !== false;
  return { host, sslVerified };
}

/**
 * An operator tool runs on the database's own machine: a loopback host or a unix-socket directory, never a remote one.
 * An empty host (the driver then uses PGHOST) is local only when PGHOST is unset or itself local.
 */
export function isLocalDbUrl(url: string, pgHost: string | undefined = process.env.PGHOST): boolean {
  const t = pgTarget(url, pgHost);
  return t !== null && (t.host === '' || isLocalHost(t.host));
}

/** A plain DNS name or IPv4 literal: no wildcard, no empty or dotted-off entry, no path, port or userinfo. */
const ADMIN_HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/** Parses WB_ADMIN_DB_HOSTS (comma-separated, exact hosts). Entries that are not plain hosts (`*`, `10.2.*`, empty, `host:5432`, trailing dot) are dropped, never widened. */
export function parseAdminDbHosts(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => ADMIN_HOST_RE.test(h) && !h.includes('..'));
}

export type DbHostRule = { allowed: true; rule: string } | { allowed: false; reason?: 'tls' };

/**
 * Loopback / unix socket always; any other host only when it is listed, exactly, in WB_ADMIN_DB_HOSTS. The host compared is the
 * parsed one, as pg reads it (the URL's real host, or `?host=`, or PGHOST), lower-cased, never a substring: `10.2.80.2.evil.example`,
 * `10.2.80.2@evil.example` and `10.2.80.2.` do not match `10.2.80.2`. The rule names the host only, never the URL.
 */
export function dbHostRule(url: string, adminHosts: string | undefined = process.env.WB_ADMIN_DB_HOSTS, pgHost: string | undefined = process.env.PGHOST): DbHostRule {
  const t = pgTarget(url, pgHost);
  if (!t) return { allowed: false };
  if (t.host === '' || isLocalHost(t.host)) return { allowed: true, rule: 'loopback or unix socket' };
  if (t.host.startsWith('/') || !parseAdminDbHosts(adminHosts).includes(t.host)) return { allowed: false };
  if (!t.sslVerified) return { allowed: false, reason: 'tls' };
  return { allowed: true, rule: `allow-list WB_ADMIN_DB_HOSTS (host ${t.host}, verified TLS)` };
}

/** The most the tool waits on the database after it has connected, and how long it waits for the pool to close once that has run out. */
const DEADLINE_MS = 45_000; // under the CLI's own 60 s kill, so the operator reads which step stalled
const CLOSE_GRACE_MS = 5_000;

/** The tool runs as the Better Auth login (`wb_auth`), never as a superuser or the owner. */
async function connectionProblem(dbUrl: string): Promise<string | null> {
  const client = new Client({ connectionString: dbUrl, application_name: 'wb-create-user', connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    const r = await client.query<{ u: string; su: boolean }>(`select current_user as u, coalesce((select rolsuper from pg_roles where rolname = current_user), false) as su`);
    const { u, su } = r.rows[0];
    if (su) return 'refusing: AUTH_DB_URL connects as a superuser; use the wb_auth login';
    if (u !== 'wb_auth') return 'refusing: AUTH_DB_URL must connect as wb_auth';
    return null;
  } catch {
    return 'cannot connect to the database with AUTH_DB_URL';
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** 0 created (or already there with `ifMissing`), 1 refused or failed, 3 the address already has an account (a rerun can tell). */
export type CreateUserResult = { code: 0 | 1 | 3; message: string; userId?: string; hostRule?: string };

/**
 * First-admin operator tool: makes one verified email + password account (no invitation, no mail), inside
 * `allowUserCreate` so the invite-only create hook admits it. Refuses a non-local database (unless its exact host is in WB_ADMIN_DB_HOSTS), a login that is not wb_auth
 * (or is a superuser), a short password, an address that already has an account (exit 3; `ifMissing` makes a verified one with a password account a no-op). Neither the password nor the database URL is ever returned or logged. The account
 * then becomes platform owner with `scripts/platform-bootstrap.mjs`.
 */
export async function createVerifiedUser(
  cfg: IdentityConfig, input: { email: string; name: string; password: string; ifMissing?: boolean },
  env: { WB_ADMIN_DB_HOSTS?: string; PGHOST?: string } = process.env,
  opts: { deadlineMs?: number } = {},
): Promise<CreateUserResult> {
  const deadlineMs = opts.deadlineMs ?? DEADLINE_MS;
  const email = input.email.trim().toLowerCase();
  const hostRule = dbHostRule(cfg.dbUrl, env.WB_ADMIN_DB_HOSTS, env.PGHOST);
  if (!hostRule.allowed && hostRule.reason === 'tls') {
    return { code: 1, message: 'refusing: a remote AUTH_DB_URL needs verified TLS (sslmode=verify-ca or verify-full, once, with sslrootcert; see docs/operations/cloud-sql-baseline.md)' };
  }
  if (!hostRule.allowed) return { code: 1, message: 'refusing: AUTH_DB_URL is not a local database (loopback or unix socket only; a remote host must be listed in WB_ADMIN_DB_HOSTS)' };
  const { rule } = hostRule;
  if (!EMAIL_RE.test(email)) return { code: 1, hostRule: rule, message: 'a valid --email is required' };
  if (input.password.length < MIN_PASSWORD || input.password.length > MAX_PASSWORD) {
    return { code: 1, hostRule: rule, message: `the password must be ${MIN_PASSWORD}-${MAX_PASSWORD} characters` };
  }
  const problem = await connectionProblem(cfg.dbUrl);
  if (problem) return { code: 1, hostRule: rule, message: problem };
  const rt = await buildAuth(cfg, null);
  // Every database wait below is bounded: a stalled database (a lock, a dropped connection with no reset) used to leave this await open
  // until the caller's own timeout, with nothing saying where. Now it ends as a refusal that names the step, and the pool is let go.
  let stage = 'starting';
  const work = async (): Promise<CreateUserResult> => {
    stage = 'loading the auth context';
    const ctx = await rt.auth.$context;
    stage = 'looking the address up';
    const existing = await ctx.internalAdapter.findUserByEmail(email);
    if (existing) {
      // a rerun (provisioning) with --if-missing is fine when the same verified account is already there
      // a verified address with a password (credential) account is provisioned; an unverified one, or one with no password, is not
      stage = 'reading its accounts';
      const hasPassword = (await ctx.internalAdapter.findAccounts(existing.user.id)).some((a) => a.providerId === 'credential');
      if (input.ifMissing && existing.user.emailVerified && hasPassword) return { code: 0, hostRule: rule, message: `account for ${email} already exists (unchanged)`, userId: existing.user.id };
      return { code: input.ifMissing ? 1 : 3, hostRule: rule, message: 'an account with that email already exists' };
    }
    stage = 'creating the user';
    const user = await allowUserCreate(() =>
      ctx.internalAdapter.createUser({ email, name: input.name.trim() || email.split('@')[0], emailVerified: true }, { method: 'admin' }),
    );
    if (!user) return { code: 1, hostRule: rule, message: 'the account could not be created' };
    try {
      stage = 'saving the password';
      await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: await ctx.password.hash(input.password) });
    } catch (e) {
      await ctx.internalAdapter.deleteUser(user.id).catch(() => undefined);
      throw e;
    }
    return { code: 0, hostRule: rule, message: `account created for ${email}`, userId: user.id };
  };
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<CreateUserResult>((resolve) => {
    timer = setTimeout(() => resolve({ code: 1, hostRule: rule, message: `the database did not answer within ${Math.round(deadlineMs / 1000)} s (while ${stage}); run it again to see whether the account was made` }), deadlineMs);
  });
  const run = work();
  run.catch(() => undefined); // an answer that comes after the deadline is dropped, not an unhandled rejection
  try {
    return await Promise.race([run, expired]);
  } finally {
    clearTimeout(timer);
    // a pool with a query still waiting never ends by itself: give it a moment, then leave it to process exit
    let closeTimer: NodeJS.Timeout | undefined;
    await Promise.race([rt.close().catch(() => undefined), new Promise<void>((r) => { closeTimer = setTimeout(r, CLOSE_GRACE_MS); closeTimer.unref(); })]);
    clearTimeout(closeTimer);
  }
}
