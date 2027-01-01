import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { expireTimers, runCronJob, shiftRowDate, type SqlFn } from './time.ts';

function fake(results: unknown[][]): { sql: SqlFn; calls: { sql: string; params: unknown[] }[] } {
  const calls: { sql: string; params: unknown[] }[] = [];
  const sql = (async (s: string, params: unknown[] = []) => {
    calls.push({ sql: s, params });
    return results.shift() ?? [];
  }) as SqlFn;
  return { sql, calls };
}

describe('[engine] e2e time helpers', () => {
  test('runCronJob runs the call of the system scheduler it names', async () => {
    const { sql, calls } = fake([[], []]);
    await runCronJob('wb_due_timers', sql);
    await runCronJob('wb_due_syncs', sql);
    assert.deepEqual(calls.map((c) => c.sql), ['select private.enqueue_due_timers()', 'select private.enqueue_due_syncs()']);
  });

  test('expireTimers without a key moves every pending timer of the run and returns the count', async () => {
    const { sql, calls } = fake([[{ id: 'a' }, { id: 'b' }]]);
    assert.equal(await expireTimers('run-1', undefined, sql), 2);
    assert.deepEqual(calls[0]!.params, ['run-1']);
    assert.doesNotMatch(calls[0]!.sql, /state_timers/);
  });

  test('expireTimers with a key filters on the state timer key', async () => {
    const { sql, calls } = fake([[{ id: 'a' }]]);
    assert.equal(await expireTimers('run-1', 'pickup_check', sql), 1);
    assert.deepEqual(calls[0]!.params, ['run-1', 'pickup_check']);
    assert.match(calls[0]!.sql, /state_timers where key = \$2/);
  });

  test('shiftRowDate ages one cell of the workspace data schema', async () => {
    const { sql, calls } = fake([[{ s: 'data_ab', t: 't_1', c: 'c_2' }], [{ id: 'r1' }]]);
    assert.equal(await shiftRowDate('table-1', 'r1', 'approved_at', 3, sql), 1);
    assert.deepEqual(calls[0]!.params, ['table-1', 'approved_at']);
    assert.match(calls[1]!.sql, /update data_ab\.t_1 set c_2 = c_2 - make_interval\(days => \$2\) where id = \$1/);
    assert.deepEqual(calls[1]!.params, ['r1', 3]);
  });

  test('shiftRowDate rejects an unknown column', async () => {
    const { sql } = fake([[]]);
    await assert.rejects(() => shiftRowDate('table-1', 'r1', 'nope', 1, sql), /no column nope/);
  });

  test('the default database path refuses a non-loopback URL for every helper', async () => {
    const saved = { DB_URL: process.env.DB_URL, D: process.env.DATABASE_URL_DIRECT, U: process.env.DATABASE_URL };
    process.env.DB_URL = 'postgres://u:p@10.1.2.3:5432/db';
    try {
      await assert.rejects(runCronJob('wb_due_timers'), /refuses a database that is not on this machine/);
      await assert.rejects(expireTimers('run-1'), /refuses a database that is not on this machine/);
      await assert.rejects(shiftRowDate('t', 'r', 'approved_at', 1), /refuses a database that is not on this machine/);
    } finally {
      for (const [k, v] of [['DB_URL', saved.DB_URL], ['DATABASE_URL_DIRECT', saved.D], ['DATABASE_URL', saved.U]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});
