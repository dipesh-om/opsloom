import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_CODES, PlatformHttpError } from './errors.ts';

describe('[platform] error catalog', () => {
  test('every code maps to its family status', () => {
    assert.deepEqual(ERROR_CODES.row_changed, { family: 'PT409', status: 409 });
    assert.deepEqual(ERROR_CODES.invalid_form, { family: 'PT422', status: 422 });
    assert.deepEqual(ERROR_CODES.not_found, { family: 'PT404', status: 404 });
    assert.deepEqual(ERROR_CODES.suspended, { family: 'PT403', status: 403 });
    assert.deepEqual(ERROR_CODES.rate_limited, { family: 'PT429', status: 429 });
    assert.deepEqual(ERROR_CODES.not_active_member, { family: 'PT422', status: 422 }); // mentions, assignees, ownership transfer (decision C10); distinct from not_member
    assert.deepEqual(ERROR_CODES.not_member, { family: 'PT403', status: 403 });
  });
  test('status equals the numeric part of the family for every code', () => {
    for (const [code, v] of Object.entries(ERROR_CODES)) assert.equal(`PT${v.status}`, v.family, code);
  });
  test('PlatformHttpError carries status, code and details', () => {
    const e = new PlatformHttpError(422, 'invalid_form', 'x', { errors: { a: 'Required' } });
    assert.ok(e instanceof Error);
    assert.equal(e.status, 422);
    assert.equal(e.code, 'invalid_form');
    assert.equal(e.message, 'x');
    assert.deepEqual(e.details, { errors: { a: 'Required' } });
  });
});
