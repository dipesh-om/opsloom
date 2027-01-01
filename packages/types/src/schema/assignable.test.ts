import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { isAssignable } from '../index.ts';
import { typeLabel } from './assignable.ts';
import { columnTypeSchema, linkRefSchema } from './from-columns.ts';
import type { TypeSchema } from './model.ts';
import { col, n, s } from './test-helpers.ts';

describe('[types] isAssignable kinds and nullability', () => {
  test('same kind is assignable', () => {
    for (const t of ['text', 'number', 'date', 'datetime', 'boolean', 'email', 'url', 'phone', 'member', 'file'] as const)
      assert.deepEqual(isAssignable(s(t), s(t)), { ok: true, issues: [] });
  });
  test('string kinds widen into text and long_text only', () => {
    for (const f of ['email', 'url', 'phone', 'long_text', 'member'] as const) assert.equal(isAssignable(s(f), s('text')).ok, true, f);
    assert.equal(isAssignable(s('text'), s('long_text')).ok, true);
    assert.deepEqual(isAssignable(s('text'), s('email')).issues, [{ path: '', expected: 'email', message: 'Expected email, got text' }]);
  });
  test('select, status and member widen into text and long_text', () => {
    for (const f of ['select', 'status', 'member'] as const) {
      assert.equal(isAssignable(s(f), s('text')).ok, true, f);
      assert.equal(isAssignable(s(f), s('long_text')).ok, true, f);
    }
    assert.deepEqual(isAssignable(s('text'), s('select', { 'x-wb-options': ['a', 'b'] })).issues,
      [{ path: '', expected: 'select<a|b>', message: 'Expected select<a|b>, got text' }]);
    assert.equal(isAssignable(s('email'), s('url')).ok, false);
  });
  test('number and currency are interchangeable; number does not become text', () => {
    assert.equal(isAssignable(s('number'), s('currency')).ok, true);
    assert.equal(isAssignable(s('currency'), s('number')).ok, true);
    assert.equal(isAssignable(s('number'), s('text')).ok, false);
  });
  test('date and datetime do not convert', () => {
    assert.equal(isAssignable(s('date'), s('datetime')).ok, false);
    assert.equal(isAssignable(s('datetime'), s('date')).ok, false);
  });
  test('nullable into required is reported; required into nullable is fine', () => {
    assert.deepEqual(isAssignable(n(s('number')), s('number')).issues, [{ path: '', expected: 'number', message: 'May be empty, but the target is required' }]);
    assert.equal(isAssignable(s('number'), n(s('number'))).ok, true);
    assert.equal(isAssignable(n(s('number')), n(s('number'))).ok, true);
  });
  test('nullability is reported and checking continues on the non-null part', () => {
    assert.deepEqual(isAssignable(n(s('date')), s('number')).issues, [
      { path: '', expected: 'number', message: 'May be empty, but the target is required' },
      { path: '', expected: 'number', message: 'Expected number, got date' },
    ]);
  });
  test('list vs single', () => {
    assert.deepEqual(isAssignable(s('text'), s('list', { items: s('text') })).issues[0].message, 'Expected a list, got a single value');
    assert.deepEqual(isAssignable(s('list', { items: s('text') }), s('text')).issues[0].message, 'Expected a single value, got a list');
    assert.equal(isAssignable(s('file'), s('text')).ok, false);
    assert.deepEqual(isAssignable(s('file'), s('text')).issues, [{ path: '', expected: 'text', message: 'Expected a single value, got a list' }]);
    assert.equal(isAssignable(s('select'), s('multi_select')).issues[0].message, 'Expected a list, got a single value');
    assert.deepEqual(isAssignable(s('file'), s('list', { items: s('text') })).issues,
      [{ path: '', expected: 'list<text>', message: 'Expected list<text>, got file' }]);
  });
  test('multi_select and list<select> match by kind', () => {
    assert.equal(isAssignable(s('multi_select'), s('list', { items: s('select') })).ok, true);
    assert.equal(isAssignable(s('list', { items: s('select') }), s('multi_select')).ok, true);
    assert.equal(isAssignable(s('multi_select'), s('list', { items: s('text') })).ok, false);
    assert.equal(isAssignable(s('list', { items: s('text') }), s('multi_select')).ok, false);
  });
  test('column schemas: a required text column accepts a text form value; an optional one does not fill a required column', () => {
    assert.equal(isAssignable(columnTypeSchema(col('text', { required: true })), columnTypeSchema(col('text'))).ok, true);
    assert.equal(isAssignable(columnTypeSchema(col('text')), columnTypeSchema(col('text', { required: true }))).ok, false);
  });
  test('ok is true exactly when there are no issues', () => {
    const r = isAssignable(s('boolean'), s('text'));
    assert.equal(r.ok, r.issues.length === 0);
    assert.equal(r.ok, false);
  });
  test('typeLabel', () => {
    assert.equal(typeLabel(s('select', { 'x-wb-options': ['a', 'b'] })), 'select<a|b>');
    assert.equal(typeLabel(s('list', { items: s('number') })), 'list<number>');
    assert.equal(typeLabel(s('link', { 'x-wb-table': 'T' })), 'link<T>');
  });
  test('typeLabel edge cases', () => {
    assert.equal(typeLabel(s('select')), 'select');
    assert.equal(typeLabel(s('select', { 'x-wb-options': [] })), 'select<>');
    assert.equal(typeLabel(s('multi_select', { 'x-wb-options': ['x', 'y'] })), 'multi_select<x|y>');
    assert.equal(typeLabel(s('status', { 'x-wb-workflow': 'W' })), 'status<W>');
    assert.equal(typeLabel(s('status')), 'status');
    assert.equal(typeLabel(s('link')), 'link');
    assert.equal(typeLabel(s('list')), 'list');
    assert.equal(typeLabel(s('list', { items: s('select', { 'x-wb-options': ['a'] }) })), 'list<select<a>>');
    assert.equal(typeLabel(s('object', { properties: { a: s('text') } })), 'object');
    assert.equal(typeLabel(n(s('number'))), 'number');
  });
});

