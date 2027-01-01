import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { defineStep } from './step.ts';
import type { KeysetQuery } from './sources/source.ts';

// All data here is fictional.

const query: KeysetQuery = { table: 'customers', columns: ['id', 'name', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const def = (extra: Record<string, unknown> = {}, target: Record<string, unknown> = {}) =>
  defineStep<unknown, unknown>({
    id: 'customers',
    source: { source: 'legacy', sql: 'select 1' },
    transform: () => ({ rows: [] }),
    target: { table: 't', legacyKey: 'id', ...target },
    ...extra,
  } as never);

describe('[platform] migrate-kit step definition (run wiring)', () => {
  test('a_step_may_carry_a_query_a_delta_a_run_spec_and_deleted_values', () => {
    const run = () => ({ workflowId: 'w', stateKey: 's', startedAt: '2026-01-01T00:00:00Z' });
    const s = def({ query, delta: { strategy: 'watermark', query } }, { run, deleted: { legacy_deleted: true } });
    assert.equal(s.query, query);
    assert.equal(s.delta?.strategy, 'watermark');
    assert.equal(s.target.run, run);
    assert.deepEqual(s.target.deleted, { legacy_deleted: true });
    const plain = def();
    assert.equal(plain.query, undefined);
    assert.equal(plain.delta, undefined);
  });

  test('a_bad_query_is_refused_where_it_is_written', () => {
    for (const bad of [
      null,
      'customers',
      { ...query, table: '' },
      { ...query, columns: [] },
      { ...query, columns: ['name', 'updated_at'] }, // the key column is read too
      { ...query, columns: ['id', 'name'] }, // so is the change column
      { ...query, columns: ['id', 7] },
      { ...query, id: '' },
      { ...query, updatedAt: 3 },
    ]) assert.throws(() => def({ query: bad }), /query/, JSON.stringify(bad));
  });

  test('a_bad_delta_run_or_deleted_is_refused', () => {
    assert.throws(() => def({ delta: { strategy: 'keydiff' } }), /delta/); // a delta spec brings its own query
    assert.throws(() => def({ delta: 'keydiff' }), /delta/);
    assert.throws(() => def({}, { run: 'fn' }), /target.run/);
    for (const deleted of [[], 'x', null, {}]) assert.throws(() => def({}, { deleted }), /deleted/, JSON.stringify(deleted));
  });
});
