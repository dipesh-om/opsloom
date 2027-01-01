import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fixtureModuleKey, isRunFixtureKey, isStaleFixtureKey, parseFixtureKey, STALE_AFTER_MS } from './fixture-keys.ts';

const NOW = 1_790_000_000_000;

describe('[ops-ui] e2e fixture module keys', () => {
  test('a key carries its time and run and parses back', () => {
    const key = fixtureModuleKey('ab12cd34', 'ef56ab', NOW);
    assert.equal(key, 'e2e_1790000000_ab12cd34_ef56ab');
    assert.deepEqual(parseFixtureKey(key), { epochSec: 1_790_000_000, runId: 'ab12cd34' });
    assert.ok(key.length <= 32); // table keys add a prefix and must stay within the key length limit
  });
  test('only keys older than the threshold are stale', () => {
    const at = (ms: number) => fixtureModuleKey('ab12cd34', 'ef56ab', ms);
    assert.equal(isStaleFixtureKey(at(NOW - STALE_AFTER_MS - 2000), NOW), true);
    assert.equal(isStaleFixtureKey(at(NOW - STALE_AFTER_MS + 60_000), NOW), false);
    assert.equal(isStaleFixtureKey(at(NOW), NOW), false);
  });
  test('keys in another format are never touched', () => {
    for (const key of ['e2e_0123456789', 'sales', 'e2e_x_y_z', 'e2e_1790000000_ab12cd34']) {
      assert.equal(parseFixtureKey(key), null);
      assert.equal(isStaleFixtureKey(key, NOW), false);
      assert.equal(isRunFixtureKey(key, 'ab12cd34'), false);
    }
  });
  test('a run owns only its own modules', () => {
    const mine = fixtureModuleKey('ab12cd34', 'ef56ab', NOW);
    assert.equal(isRunFixtureKey(mine, 'ab12cd34'), true);
    assert.equal(isRunFixtureKey(mine, '99999999'), false);
  });
});