describe('[types] isAssignable refinements', () => {
  const sel = (o?: string[]) => s('select', o ? { 'x-wb-options': o } : {});
  test('options subset', () => {
    assert.equal(isAssignable(sel(['a']), sel(['a', 'b'])).ok, true);
    assert.deepEqual(isAssignable(sel(['a', 'c', 'd']), sel(['a', 'b'])).issues, [{ path: '', expected: 'select<a|b>', message: 'Options not in target: c, d' }]);
  });
  test('empty versus absent target options', () => {
    assert.equal(isAssignable(sel(['a']), sel([])).ok, false);
    assert.equal(isAssignable(sel(['a']), sel()).ok, true);
    assert.equal(isAssignable(s('text'), sel(['a'])).ok, false);
  });
  test('a source select without options into a select with options', () => {
    assert.deepEqual(isAssignable(sel(), sel(['a', 'b'])).issues,
      [{ path: '', expected: 'select<a|b>', message: 'Any option, but the target allows only: a, b' }]);
    assert.equal(isAssignable(sel(), sel()).ok, true);
  });
  test('multi_select and list<select> interchange with options checked', () => {
    assert.equal(isAssignable(s('multi_select', { 'x-wb-options': ['x'] }), s('list', { items: sel(['x', 'y']) })).ok, true);
    assert.equal(isAssignable(s('list', { items: sel(['z']) }), s('multi_select', { 'x-wb-options': ['x'] })).ok, false);
    assert.deepEqual(isAssignable(s('list', { items: sel(['x', 'z']) }), s('multi_select', { 'x-wb-options': ['x'] })).issues,
      [{ path: '', expected: 'multi_select<x>', message: 'Options not in target: z' }]);
  });
  test('column schemas: single_select into single_select and multi_select into list<select>', () => {
    const choices = (...v: string[]) => ({ options: { choices: v.map((x) => ({ value: x, label: x })) } });
    const ab = columnTypeSchema(col('single_select', choices('a', 'b')));
    assert.equal(isAssignable(columnTypeSchema(col('single_select', { required: true, ...choices('a') })), ab).ok, true);
    // options and enum both carry the choices: one issue, not two
    assert.deepEqual(isAssignable(columnTypeSchema(col('single_select', { required: true, ...choices('a', 'c') })), ab).issues,
      [{ path: '', expected: 'select<a|b>', message: 'Options not in target: c' }]);
    const ms = (...v: string[]) => columnTypeSchema(col('multi_select', { required: true, ...choices(...v) }));
    assert.equal(isAssignable(ms('x'), s('list', { items: sel(['x', 'y']) })).ok, true);
    assert.deepEqual(isAssignable(ms('x', 'q'), s('list', { items: sel(['x', 'y']) })).issues,
      [{ path: '', expected: 'list<select<x|y>>', message: 'Options not in target: q' }]);
    assert.equal(isAssignable(ms('x', 'q'), ms('x', 'q', 'r')).ok, true);
    assert.equal(isAssignable(ms('x', 'q'), ms('x')).issues.length, 1);
  });
  test('enums: subset, and any value into a closed enum', () => {
    const e = (...v: unknown[]) => s('text', { enum: v });
    assert.equal(isAssignable(e('a'), e('a', 'b')).ok, true);
    assert.equal(isAssignable(e('a', null), e('a', 'b')).ok, true);
    assert.deepEqual(isAssignable(e('a', 'c', 'd'), e('a', 'b')).issues, [{ path: '', expected: 'text', message: 'Values not in target: c, d' }]);
    assert.deepEqual(isAssignable(s('text'), e('a', 'b', null)).issues, [{ path: '', expected: 'text', message: 'Any value, but the target allows only: a, b' }]);
    assert.equal(isAssignable(e('a'), s('text')).ok, true);
  });
  test('link target table and status workflow', () => {
    assert.deepEqual(isAssignable(s('link', { 'x-wb-table': 'A' }), s('link', { 'x-wb-table': 'B' })).issues, [{ path: '', expected: 'link<B>', message: 'Links to another table' }]);
    assert.equal(isAssignable(s('status', { 'x-wb-workflow': 'W1' }), s('status', { 'x-wb-workflow': 'W2' })).issues[0].message, 'Belongs to another workflow');
    assert.equal(isAssignable(s('link'), s('link', { 'x-wb-table': 'B' })).ok, false);
    assert.equal(isAssignable(s('link', { 'x-wb-table': 'B' }), s('link', { 'x-wb-table': 'B' })).ok, true);
    assert.equal(isAssignable(s('link', { 'x-wb-table': 'B' }), s('link')).ok, true);
  });
  test('link read/write shape mismatch (human decision, 2026-09-28)', () => {
    const ref = linkRefSchema(s('link', { 'x-wb-table': 'B' }));
    const id = s('link', { 'x-wb-table': 'B' });
    assert.deepEqual(isAssignable(ref, id).issues, [{ path: '', expected: 'link<B>', message: 'Expected a link id, got a link reference' }]);
    assert.deepEqual(isAssignable(id, ref).issues, [{ path: '', expected: 'link<B>', message: 'Expected a link reference, got a link id' }]);
    assert.equal(isAssignable(ref, ref).ok, true); // same shape: unaffected, table check still applies
    assert.equal(isAssignable(id, id).ok, true);
    assert.deepEqual(isAssignable(linkRefSchema(s('link', { 'x-wb-table': 'A' })), linkRefSchema(s('link', { 'x-wb-table': 'B' }))).issues,
      [{ path: '', expected: 'link<B>', message: 'Links to another table' }]);
  });
  test('objects: missing required, optional into required, unknown fields only when closed', () => {
    const to = s('object', { properties: { qty: s('number'), note: n(s('text')) }, required: ['qty'] });
    assert.deepEqual(isAssignable(s('object', { properties: { note: s('text') } }), to).issues, [{ path: 'qty', expected: 'number', message: 'Missing required field' }]);
    assert.equal(isAssignable(s('object', { properties: { qty: s('number') } }), to).issues[0].message, 'May be missing, but the target requires it');
    assert.equal(isAssignable(s('object', { properties: { qty: s('number'), extra: s('text') }, required: ['qty'] }), to).ok, true);
    assert.equal(isAssignable(s('object', { properties: { qty: s('number'), extra: s('text') }, required: ['qty'] }), { ...to, additionalProperties: false }).issues[0].path, 'extra');
  });
  test('nullable inside list<object> is reported at lines[].qty', () => {
    const line = (q: TypeSchema) => s('object', { properties: { qty: q }, required: ['qty'] });
    assert.deepEqual(isAssignable(s('object', { properties: { lines: s('list', { items: line(n(s('number'))) }) }, required: ['lines'] }),
      s('object', { properties: { lines: s('list', { items: line(s('number')) }) }, required: ['lines'] })).issues,
      [{ path: 'lines[].qty', expected: 'number', message: 'May be empty, but the target is required' }]);
  });
  test('constraints are ignored by default and checked on request (form tightening)', () => {
    const col10 = s('text', { maxLength: 10 });
    assert.equal(isAssignable(s('text'), col10).ok, true);
    assert.deepEqual(isAssignable(s('text'), col10, { constraints: 'check' }).issues[0].message, 'Allows longer values than 10');
    assert.equal(isAssignable(s('text', { maxLength: 5 }), col10, { constraints: 'check' }).ok, true);
    assert.equal(isAssignable(s('number', { minimum: 0 }), s('number', { minimum: 1 }), { constraints: 'check' }).issues[0].message, 'Allows values below 1');
  });
  test('each constraint message', () => {
    const check = { constraints: 'check' } as const;
    const msgs = (from: TypeSchema, to: TypeSchema) => isAssignable(from, to, check).issues.map((i) => i.message);
    assert.deepEqual(msgs(s('text', { minLength: 1 }), s('text', { minLength: 3 })), ['Allows shorter values than 3']);
    assert.deepEqual(msgs(s('text'), s('text', { minLength: 3 })), ['Allows shorter values than 3']);
    assert.deepEqual(msgs(s('text', { maxLength: 20 }), s('text', { maxLength: 10 })), ['Allows longer values than 10']);
    assert.deepEqual(msgs(s('number'), s('number', { minimum: 1 })), ['Allows values below 1']);
    assert.deepEqual(msgs(s('number', { maximum: 200 }), s('number', { maximum: 100 })), ['Allows values above 100']);
    assert.deepEqual(msgs(s('number'), s('number', { maximum: 100 })), ['Allows values above 100']);
    assert.deepEqual(msgs(s('number', { minimum: 2, maximum: 50 }), s('number', { minimum: 1, maximum: 100 })), []);
    assert.deepEqual(msgs(s('number', { multipleOf: 0.5 }), s('number', { multipleOf: 1 })), ['Allows values that are not multiples of 1']);
    assert.deepEqual(msgs(s('number'), s('number', { multipleOf: 1 })), ['Allows values that are not multiples of 1']);
    assert.deepEqual(msgs(s('number', { multipleOf: 2 }), s('number', { multipleOf: 1 })), []);
    assert.deepEqual(msgs(s('currency', { multipleOf: 0.1 }), s('currency', { multipleOf: 0.01 })), []);
    assert.deepEqual(msgs(s('text', { pattern: '^a' }), s('text', { pattern: '^b' })), ['Pattern differs from the target']);
    assert.deepEqual(msgs(s('text'), s('text', { pattern: '^b' })), ['Pattern differs from the target']);
    assert.deepEqual(msgs(s('text', { pattern: '^b' }), s('text', { pattern: '^b' })), []);
    assert.deepEqual(msgs(s('text', { pattern: '^b' }), s('text')), []);
    // a schema's x-wb-type implies its format when `format` is absent (as in validate)
    assert.deepEqual(msgs(s('email'), s('email', { format: 'email' })), []);
    assert.deepEqual(msgs(s('email'), columnTypeSchema(col('email', { required: true }))), []);
    assert.deepEqual(msgs(s('date', { format: 'date' }), s('date')), []);
    assert.deepEqual(msgs(s('text'), s('text', { format: 'email' })), ['Expected format email']);
    assert.deepEqual(msgs(s('email', { format: 'uri' }), s('email')), ['Expected format email']);
    assert.deepEqual(msgs(s('email'), s('text')), []);
    assert.deepEqual(msgs(s('email', { format: 'email' }), s('email', { format: 'email' })), []);
    // the same pairs pass when constraints are ignored
    assert.equal(isAssignable(s('text', { pattern: '^a' }), s('text', { pattern: '^b' })).ok, true);
    assert.equal(isAssignable(s('number', { multipleOf: 0.5 }), s('number', { multipleOf: 1 })).ok, true);
  });
  test('constraints are checked inside list items and object fields', () => {
    const check = { constraints: 'check' } as const;
    assert.deepEqual(isAssignable(s('list', { items: s('text') }), s('list', { items: s('text', { maxLength: 3 }) }), check).issues,
      [{ path: '[]', expected: 'text', message: 'Allows longer values than 3' }]);
  });
  test('a select declares its values by enum, x-wb-options or both (as validate reads them)', () => {
    const choices = (...v: string[]) => ({ options: { choices: v.map((x) => ({ value: x, label: x })) } });
    const ab = columnTypeSchema(col('single_select', choices('a', 'b')));
    // enum-only source (JSON Schema style) into an options target
    assert.equal(isAssignable(s('select', { enum: ['a'] }), ab).ok, true);
    assert.deepEqual(isAssignable(s('select', { enum: ['a', 'c'] }), ab).issues, [{ path: '', expected: 'select<a|b>', message: 'Options not in target: c' }]);
    // options-only source into an enum-only target
    assert.equal(isAssignable(sel(['a']), s('select', { enum: ['a', 'b'] })).ok, true);
    assert.deepEqual(isAssignable(sel(['c']), s('select', { enum: ['a', 'b'] })).issues, [{ path: '', expected: 'select', message: 'Options not in target: c' }]);
    assert.deepEqual(isAssignable(sel(), s('select', { enum: ['a', 'b', null] })).issues, [{ path: '', expected: 'select', message: 'Any option, but the target allows only: a, b' }]);
    // both: validate accepts only values in both, so only those count
    assert.equal(isAssignable(s('select', { 'x-wb-options': ['a', 'b'], enum: ['a'] }), sel(['a'])).ok, true);
    assert.equal(isAssignable(sel(['a', 'b']), s('select', { 'x-wb-options': ['a', 'b'], enum: ['a'] })).ok, false);
    // list items declared by enum
    assert.equal(isAssignable(s('list', { items: s('select', { enum: ['x'] }) }), s('multi_select', { 'x-wb-options': ['x', 'y'] })).ok, true);
  });
  test('a multi_select without items has implied select items (nullable items are still reported)', () => {
    assert.deepEqual(isAssignable(s('list', { items: n(sel(['x'])) }), s('multi_select', { 'x-wb-options': ['x'] })).issues,
      [{ path: '[]', expected: 'select', message: 'May be empty, but the target is required' }]);
    assert.equal(isAssignable(s('multi_select', { 'x-wb-options': ['x'] }), s('list', { items: sel(['x', 'y']) })).ok, true);
    assert.equal(isAssignable(s('multi_select'), s('multi_select')).ok, true);
  });
  test('all issues are collected, not just the first', () => {
    const to = s('object', { properties: { a: s('number'), b: s('text'), c: s('date') }, required: ['a', 'b', 'c'] });
    const from = s('object', { properties: { c: s('date'), a: s('boolean') }, required: ['a', 'c'] });
    assert.deepEqual(isAssignable(from, to).issues, [
      { path: 'a', expected: 'number', message: 'Expected number, got boolean' },
      { path: 'b', expected: 'text', message: 'Missing required field' },
    ]);
  });
});
