import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCell } from './validate-cell.ts';
import { col } from './test-helpers.ts';
import { ColumnTypeEnum } from '../columns.ts';

describe('[rows] validateCell coercions', () => {
  test('number accepts ASCII numeric strings only', () => {
    assert.deepEqual(validateCell(col('number'), '12.5'), { ok: true, value: 12.5 });
    assert.equal(validateCell(col('number'), '١٢').ok, false);
  });
  test('rules', () => {
    assert.deepEqual(validateCell(col('number', { rules: { min: 1 } }), 0), { ok: false, message: 'Must be at least 1' });
    assert.deepEqual(validateCell(col('text', { rules: { maxLength: 3 } }), 'abcd'), { ok: false, message: 'Must be at most 3 characters' });
  });
  test('phone normalises to digits with leading +', () => assert.deepEqual(validateCell(col('phone'), '+91 (90) 000-00008'), { ok: true, value: '+919000000008' }));
  test('email, url, date, datetime', () => {
    assert.equal(validateCell(col('email'), 'x@').ok, false);
    assert.deepEqual(validateCell(col('url'), 'ftp://x'), { ok: false, message: 'Invalid URL' });
    assert.deepEqual(validateCell(col('date'), '2026-02-30'), { ok: false, message: 'Invalid date' });
    assert.deepEqual(validateCell(col('datetime'), '2026-09-27T10:00:00'), { ok: true, value: '2026-09-27T10:00:00.000Z' });
  });
  test('checkbox is strict, empty string becomes null, required rejects empty', () => {
    assert.equal(validateCell(col('checkbox'), 'true').ok, false);
    assert.deepEqual(validateCell(col('text'), ''), { ok: true, value: null });
    assert.deepEqual(validateCell(col('text', { required: true }), ''), { ok: false, message: 'Required' });
  });
  test('multi_select dedupes and checks options; status and system columns are not writable', () => {
    const ms = col('multi_select', { options: { choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] } });
    assert.deepEqual(validateCell(ms, ['a', 'a', 'b']), { ok: true, value: ['a', 'b'] });
    assert.deepEqual(validateCell(col('status'), 'x'), { ok: false, message: 'Written only by the workflow' });
    assert.deepEqual(validateCell(col('created_at', { isSystem: true }), 'x'), { ok: false, message: 'Read-only column' });
  });
  test('link and member take a uuid; file takes FileRef[]', () => {
    assert.equal(validateCell(col('link', { linkTableId: 'T' }), 'not-a-uuid').ok, false);
    assert.equal(validateCell(col('file'), [{ path: 'a', name: 'a', size: 1, mime: 'text/plain' }]).ok, true);
  });
});

