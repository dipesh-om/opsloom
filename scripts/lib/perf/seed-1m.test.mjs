import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, assertLocal, batches } from '../../seed-1m.mjs';

describe('[testing] 1M seeder CLI', () => {
  test('parseArgs applies the defaults', () => {
    assert.deepEqual(parseArgs([]), { rows: 1_000_000, workspace: 'acme', table: 'perf_orders', fresh: false, out: null });
  });

  test('parseArgs reads every flag', () => {
    assert.deepEqual(parseArgs(['--rows', '5000', '--workspace', 'globex', '--table', 'perf_x', '--fresh', '--out', '/tmp/p.json']),
      { rows: 5000, workspace: 'globex', table: 'perf_x', fresh: true, out: '/tmp/p.json' });
    assert.equal(parseArgs(['--rows=250000']).rows, 250000);
  });

  test('parseArgs rejects unknown flags, bad row counts and bad keys', () => {
    assert.throws(() => parseArgs(['--rowz', '1']), /unknown option/);
    assert.throws(() => parseArgs(['--rows', '0']), /--rows/);
    assert.throws(() => parseArgs(['--rows', '1e3']), /--rows/);
    assert.throws(() => parseArgs(['--rows']), /--rows/);
    assert.throws(() => parseArgs(['--table', 'Perf Orders']), /--table/);
    assert.throws(() => parseArgs(['--table', 'perf_customers']), /link target/);
  });

  test('assertLocal refuses non-local hosts', () => {
    assert.doesNotThrow(() => assertLocal('postgresql://postgres:postgres@127.0.0.1:55622/postgres', 'DB_URL'));
    assert.doesNotThrow(() => assertLocal('http://localhost:3003', 'PLATFORM_URL'));
    assert.throws(() => assertLocal('postgresql://postgres:x@db.example.com:5432/postgres', 'DB_URL'), /DB_URL.*not local/);
    assert.throws(() => assertLocal('https://api.example.com', 'PLATFORM_URL'), /PLATFORM_URL.*not local/);
    assert.throws(() => assertLocal('http://127.0.0.1.example.com', 'PLATFORM_URL'), /not local/);
    assert.throws(() => assertLocal('', 'DB_URL'), /DB_URL/);
  });

  test('batches split a range into 100k slices', () => {
    assert.deepEqual(batches(1, 250_000), [[1, 100_000], [100_001, 200_000], [200_001, 250_000]]);
    assert.deepEqual(batches(1, 1000), [[1, 1000]]);
    assert.deepEqual(batches(1001, 1000), []);
    assert.deepEqual(batches(1, 5, 2), [[1, 2], [3, 4], [5, 5]]);
  });
});
