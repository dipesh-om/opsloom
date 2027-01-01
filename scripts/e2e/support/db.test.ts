import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { adminSql, closeAdminSql, isLoopbackConnection } from './db.ts';

describe('[builder-ui] e2e admin sql', () => {
  test('without DB_URL or DATABASE_URL_DIRECT it fails with a clear error (and opens nothing)', async () => {
    const saved = { DB_URL: process.env.DB_URL, DATABASE_URL_DIRECT: process.env.DATABASE_URL_DIRECT };
    delete process.env.DB_URL;
    delete process.env.DATABASE_URL_DIRECT;
    try {
      await assert.rejects(adminSql('select 1'), /DB_URL/);
      await closeAdminSql();
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }
  });

  test('only loopback hosts and unix sockets are accepted', () => {
    for (const ok of ['postgres://u:p@127.0.0.1:57922/postgres', 'postgres://u@localhost/db', 'postgres://u@[::1]:5432/db', 'postgres:///db?host=/var/run/postgresql']) assert.equal(isLoopbackConnection(ok), true, ok);
    for (const bad of ['postgres://u:p@10.1.2.3:5432/db', 'postgres://u@my-instance.cloudsql.example.com/db', 'postgres://u@127.0.0.1.evil.com/db', 'postgres:///db?host=10.0.0.1', 'not a url']) assert.equal(isLoopbackConnection(bad), false, bad);
  });

  test('a remote DB_URL is refused before any connection is opened', async () => {
    const saved = process.env.DB_URL;
    process.env.DB_URL = 'postgres://u:p@10.1.2.3:5432/db';
    try {
      await assert.rejects(adminSql('select 1'), /not on this machine/);
    } finally {
      if (saved === undefined) delete process.env.DB_URL;
      else process.env.DB_URL = saved;
    }
  });
});
