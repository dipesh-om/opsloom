import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { validate } from './validate.ts';
import { columnTypeSchema, linkRefSchema } from './from-columns.ts';
import { col } from './test-helpers.ts';
import type { TypeSchema } from './model.ts';

describe('[types] validate', () => {
  test('reports path and expected type', () => {
    const r = validate({ type: 'object', 'x-wb-type': 'object', properties: { lines: { type: 'array', 'x-wb-type': 'list', items: { type: 'object', 'x-wb-type': 'object', properties: { qty: { type: 'number', 'x-wb-type': 'number' } }, required: ['qty'] } } } }, { lines: [{ qty: 'x' }] });
    assert.ok(!r.ok); assert.deepEqual(r.issues[0], { path: 'lines.0.qty', expected: 'number', message: 'Expected number' });
  });
  test('null accepted only when nullable', () => {
    assert.equal(validate({ type: ['string','null'], 'x-wb-type': 'text' }, null).ok, true);
    assert.equal(validate({ type: 'string', 'x-wb-type': 'text' }, null).ok, false);
  });
  test('null where not nullable is Expected <type>; a missing value is Required', () => {
    assert.deepEqual(validate({ type: 'string', 'x-wb-type': 'text' }, null), { ok: false, issues: [{ path: '', expected: 'text', message: 'Expected text' }] });
    assert.deepEqual(validate({ type: 'string', 'x-wb-type': 'text' }, undefined), { ok: false, issues: [{ path: '', expected: 'text', message: 'Required' }] });
  });
  test('select rejects values outside options', () => assert.equal(validate(columnTypeSchema(col('single_select', { options: { choices: [{ value: 'a', label: 'A' }] } })), 'b').ok, false));

  const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', additionalProperties: false,
    properties: { a: { type: 'string', 'x-wb-type': 'text' }, b: { type: ['number', 'null'], 'x-wb-type': 'number' } }, required: ['a'] };
  test('missing required property and unknown field', () => {
    const r = validate(obj, { b: 1, c: true });
    assert.ok(!r.ok);
    assert.deepEqual(r.issues, [
      { path: 'a', expected: 'text', message: 'Required' },
      { path: 'c', expected: 'never', message: 'Unknown field' },
    ]);
  });
  test('ok returns the value unchanged; an optional property may be absent', () => assert.deepEqual(validate(obj, { a: 'x' }), { ok: true, value: { a: 'x' } }));
  test('NaN and Infinity are not numbers; arrays are not objects', () => {
    assert.equal(validate({ type: 'number', 'x-wb-type': 'number' }, Number.NaN).ok, false);
    assert.equal(validate({ type: 'number', 'x-wb-type': 'number' }, Infinity).ok, false);
    assert.equal(validate({ type: 'object', 'x-wb-type': 'object' }, []).ok, false);
  });

  const msg = (s: TypeSchema, v: unknown) => { const r = validate(s, v); return r.ok ? null : r.issues[0]!.message; };
  test('constraint messages', () => {
    const n: TypeSchema = { type: 'number', 'x-wb-type': 'number', minimum: 1, maximum: 5 };
    assert.equal(msg(n, 0), 'Must be at least 1');
    assert.equal(msg(n, 6), 'Must be at most 5');
    assert.equal(msg({ type: 'number', 'x-wb-type': 'number', multipleOf: 1 }, 1.5), 'Must be a whole number');
    assert.equal(msg({ type: 'number', 'x-wb-type': 'currency', multipleOf: 0.01 }, 1.005), 'Must have at most 2 decimal places');
    assert.equal(msg({ type: 'number', 'x-wb-type': 'currency', multipleOf: 0.01 }, 0.07), null);
    assert.equal(msg({ type: 'number', 'x-wb-type': 'number', multipleOf: 5 }, 12), 'Must be a multiple of 5');
    assert.equal(msg({ type: 'number', 'x-wb-type': 'number', multipleOf: 0.5 }, 1.5), null);
    const s: TypeSchema = { type: 'string', 'x-wb-type': 'text', minLength: 2, maxLength: 3, pattern: '^[a-z]+$' };
    assert.equal(msg(s, 'a'), 'Must be at least 2 characters');
    assert.equal(msg(s, 'abcd'), 'Must be at most 3 characters');
    assert.equal(msg(s, 'A1'), 'Invalid format');
    assert.equal(msg({ type: 'string', 'x-wb-type': 'text', maxLength: 1 }, '😀'), null); // code points, not UTF-16 units
  });
  test('format messages', () => {
    assert.equal(msg({ type: 'string', 'x-wb-type': 'date', format: 'date' }, '2026-02-30'), 'Invalid date');
    assert.equal(msg({ type: 'string', 'x-wb-type': 'date', format: 'date' }, '2028-02-29'), null);
    assert.equal(msg({ type: 'string', 'x-wb-type': 'datetime', format: 'date-time' }, '2026-09-27'), 'Invalid date and time');
    assert.equal(msg({ type: 'string', 'x-wb-type': 'datetime', format: 'date-time' }, '2026-09-27T10:00:00.000Z'), null);
    assert.equal(msg({ type: 'string', 'x-wb-type': 'email', format: 'email' }, 'a@b'), 'Invalid email');
    assert.equal(msg({ type: 'string', 'x-wb-type': 'url', format: 'uri' }, 'javascript:alert(1)'), 'Invalid URL');
    assert.equal(msg({ type: 'string', 'x-wb-type': 'link', format: 'uuid' }, 'nope'), 'Invalid UUID');
    assert.equal(msg({ type: 'string', 'x-wb-type': 'phone' }, '12ab'), 'Invalid phone number');
  });

  // Human decision, 2026-09-28: reads take a LinkRef {id, title}; the implied-uuid-format logic (keyed on x-wb-type
  // 'link') must not misfire on the object form (it only ever runs for a string value).
  describe('link read shape (LinkRef)', () => {
    const ref = linkRefSchema({ type: ['string', 'null'], 'x-wb-type': 'link', format: 'uuid', 'x-wb-table': 'T' });
    test('a valid LinkRef is ok', () => assert.deepEqual(validate(ref, { id: '018f0000-0000-7000-8000-000000000001', title: 'Acme' }), { ok: true, value: { id: '018f0000-0000-7000-8000-000000000001', title: 'Acme' } }));
    test('a null title is ok (nullable)', () => assert.equal(validate(ref, { id: '018f0000-0000-7000-8000-000000000001', title: null }).ok, true));
    test('an id string instead of a LinkRef is Expected link (not misread as a valid uuid)', () =>
      assert.deepEqual(validate(ref, '018f0000-0000-7000-8000-000000000001'), { ok: false, issues: [{ path: '', expected: 'link', message: 'Expected link' }] }));
    test('a missing title is Required at title', () =>
      assert.deepEqual(validate(ref, { id: '018f0000-0000-7000-8000-000000000001' }), { ok: false, issues: [{ path: 'title', expected: 'text', message: 'Required' }] }));
    test('a non-uuid id is Invalid UUID at id', () =>
      assert.deepEqual(validate(ref, { id: 'not-a-uuid', title: 'Acme' }), { ok: false, issues: [{ path: 'id', expected: 'text', message: 'Invalid UUID' }] }));
    test('null is ok when nullable', () => assert.equal(validate(ref, null).ok, true));
  });
});
