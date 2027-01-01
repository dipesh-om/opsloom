import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { uuidv7 } from 'uuidv7';
import { MIGRATION_BATCH_MAX_ROWS, MIGRATION_BULK_MAX_ROWS, MigrationBulkRowsRequestSchema, MigrationBulkRowsResultSchema } from './migration.ts';

// MIG1-T1: the bulk rows request and result shapes.

const row = (extra: Record<string, unknown> = {}) => ({ id: uuidv7(), values: { name: 'synthetic' }, ...extra });

describe('[types] [migration] bulk rows schemas', () => {
  test('the bulk limit is 5000 and the single-row limit stays 1000', () => {
    assert.equal(MIGRATION_BULK_MAX_ROWS, 5000);
    assert.equal(MIGRATION_BATCH_MAX_ROWS, 1000);
  });

  test('takes 1 to 5000 rows with the single-row shape (legacy ref, createdAt)', () => {
    assert.equal(MigrationBulkRowsRequestSchema.safeParse({ rows: [row({ legacy: { source: 'legacy-a', id: 'R-1' }, createdAt: '2020-01-02T03:04:05Z' })] }).success, true);
    assert.equal(MigrationBulkRowsRequestSchema.safeParse({ rows: Array.from({ length: MIGRATION_BULK_MAX_ROWS }, () => row()) }).success, true);
  });

  test('refuses an empty list, 5001 rows, a missing or malformed id, an origin field and unknown keys', () => {
    for (const body of [
      { rows: [] },
      { rows: Array.from({ length: MIGRATION_BULK_MAX_ROWS + 1 }, () => row()) },
      { rows: [{ values: {} }] },
      { rows: [{ id: 'not-a-uuid', values: {} }] },
      { rows: [row({ origin: 'user' })] },
      { rows: [row()], origin: 'user' },
      { rows: [row({ legacy: { source: 'a', id: 'x\u0000' } })] },
      { rows: [row({ createdAt: 'yesterday' })] },
    ]) {
      assert.equal(MigrationBulkRowsRequestSchema.safeParse(body).success, false, JSON.stringify(body).slice(0, 80));
    }
  });

  test('the result names a status per row and the four counts', () => {
    const ok = { results: [{ id: 'a', status: 'inserted' }, { id: 'b', status: 'refused', reason: 'user_modified' }], inserted: 1, updated: 0, unchanged: 0, refused: 1 };
    assert.equal(MigrationBulkRowsResultSchema.safeParse(ok).success, true);
    assert.equal(MigrationBulkRowsResultSchema.safeParse({ ...ok, results: [{ id: 'a', status: 'skipped' }] }).success, false);
    assert.equal(MigrationBulkRowsResultSchema.safeParse({ results: [], inserted: 0, updated: 0, unchanged: 0 }).success, false);
  });
});