const UUID = '0192F3A4-5B6C-7D8E-9F01-23456789ABCD';
describe('[rows] validateCell per type', () => {
  test('all 22 types are handled and the five system types are read-only by type', () => {
    for (const t of ColumnTypeEnum.options) assert.doesNotThrow(() => validateCell(col(t), 'x'), t);
    for (const t of ['auto_number', 'created_at', 'updated_at', 'created_by', 'updated_by'] as const)
      assert.deepEqual(validateCell(col(t), null), { ok: false, message: 'Read-only column' });
  });
  test('null, undefined, [] and blank strings are empty', () => {
    assert.deepEqual(validateCell(col('number'), undefined), { ok: true, value: null });
    assert.deepEqual(validateCell(col('multi_select'), []), { ok: true, value: null });
    assert.deepEqual(validateCell(col('file', { required: true }), []), { ok: false, message: 'Required' });
    assert.deepEqual(validateCell(col('number', { required: true }), '  '), { ok: false, message: 'Required' });
  });
  test('text keeps whitespace and is strict about type; long_text shares the rules', () => {
    assert.deepEqual(validateCell(col('text'), ' a '), { ok: true, value: ' a ' });
    assert.deepEqual(validateCell(col('text'), 12), { ok: false, message: 'Expected text' });
    assert.deepEqual(validateCell(col('long_text', { rules: { minLength: 2 } }), 'a'), { ok: false, message: 'Must be at least 2 characters' });
  });
  test('pattern uses patternMessage when set, else Invalid format', () => {
    assert.deepEqual(validateCell(col('text', { rules: { pattern: '^[A-Z]{3}$' } }), 'ab'), { ok: false, message: 'Invalid format' });
    assert.deepEqual(validateCell(col('text', { rules: { pattern: '^[A-Z]{3}$', patternMessage: 'Three capitals' } }), 'ab'), { ok: false, message: 'Three capitals' });
  });
  test('number: integer rule, booleans rejected, exponent strings, trimming, no thousands separators', () => {
    assert.deepEqual(validateCell(col('number', { rules: { integer: true } }), 1.5), { ok: false, message: 'Must be a whole number' });
    assert.deepEqual(validateCell(col('number'), true), { ok: false, message: 'Expected number' });
    assert.deepEqual(validateCell(col('number'), ' -1e3 '), { ok: true, value: -1000 });
    assert.deepEqual(validateCell(col('number'), '1,000'), { ok: false, message: 'Expected number' });
    assert.deepEqual(validateCell(col('number'), '0x10'), { ok: false, message: 'Expected number' });
  });
  test('currency defaults to 2 decimal places', () => {
    assert.deepEqual(validateCell(col('currency'), '10.25'), { ok: true, value: 10.25 });
    assert.deepEqual(validateCell(col('currency'), 10.255), { ok: false, message: 'Must have at most 2 decimal places' });
  });
  test('email trims; url keeps http(s) only', () => {
    assert.deepEqual(validateCell(col('email'), ' a@b.co '), { ok: true, value: 'a@b.co' });
    assert.deepEqual(validateCell(col('email'), 'a b@c.co'), { ok: false, message: 'Invalid email' });
    assert.deepEqual(validateCell(col('url'), 'https://example.com/x'), { ok: true, value: 'https://example.com/x' });
  });
  test('phone rejects letters and too-short numbers', () => {
    assert.deepEqual(validateCell(col('phone'), '98765-abc'), { ok: false, message: 'Invalid phone number' });
    assert.deepEqual(validateCell(col('phone'), '(1)-(2)'), { ok: false, message: 'Invalid phone number' });
    assert.deepEqual(validateCell(col('phone'), '098 765 4321'), { ok: true, value: '0987654321' });
  });
  test('datetime converts an explicit offset to UTC, rejects impossible dates and date-only strings', () => {
    assert.deepEqual(validateCell(col('datetime'), '2026-09-27T10:00:00+05:30'), { ok: true, value: '2026-09-27T04:30:00.000Z' });
    assert.deepEqual(validateCell(col('datetime'), '2026-02-30T10:00:00Z'), { ok: false, message: 'Invalid date and time' });
    assert.deepEqual(validateCell(col('datetime'), '2026-09-27'), { ok: false, message: 'Invalid date and time' });
    assert.deepEqual(validateCell(col('date'), '2026-9-7'), { ok: false, message: 'Invalid date' });
  });
  test('single_select checks options', () => {
    const s = col('single_select', { options: { choices: [{ value: 'a', label: 'A' }] } });
    assert.deepEqual(validateCell(s, 'a'), { ok: true, value: 'a' });
    assert.deepEqual(validateCell(s, 'A'), { ok: false, message: 'Pick one of the options' });
    assert.deepEqual(validateCell(s, 1), { ok: false, message: 'Pick one of the options' });
  });
  test('multi_select rejects unknown options and non-arrays', () => {
    const ms = col('multi_select', { options: { choices: [{ value: 'a', label: 'A' }] } });
    assert.deepEqual(validateCell(ms, ['a', 'z']), { ok: false, message: 'Pick one of the options' });
    assert.deepEqual(validateCell(ms, 'a'), { ok: false, message: 'Expected multi_select' });
  });
  test('member and link lowercase the uuid; link rejects a LinkRef object', () => {
    assert.deepEqual(validateCell(col('member'), UUID), { ok: true, value: UUID.toLowerCase() });
    assert.deepEqual(validateCell(col('link', { linkTableId: 'T' }), UUID), { ok: true, value: UUID.toLowerCase() });
    assert.deepEqual(validateCell(col('link', { linkTableId: 'T' }), 'not-a-uuid'), { ok: false, message: 'Invalid UUID' });
    assert.deepEqual(validateCell(col('link', { linkTableId: 'T' }), { id: UUID, title: null }), { ok: false, message: 'Expected link' });
  });
  test('file keeps only FileRef fields and rejects malformed entries', () => {
    assert.deepEqual(validateCell(col('file'), [{ path: 'p', name: 'n', size: 2, mime: 'text/plain', extra: 1 }]),
      { ok: true, value: [{ path: 'p', name: 'n', size: 2, mime: 'text/plain' }] });
    assert.deepEqual(validateCell(col('file'), [{ path: 'p', name: 'n', size: '2', mime: 'text/plain' }]), { ok: false, message: 'Expected file' });
    assert.deepEqual(validateCell(col('file'), [{ path: '', name: 'n', size: 2, mime: 'text/plain' }]), { ok: false, message: 'Expected file' });
    assert.deepEqual(validateCell(col('file'), { path: 'p' }), { ok: false, message: 'Expected file' });
  });
  test('status rejects even null; checkbox accepts booleans', () => {
    assert.deepEqual(validateCell(col('status'), null), { ok: false, message: 'Written only by the workflow' });
    assert.deepEqual(validateCell(col('checkbox'), false), { ok: true, value: false });
  });
});
