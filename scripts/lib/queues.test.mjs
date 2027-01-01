import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { formatStatus, guard, maskUrl, redisRefusal, isLocalHost, parseArgs, redisTarget, REBUILD_SQL } from './queues.mjs';

describe('[platform] queues.mjs helpers', () => {
  test('parseArgs: subcommands and flags', () => {
    assert.deepEqual(parseArgs(['status']), { cmd: 'status', queue: null, yes: false, live: false });
    assert.deepEqual(parseArgs(['flush', '--queue', 'wb_jobs', '--yes']), { cmd: 'flush', queue: 'wb_jobs', yes: true, live: false });
    assert.equal(parseArgs(['flush', '--queue=wb_jobs']).queue, 'wb_jobs');
    assert.match(parseArgs(['to-pgmq']).error, /usage/);
    assert.match(parseArgs([]).error, /usage/);
    assert.match(parseArgs(['status', '--all']).error, /unknown argument/);
  });
  test('flush refuses without --queue or without --yes, and never takes a pattern', () => {
    assert.match(guard(parseArgs(['flush', '--yes'])), /needs --queue/);
    assert.match(guard(parseArgs(['flush', '--queue', 'wb_jobs'])), /pass --yes/);
    assert.match(guard(parseArgs(['flush', '--queue', '*', '--yes'])), /invalid queue name/);
    assert.match(guard(parseArgs(['flush', '--queue', 'a b', '--yes'])), /invalid queue name/);
    assert.equal(guard(parseArgs(['flush', '--queue', 'wb_jobs', '--yes'])), null);
    assert.match(guard(parseArgs(['rebuild'])), /pass --yes/);
    assert.equal(guard(parseArgs(['rebuild', '--yes'])), null);
    assert.match(guard(parseArgs(['flush', '--queue', 'qtest_x', '--yes'])), /unknown queue/);
    assert.equal(guard(parseArgs(['flush', '--queue', 'wb_system', '--yes'])), null);
    assert.equal(guard(parseArgs(['status', '--queue', 'wb_events'])), null);
  });
  test('redis target: local sidecar by default, REDIS_URL when given', () => {
    assert.deepEqual(redisTarget({}), { url: 'redis://127.0.0.1:56179', host: '127.0.0.1', port: 56179, local: true, explicit: false });
    const r = redisTarget({ REDIS_URL: 'redis://cache.internal:6380' });
    assert.equal(r.local, false);
    assert.equal(r.port, 6380);
    assert.equal(r.explicit, true);
    assert.equal(isLocalHost('localhost'), true);
  });
  test('rebuild SQL only moves dispatched rows', () => {
    assert.match(REBUILD_SQL, /where state = 'dispatched'/);
    assert.doesNotMatch(REBUILD_SQL, /consumed|dead|cancelled/);
  });
  test('status formatting', () => {
    assert.deepEqual(formatStatus([]), ['(no outbox rows)']);
    const l = formatStatus([{ queue: 'wb_jobs', state: 'pending', n: 3 }]);
    assert.equal(l.length, 2);
    assert.match(l[1], /wb_jobs\s+pending\s+3/);
  });
  test('credentials are masked and a live-looking Redis needs --live', () => {
    assert.equal(maskUrl('redis://:s3cret@cache:6379/2'), 'redis://:***@cache:6379/2');
    assert.equal(redisRefusal(redisTarget({}), false), null);
    assert.match(redisRefusal(redisTarget({ REDIS_URL: 'redis://127.0.0.1:6390' }), false), /live Redis/);
    assert.match(redisRefusal(redisTarget({ REDIS_URL: 'redis://:pw@127.0.0.1:6379' }), false), /credentials/);
    assert.equal(redisRefusal(redisTarget({ REDIS_URL: 'redis://127.0.0.1:6390' }), true), null);
  });
});
