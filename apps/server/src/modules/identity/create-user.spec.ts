import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { createVerifiedUser, dbHostRule, isLocalDbUrl, parseAdminDbHosts } from './create-user';
import type { IdentityConfig } from './identity.config';

// The connection guard is exercised with a fake driver: nothing here opens a socket (the listed host is a real private IP).
jest.mock('pg', () => ({ Client: jest.fn() }));
const fakeLogin = (u: string, su: boolean) => (Client as unknown as jest.Mock).mockImplementation(() => ({
  connect: async () => undefined,
  query: async () => ({ rows: [{ u, su }] }),
  end: async () => undefined,
}));

describe('[security] first-admin tool: local database guard', () => {
  test('loopback hosts and unix sockets are local', () => {
    for (const u of ['postgresql://wb_auth:x@127.0.0.1:5432/postgres', 'postgresql://wb_auth:x@localhost/postgres', 'postgresql://wb_auth:x@[::1]:5432/postgres', 'postgresql://wb_auth:x@127.5.5.5/db', 'postgresql://wb_auth@%2Fvar%2Frun%2Fpostgresql/postgres']) {
      expect(isLocalDbUrl(u)).toBe(true);
    }
  });
  test('an empty host follows PGHOST: local only when PGHOST is unset or local', () => {
    expect(isLocalDbUrl('postgresql:///postgres', undefined)).toBe(true);
    expect(isLocalDbUrl('postgresql:///postgres', '/var/run/postgresql')).toBe(true);
    expect(isLocalDbUrl('postgresql:///postgres', 'db.example.com')).toBe(false);
    expect(isLocalDbUrl('postgresql://wb_auth@%2Fvar%2Frun%2Fpostgresql/postgres', 'db.example.com')).toBe(true);
    expect(isLocalDbUrl('postgresql://wb_auth@db.example.com/postgres', '/var/run/postgresql')).toBe(false);
  });
  test('anything else is refused', () => {
    for (const u of ['postgresql://wb_auth:x@db.example.com:5432/postgres', 'postgresql://wb_auth:x@10.0.0.5/postgres', 'postgresql://wb_auth:x@127.0.0.1.evil.com/postgres', 'postgresql://wb_auth:x@localhost.evil.com/postgres', 'not a url', '']) {
      expect(isLocalDbUrl(u)).toBe(false);
    }
  });
});

