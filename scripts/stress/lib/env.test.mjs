// Stress runner guard: local-target checks and import tiers.
// No stack needed: nothing here opens a network connection.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { assertLocalTargets, assertLocalUrl, importTier, LOAD_PROFILES } from './env.mjs';

const LOCAL = {
  PLATFORM_URL: 'http://localhost:57203',
  DB_URL: 'postgresql://x@127.0.0.1:57222/wb_stress',
};

describe('[testing] stress runner guard', () => {
  test('refuses a non-local target', () =>
    assert.throws(
      () =>
        assertLocalTargets({
          ...LOCAL,
          PLATFORM_URL: 'https://api.example.com',
        }),
      /PLATFORM_URL must point at 127\.0\.0\.1 or localhost/,
    ));

  test('accepts localhost and 127.0.0.1', () =>
    assert.doesNotThrow(() =>
      assertLocalTargets({
        ...LOCAL,
      }),
    ));

  test('import tier defaults by profile; 1m only when explicit', () => {
    assert.equal(importTier('nominal').tier, '100k');
    assert.equal(importTier('load').tier, '200k');
    assert.equal(importTier('stress').tier, '500k');
    assert.equal(importTier('load', '1m').trips, 1_000_000);
    assert.equal(importTier('smoke', '500k').chunks, 100);
  });

  test('names DB_URL when it is not local; SUPABASE_* is no longer read', () => {
    assert.doesNotThrow(() => assertLocalTargets({ ...LOCAL, SUPABASE_URL: 'https://abc.supabase.co' }));
    assert.throws(
      () => assertLocalTargets({ ...LOCAL, DB_URL: 'postgresql://x@db.example.com:5432/postgres' }),
      /stress: DB_URL must point at 127\.0\.0\.1 or localhost/,
    );
  });

  test('a missing, empty or unparseable target is refused, never defaulted', () => {
    for (const bad of [undefined, '', 'not a url', '127.0.0.1:3003']) {
      assert.throws(() => assertLocalTargets({ ...LOCAL, PLATFORM_URL: bad }), /PLATFORM_URL must point/, String(bad));
    }
    const { DB_URL: _dbUrl, ...noDb } = LOCAL;
    assert.throws(() => assertLocalTargets(noDb), /DB_URL must point/);
  });

  test('userinfo, suffix, IPv6 and multi-host tricks are refused', () => {
    for (const bad of [
      'http://127.0.0.1@evil.com',
      'http://localhost:3003@evil.com/',
      'http://localhost.evil.com',
      'http://127.0.0.1.nip.io',
      'http://evil.com/?h=127.0.0.1',
      'http://[::1]:3003',
      'ftp://127.0.0.1/',
      'postgresql://127.0.0.1:3003',
    ]) {
      assert.throws(() => assertLocalUrl('PLATFORM_URL', bad), /PLATFORM_URL must point/, bad);
    }
    for (const bad of [
      'postgresql://x@127.0.0.1,evil.com:57222/postgres',
      'postgresql://x@127.0.0.1:57222/postgres?host=evil.com',
      'postgresql://x@127.0.0.1:57222/postgres?hostaddr=10.0.0.1',
      'postgresql:///postgres', // host-less: pg would fall back to PGHOST / the default socket
      'postgresql://x@/postgres',
      'socket://localhost/var/run/postgresql?db=postgres', // pg ignores the host: a Unix socket
      'http://127.0.0.1:57222/postgres',
      'postgres://u:p@localhost/postgres', // no port: pg defaults to 5432
      'postgres://u:p@localhost:/postgres', // empty port
      'postgres://u:p@localhost:54322/x?port=5432', // pg-connection-string copies query params, port included
      'postgresql://x@127.0.0.1:57222/postgres?PORT=5432',
      'postgresql://x@127.0.0.1:57222/postgres?options=-c%20x',
    ]) {
      assert.throws(() => assertLocalTargets({ ...LOCAL, DB_URL: bad }), /DB_URL must point/, bad);
    }
  });

  test('an explicit port is required on every target; only allowlisted query params pass', () => {
    assert.throws(() => assertLocalUrl('PLATFORM_URL', 'http://127.0.0.1/'), /PLATFORM_URL must point/);
    assert.throws(() => assertLocalUrl('MOCKS_URL', 'http://localhost'), /MOCKS_URL must point/);
    assert.doesNotThrow(() => assertLocalUrl('DB_URL', 'postgresql://x@127.0.0.1:57222/wb?sslmode=disable'));
  });

  test('the shared-stack ports are refused on either target', () => {
    for (const port of ['5432', '6543', '8000', '3001', '3002', '3003', '3004']) {
      assert.throws(() => assertLocalTargets({ ...LOCAL, PLATFORM_URL: `http://127.0.0.1:${port}` }), /PLATFORM_URL uses port/, port);
      assert.throws(() => assertLocalTargets({ ...LOCAL, DB_URL: `postgresql://x@localhost:${port}/postgres` }), /DB_URL uses port/, port);
    }
    assert.doesNotThrow(() => assertLocalTargets({ ...LOCAL, PLATFORM_URL: 'http://127.0.0.1:3005' }));
  });

  test('checks the targets in order PLATFORM_URL, DB_URL', () =>
    assert.throws(() => assertLocalTargets({}), /PLATFORM_URL must point/));

  test('assertLocalUrl covers other local URLs such as MOCKS_URL', () => {
    assert.doesNotThrow(() => assertLocalUrl('MOCKS_URL', 'http://127.0.0.1:57204'));
    assert.throws(() => assertLocalUrl('MOCKS_URL', 'http://mocks.internal:57204'), /^Error: stress: MOCKS_URL must point/);
  });

  test('unknown profile or tier throws', () => {
    assert.deepEqual(LOAD_PROFILES, ['smoke', 'nominal', 'load', 'stress', 'breakpoint', 'soak']);
    assert.throws(() => importTier('spike'), /unknown profile/);
    assert.throws(() => importTier('smoke', '2m'), /unknown rows tier/);
    assert.deepEqual(importTier('soak'), {
      tier: '500k',
      trips: 500_000,
      quality: 50_000,
      deadKm: 100_000,
      challans: 20_000,
      chunks: 100,
    });
    assert.equal(importTier('breakpoint').tier, '500k');
    assert.equal(importTier('smoke').tier, '100k');
  });

});
