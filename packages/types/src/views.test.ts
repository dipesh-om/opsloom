import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PutUserTableStateRequestSchema, SaveViewRequestSchema, UserTableStateSchema, ViewDTOSchema } from './views.ts';

const base = { name: 'v', scope: 'personal', filters: [], search: null, columns: [] } as const;
const state = { filters: [], search: null, columns: [], groupBy: null, viewId: null } as const;
const sort = { column: 'hub', dir: 'asc' } as const;

describe('[query] views carry sorts', () => {
  test('a save request sends sort or sorts, not both', () => {
    assert.equal(SaveViewRequestSchema.safeParse({ ...base, sort }).success, true);
    assert.equal(SaveViewRequestSchema.safeParse({ ...base, sort: null }).success, true);
    assert.equal(SaveViewRequestSchema.safeParse({ ...base, sorts: [sort, { column: 'x', dir: 'desc' }] }).success, true);
    assert.equal(SaveViewRequestSchema.safeParse({ ...base, sort, sorts: [sort] }).success, false);
    assert.equal(SaveViewRequestSchema.safeParse({ ...base }).success, false);
    assert.equal(SaveViewRequestSchema.safeParse({ ...base, sorts: [] }).success, false);
  });
  test('a state request sends sort or sorts, not both', () => {
    assert.equal(PutUserTableStateRequestSchema.safeParse({ ...state, sort: null }).success, true);
    assert.equal(PutUserTableStateRequestSchema.safeParse({ ...state, sorts: [sort] }).success, true);
    assert.equal(PutUserTableStateRequestSchema.safeParse({ ...state, sort, sorts: [sort] }).success, false);
  });
  test('the DTOs carry both; sort stays sorts[0] ?? null', () => {
    const v = { id: 'i', tableId: 't', name: 'v', scope: 'shared', ownerId: null, isDefault: false, filters: [], sort, sorts: [sort], search: null, columns: [], groupBy: null };
    assert.equal(ViewDTOSchema.safeParse(v).success, true);
    assert.equal(ViewDTOSchema.safeParse({ ...v, sorts: undefined }).success, false);
    const s = { tableId: 't', userId: 'u', ...state, sort: null, sorts: [], updatedAt: 'x' };
    assert.equal(UserTableStateSchema.safeParse(s).success, true);
  });
});