describe('[security] first-admin tool: WB_ADMIN_DB_HOSTS allow-list', () => {
  // pg's parser reads the CA file, so the tests need one that exists (any content)
  const caFile = join(mkdtempSync(join(tmpdir(), 'wb-ca-')), 'ca.pem');
  writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
  const tls = `uselibpqcompat=true&sslmode=verify-ca&sslrootcert=${caFile}`;
  const cloud = `postgresql://wb_auth:x@10.2.80.2:5432/workflow_builder?${tls}`;
  const allowed = (url: string, list: string | undefined, pgHost?: string) => dbHostRule(url, list, pgHost).allowed;

  test('refused by default (unset or empty list); loopback still passes and says why', () => {
    expect(allowed(cloud, undefined)).toBe(false);
    expect(allowed(cloud, '')).toBe(false);
    expect(dbHostRule('postgresql://wb_auth:x@127.0.0.1/db', undefined)).toEqual({ allowed: true, rule: 'loopback or unix socket' });
  });
  test('allowed when the exact host is listed, and the rule names the host only', () => {
    const r = dbHostRule(cloud, '10.2.80.2', undefined);
    expect(r).toEqual({ allowed: true, rule: 'allow-list WB_ADMIN_DB_HOSTS (host 10.2.80.2, verified TLS)' });
    expect(JSON.stringify(r)).not.toMatch(/wb_auth|:x@|workflow_builder/);
    expect(allowed(cloud, ' 10.2.80.6 , 10.2.80.2 ')).toBe(true);
    expect(allowed(`postgresql://wb_auth:x@Db.Internal/db?${tls}`, 'db.INTERNAL')).toBe(true);
  });
  test('a host that is not listed is refused', () => {
    expect(allowed(cloud, '10.2.80.6')).toBe(false);
    expect(allowed(cloud, '10.2.80.20,10.2.80.')).toBe(false);
    expect(allowed(cloud, '10.2.80.22')).toBe(false);
  });
  test('wildcards and empty entries never match', () => {
    for (const list of ['*', '*.2', '10.2.*', '10.2.80.*', '.', ',', ' , ,', '%', '0.0.0.0/0', '10.2.80.2:5432', 'http://10.2.80.2', 'a@10.2.80.2']) {
      expect(allowed(cloud, list)).toBe(false);
    }
    expect(parseAdminDbHosts('*, ,10.2.80.2,,10.*')).toEqual(['10.2.80.2']);
  });
  test('the parsed URL host is compared, never a substring or the userinfo', () => {
    for (const u of [
      'postgresql://wb_auth:x@10.2.80.2.evil.example/db',
      'postgresql://wb_auth:x@evil10.2.80.2/db',
      'postgresql://10.2.80.2@evil.example/db',
      'postgresql://10.2.80.2:x@evil.example:5432/db',
      'postgresql://wb_auth:x@evil.example/db?x=10.2.80.2',
      'postgresql://wb_auth:x@evil.example/10.2.80.2',
      'postgresql://wb_auth:x@evil.example/db#10.2.80.2',
    ]) {
      expect(allowed(u, '10.2.80.2')).toBe(false);
    }
  });
  test('case and trailing-dot variants cannot bypass it', () => {
    expect(allowed('postgresql://wb_auth:x@10.2.80.2./db', '10.2.80.2')).toBe(false);
    expect(allowed('postgresql://wb_auth:x@10.2.80.2./db', '10.2.80.2.')).toBe(false);
    expect(allowed('postgresql://wb_auth:x@db.internal./db', 'db.internal')).toBe(false);
    expect(allowed(`postgresql://wb_auth:x@DB.INTERNAL/db?${tls}`, 'db.internal')).toBe(true);
    expect(allowed('postgresql://wb_auth:x@10.2.80.2%2e/db', '10.2.80.2')).toBe(false);
  });
  test('?host= and PGHOST are the real destination: they are what is compared', () => {
    expect(allowed('postgresql://wb_auth:x@127.0.0.1/db?host=10.9.9.9', '10.2.80.2')).toBe(false);
    expect(allowed(`postgresql://wb_auth:x@127.0.0.1/db?host=10.2.80.2&${tls}`, '10.2.80.2')).toBe(true);
    expect(allowed('postgresql://wb_auth:x@10.2.80.2/db?host=10.9.9.9', '10.2.80.2')).toBe(false);
    expect(allowed('postgresql:///db', '10.2.80.2', '10.9.9.9')).toBe(false);
    expect(allowed(`postgresql:///db?${tls}`, '10.2.80.2', '10.2.80.2')).toBe(true);
    expect(allowed('postgresql:///db?host=%2Ftmp', '10.2.80.2')).toBe(true); // a socket dir is local anyway
    expect(allowed('not a url', '10.2.80.2')).toBe(false);
  });
  test('a repeated ?host= or a hostaddr is refused: pg connects to the last host, the guard must not see another', () => {
    expect(allowed('postgresql://wb_auth:x@127.0.0.1/db?host=127.0.0.1&host=10.9.9.9', undefined)).toBe(false);
    expect(allowed(`postgresql://wb_auth:x@127.0.0.1/db?host=10.2.80.2&host=10.9.9.9&${tls}`, '10.2.80.2')).toBe(false);
    expect(allowed(`postgresql://wb_auth:x@127.0.0.1/db?host=10.9.9.9&host=10.2.80.2&${tls}`, '10.2.80.2')).toBe(false);
    expect(allowed('postgresql://wb_auth:x@127.0.0.1/db?hostaddr=10.9.9.9', undefined)).toBe(false);
    expect(isLocalDbUrl('postgresql://wb_auth:x@127.0.0.1/db?host=/tmp&host=10.9.9.9')).toBe(false);
  });
  test('only the postgres:// and postgresql:// schemes: socket:, tcp:, http: are refused (pg makes a TCP connection for socket:)', () => {
    for (const u of ['socket:10.9.9.9', 'socket:evil.example?host=/tmp', 'socket:///tmp', 'tcp://127.0.0.1/db', 'http://127.0.0.1/db', 'file:///tmp/x', 'postgresqls://127.0.0.1/db', '//127.0.0.1/db']) {
      expect(isLocalDbUrl(u)).toBe(false);
      expect(allowed(`${u}${u.includes('?') ? '&' : '?'}${tls}`, '10.9.9.9,evil.example,127.0.0.1')).toBe(false);
    }
    expect(isLocalDbUrl('postgres://wb_auth:x@127.0.0.1/db')).toBe(true);
  });
  test('the guard reads the same host as pg: pg-connection-string agrees on every accepted URL', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { parse } = require('pg-connection-string') as { parse: (u: string) => { host: string | null } };
    const urls = [cloud, 'postgresql://wb_auth:x@127.0.0.1:5/db', 'postgresql://wb_auth@%2Fvar%2Frun%2Fpostgresql/db', 'postgres://wb_auth:x@[::1]/db', `postgresql://wb_auth:x@127.0.0.1/db?host=10.2.80.2&${tls}`, 'postgresql://wb_auth:x@localhost/db?host=/tmp'];
    for (const u of urls) {
      const host = parse(u).host ?? '';
      expect(dbHostRule(u, '10.2.80.2', undefined).allowed).toBe(host === '10.2.80.2' || /^(localhost|::1|127\.\d+\.\d+\.\d+|\/.*)$/.test(host));
    }
    // and the URLs pg would send elsewhere than they look are all refused
    for (const u of ['postgresql://wb_auth:x@127.0.0.1/db?host=127.0.0.1&host=10.9.9.9', 'socket:10.9.9.9']) {
      expect(isLocalDbUrl(u)).toBe(false);
      expect(parse(u).host).toBe('10.9.9.9');
    }
  });
  test('D1: pg re-encodes the URL when it has a space or a bad % escape; an encoded key must never read differently', () => {
    const urls = [
      'postgresql://u:p@10.9.9.9/db?h%6Fst=127.0.0.1&x=%zz',
      `postgresql://u:p@10.9.9.9/db?h%6Fst=10.2.80.2&x=%zz&${tls}`,
      'postgresql://u:p@10.9.9.9/db?sslm%6Fde=verify-full&x=%zz',
      'postgresql://u:p@10.9.9.9/db?h%6Fst=127.0.0.1',
      'postgresql://u:p@10.9.9.9/db?host=127.0.0.1&x=a b',
      'postgresql://u:p@10.9.9.9/db?host=127.0.0.1&x=%',
      'postgresql://u:p@10.9.9.9/db?host=127.0.0.1&x=%4',
      'postgresql://u:p@10.9.9.9/db?host=127.0.0.1&x=%2',
      'postgresql://u:p@10.9.9.9/db?host=127.0.0.1\t',
      'postgresql://u:p@10.9.9.9/db?host=127.0.0.1&%68ost=10.9.9.9',
    ];
    for (const u of urls) {
      expect(dbHostRule(u, '10.2.80.2,10.9.9.9', undefined).allowed).toBe(false);
      expect(isLocalDbUrl(u)).toBe(false);
    }
    expect(allowed('postgresql://u:p@10.2.80.2/db?sslm%6Fde=verify-full', '10.2.80.2')).toBe(false);
  });
  test('fuzz: the guard against pg\'s own resolution (ConnectionParameters): whatever it allows is what pg will really use', () => {
    const pgDir = createRequire(require.resolve('pg'));
    const ConnectionParameters = pgDir('pg/lib/connection-parameters') as new (c: string) => { host: string; ssl: unknown };
    const hosts = '10.2.80.2,db.internal';
    const odd = [
      cloud, `postgresql://u:p@db.internal/db?${tls}`, 'postgresql://u:p@127.0.0.1/db', 'postgresql://u:p@localhost:5/db', 'postgresql://u@[::1]/db', 'postgresql:///db', 'postgresql://u@%2Ftmp/db',
      'postgresql://u:p@10.9.9.9/db', 'postgresql://u:p@10.9.9.9/db?host=10.2.80.2', 'postgresql://u:p@127.0.0.1/db?host=10.9.9.9', `postgresql://u:p@127.0.0.1/db?host=10.9.9.9&${tls}`,
      'postgresql://u:p@10.9.9.9/db?host=127.0.0.1&host=10.9.9.9', 'postgresql://u:p@10.9.9.9/db?host=%31%32%37.0.0.1', 'postgresql://u:p@10.9.9.9/db?HOST=127.0.0.1', 'postgresql://u:p@10.9.9.9/db?Host=127.0.0.1',
      'postgresql://u:p@10.9.9.9/db?h%6Fst=127.0.0.1&x=%zz', 'postgresql://u:p@10.9.9.9/db?host=127.0.0.1&x=a%20b', 'postgresql://u:p@10.9.9.9/db?host=127.0.0.1&x=a b', 'postgresql://u:p@10.9.9.9/db?x=a b&host=127.0.0.1',
      'postgresql://u:p@ 127.0.0.1/db', 'postgresql://u:p@127.0.0.1 /db', 'postgresql://u:p@10.9.9.9/db?host=127.0.0.1#frag', 'postgresql://u:p@10.9.9.9/db#?host=127.0.0.1', 'postgresql://u:p@10.9.9.9/db?host=',
      'postgresql://u:p@/db', 'postgresql://u:p@@127.0.0.1/db', 'postgresql://u:p@10.9.9.9@127.0.0.1/db', 'postgresql://u:p@127.0.0.1@10.9.9.9/db', 'postgresql://127.0.0.1:5432@10.9.9.9/db', 'postgresql://u:p@127.0.0.1:5432,10.9.9.9:5432/db',
      'postgresql://u:p@127.0.0.1,10.9.9.9/db', 'postgresql://u:p@10.9.9.9,127.0.0.1/db', 'postgresql://u:p@127.0.0.1%2c10.9.9.9/db', 'postgresql://u:p@LOCALHOST/db', 'postgresql://u:p@127.0.0.1./db', 'postgresql://u:p@localhost./db', 'postgresql://u:p@0x7f.1/db', 'postgresql://u:p@2130706433/db', 'postgresql://u:p@127.1/db', 'postgresql://u:p@0177.0.0.1/db',
      'postgresql://u:p@127.0.0.1\\@10.9.9.9/db', 'postgresql://u:p@10.9.9.9\\@127.0.0.1/db', 'postgresql://u:p@10.9.9.9%00.127.0.0.1/db', 'postgresql://u:p@127.0.0.1%00.evil/db', 'postgres://u:p@127.0.0.1/db?host=/tmp', 'postgres://u:p@10.9.9.9/db?host=/tmp', 'postgresql://u:p@10.9.9.9/db?host=%2Ftmp',
      'socket:10.9.9.9', 'socket:127.0.0.1', 'socket:///tmp?host=10.9.9.9', 'SOCKET:10.9.9.9', 'POSTGRESQL://u:p@10.9.9.9/db?host=127.0.0.1', 'PostgreSQL://u:p@127.0.0.1/db', '/var/run/postgresql db', '/tmp', 'host=127.0.0.1 dbname=x', 'postgresql://u:p@10.2.80.2/db?sslmode=verify-full', 'postgresql://u:p@10.2.80.2/db?sslmode=verify-full&sslmode=disable',
      'postgresql://u:p@10.2.80.2/db?sslmode=disable&sslmode=verify-full', 'postgresql://u:p@10.2.80.2/db?SSLMODE=verify-full', 'postgresql://u:p@10.2.80.2/db?sslmode=verify-full&ssl=0', 'postgresql://u:p@10.2.80.2/db?ssl=0&sslmode=verify-full', 'postgresql://u:p@10.2.80.2/db?sslmode=verify-full&sslrootcert=', 'postgresql://u:p@10.2.80.2/db?sslmode=verify-full&sslnegotiation=direct',
      'postgresql://u:p@10.2.80.2/db?sslmode=verify-full&uselibpqcompat=false', 'postgresql://u:p@10.2.80.2/db?sslmode=verify-full&uselibpqcompat=true', 'postgresql://u:p@10.2.80.2/db?sslm%6Fde=verify-full', `postgresql://u:p@10.2.80.2/db?${tls}&sslmode=no-verify`, `postgresql://u:p@10.2.80.2/db?${tls}&rejectUnauthorized=false`, `postgresql://u:p@10.2.80.2/db?${tls}&ssl=false`,
    ];
    const saved = process.env.PGHOST; delete process.env.PGHOST;
    const warn = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      let accepted = 0;
      for (const u of odd) {
        const r = dbHostRule(u, hosts, undefined);
        if (!r.allowed) continue;
        accepted++;
        let real: { host: string; ssl: unknown };
        try { real = new ConnectionParameters(u); } catch { throw new Error(`guard allowed a URL pg cannot parse: ${u}`); }
        const h = String(real.host).replace(/^\[|\]$/g, '').toLowerCase();
        const local = h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h) || h.startsWith('/');
        const listed = hosts.split(',').includes(h);
        if (!(local || (listed && real.ssl && typeof real.ssl === 'object' && (real.ssl as { rejectUnauthorized?: boolean }).rejectUnauthorized !== false))) {
          throw new Error(`guard allowed ${u} but pg connects to ${h} (ssl ${JSON.stringify(real.ssl)})`);
        }
        if (/10\.9\.9\.9/.test(h)) throw new Error(`guard allowed ${u}`);
      }
      expect(accepted).toBeGreaterThan(5); // the table is not all refusals
    } finally {
      warn.mockRestore();
      if (saved !== undefined) process.env.PGHOST = saved;
    }
  });
  test('a remote host needs verified TLS: sslmode verify-ca / verify-full exactly once, no ssl= override', () => {
    const base = 'postgresql://wb_auth:x@10.2.80.2:5432/db';
    for (const q of ['', '?sslmode=disable', '?sslmode=require', '?sslmode=prefer', '?sslmode=allow', '?sslmode=no-verify', '?ssl=true', '?ssl=false', '?sslmode=verify-ca&sslmode=disable', '?sslmode=disable&sslmode=verify-full', '?sslmode=verify-full&ssl=false', '?sslmode=VERIFY-FULL']) {
      expect(dbHostRule(base + q, '10.2.80.2', undefined)).toEqual({ allowed: false, reason: 'tls' });
    }
    expect(allowed(`${base}?sslmode=verify-full`, '10.2.80.2')).toBe(true);
    expect(allowed(`${base}?${tls}`, '10.2.80.2')).toBe(true);
    // loopback is unchanged: no TLS needed
    expect(allowed('postgresql://wb_auth:x@127.0.0.1/db', undefined)).toBe(true);
  });
  test('the list never relaxes the other guards: a listed host still has to be wb_auth and not a superuser (connection checks run after it)', async () => {
    const cfg = { secret: 's'.repeat(32), dbUrl: `postgresql://wb_auth:x@10.2.80.2:1/db?${tls}`, baseURL: 'http://127.0.0.1:3003', issuer: 'x', trustedOrigins: [], secureCookies: false } as unknown as IdentityConfig;
    const input = { email: 'a@example.com', name: 'A', password: 'long-enough-password' };
    // validation guards still apply with a listed host
    expect((await createVerifiedUser(cfg, { ...input, email: 'nope' }, { WB_ADMIN_DB_HOSTS: '10.2.80.2' })).message).toMatch(/valid --email/);
    expect((await createVerifiedUser(cfg, { ...input, password: 'short' }, { WB_ADMIN_DB_HOSTS: '10.2.80.2' })).message).toMatch(/password must be/);
    // a refused host never reaches validation or the database
    const r = await createVerifiedUser(cfg, input, { WB_ADMIN_DB_HOSTS: '10.2.80.6' });
    expect(r).toMatchObject({ code: 1 });
    expect(r.message).toMatch(/not a local database/);
    expect(r.hostRule).toBeUndefined();
    const noTls = await createVerifiedUser({ ...cfg, dbUrl: 'postgresql://wb_auth:x@10.2.80.2:1/db' }, input, { WB_ADMIN_DB_HOSTS: '10.2.80.2' });
    expect(noTls).toMatchObject({ code: 1 });
    expect(noTls.message).toMatch(/needs verified TLS/);
    expect(JSON.stringify(noTls)).not.toMatch(/wb_auth:x/);
    // a listed host still has to connect as wb_auth and not as a superuser; the URL never appears in a message
    fakeLogin('postgres', true);
    const su = await createVerifiedUser(cfg, input, { WB_ADMIN_DB_HOSTS: '10.2.80.2' });
    expect(su).toMatchObject({ code: 1, message: 'refusing: AUTH_DB_URL connects as a superuser; use the wb_auth login' });
    fakeLogin('wb_owner', false);
    const other = await createVerifiedUser(cfg, input, { WB_ADMIN_DB_HOSTS: '10.2.80.2' });
    expect(other).toMatchObject({ code: 1, message: 'refusing: AUTH_DB_URL must connect as wb_auth' });
    expect(other.hostRule).toMatch(/allow-list/);
    expect(JSON.stringify([su, other])).not.toMatch(/wb_auth:x|10\.2\.80\.2:1/);
  });
});
