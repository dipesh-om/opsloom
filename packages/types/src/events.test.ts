import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { RowChangeOpEnum, realtimeTopics } from './events.ts';

// Track N Task 7 (X1/N-6, 02 §5 events.ts): realtime topic strings and row_changed ops.

describe('[platform] realtime topics', () => {
  test('topic strings', () => {
    assert.equal(realtimeTopics.table('W', 'T'), 'ws:W:table:T');
    assert.equal(realtimeTopics.user('U'), 'user:U');
    assert.equal(realtimeTopics.runs('W'), 'ws:W:runs');
    assert.equal(realtimeTopics.inflow('W'), 'ws:W:inflow');
  });
  test('row_changed ops', () => {
    assert.deepEqual(RowChangeOpEnum.options, ['created', 'updated', 'archived', 'restored']);
  });
});