describe('[types] [migration] read surface schemas', () => {
  test('count: no filter, eq with a string, number or boolean value (op defaults to eq), null and not_null without a value', async () => {
    const { MigrationCountRequestSchema: S } = await import('./migration.ts');
    for (const body of [
      { table: 't' },
      { table: 't', where: { column: 'c', value: 'x' } },
      { table: 't', where: { column: 'c', op: 'eq', value: 3 } },
      { table: 't', where: { column: 'c', value: false } },
      { table: 't', where: { column: 'c', op: 'null' } },
      { table: 't', where: { column: 'c', op: 'not_null' } },
    ]) assert.equal(S.safeParse(body).success, true, JSON.stringify(body));
  });

  test('count: refuses eq without a value, null with one, another op, a long or NUL value, an object value and unknown keys, never repeating the value', async () => {
    const { MigrationCountRequestSchema: S, MIGRATION_READ_MAX_VALUE } = await import('./migration.ts');
    const secret = 'v'.repeat(MIGRATION_READ_MAX_VALUE + 1);
    for (const body of [
      { table: 't', where: { column: 'c' } },
      { table: 't', where: { column: 'c', op: 'eq' } },
      { table: 't', where: { column: 'c', op: 'null', value: 'x' } },
      { table: 't', where: { column: 'c', op: 'gt', value: 1 } },
      { table: 't', where: { column: 'c', value: secret } },
      { table: 't', where: { column: 'c', value: 'a\u0000' } },
      { table: 't', where: { column: 'c', value: { a: 1 } } },
      { table: 't', where: { column: 'c', value: 1 }, extra: 1 },
      { table: '', where: { column: 'c', value: 1 } },
    ]) {
      const r = S.safeParse(body);
      assert.equal(r.success, false, JSON.stringify(body).slice(0, 80));
      assert.ok(!JSON.stringify(r.error?.issues).includes(secret));
    }
  });

  test('legacy ids: 1 to 5000 ids of at most 200 characters; source optional', async () => {
    const { MigrationLegacyIdsRequestSchema: S, MIGRATION_READ_MAX_IDS } = await import('./migration.ts');
    assert.equal(MIGRATION_READ_MAX_IDS, 5000);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `L-${i}`);
    assert.equal(S.safeParse({ table: 't', source: 's', ids: ids(MIGRATION_READ_MAX_IDS) }).success, true);
    assert.equal(S.safeParse({ table: 't', ids: ['a', 'a'] }).success, true);
    assert.equal(S.safeParse({ table: 't', ids: ids(MIGRATION_READ_MAX_IDS + 1) }).success, false);
    assert.equal(S.safeParse({ table: 't', ids: [] }).success, false);
    assert.equal(S.safeParse({ table: 't', ids: [''] }).success, false);
    assert.equal(S.safeParse({ table: 't', ids: ['x'.repeat(201)] }).success, false);
    assert.equal(S.safeParse({ table: 't', legacyIds: ['a'] }).success, false);
  });

  test('a count answer is a non-negative integer', async () => {
    const { MigrationCountResultSchema: S } = await import('./migration.ts');
    assert.equal(S.safeParse({ workspaceId: 'w', tableId: 't', count: 0 }).success, true);
    assert.equal(S.safeParse({ workspaceId: 'w', tableId: 't', count: -1 }).success, false);
    assert.equal(S.safeParse({ workspaceId: 'w', tableId: 't', count: 1.5 }).success, false);
  });

  test('run counts: a workflow and an optional state, nothing else; the answer is counts only', async () => {
    const { MigrationRunCountsRequestSchema: S, MigrationRunCountsResultSchema: R } = await import('./migration.ts');
    const secret = 'synthetic-secret-7f3a';
    assert.equal(S.safeParse({ workflow: 'wf' }).success, true);
    assert.equal(S.safeParse({ workflow: 'wf', state: 'open' }).success, true);
    for (const body of [{}, { workflow: '' }, { workflow: 'wf', state: '' }, { workflow: 'x'.repeat(201) }, { workflow: 'wf', state: `${secret}\u0000` }, { workflow: 1 }, { workflow: 'wf', extra: secret }, { workflow: 'wf', states: ['a'] }]) {
      const r = S.safeParse(body);
      assert.equal(r.success, false, JSON.stringify(body).slice(0, 80));
      assert.ok(!JSON.stringify(r.error?.issues).includes(secret));
    }
    assert.equal(R.safeParse({ workspaceId: 'w', workflowId: 'f', count: 3, byState: { a: 1, b: 2 } }).success, true);
    assert.equal(R.safeParse({ workspaceId: 'w', workflowId: 'f', count: 0 }).success, true);
    assert.equal(R.safeParse({ workspaceId: 'w', workflowId: 'f', count: 1, byState: { a: -1 } }).success, false);
    assert.equal(R.safeParse({ workspaceId: 'w', workflowId: 'f', count: 1, runIds: [] }).success, false);
  });
});
