import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import rawCases from './cases.json' with { type: 'json' };
import type { SchemaCaseFile } from './cases.ts';
import type { TypeIssue, WbType } from './model.ts';
import type { ColumnType } from '../columns.ts';
import { validate } from './validate.ts';
import { validateCell } from './validate-cell.ts';
import { SYSTEM_COLUMN_TYPES } from './from-columns.ts';
import { col, JSON_TYPE } from './test-helpers.ts';

const cases = rawCases as unknown as SchemaCaseFile;

// JSON_TYPE is a Record<WbType, …>, so this list is exhaustive by construction (model.ts keeps WB_TYPES private).
const WB_TYPES = Object.keys(JSON_TYPE) as WbType[];
const SYSTEM_TYPES = SYSTEM_COLUMN_TYPES;
const WRITABLE_TYPES: readonly ColumnType[] = [
  'text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox',
  'single_select', 'multi_select', 'member', 'link', 'file', 'photo_checklist', 'location', 'sensitive',
];

const has = (list: readonly { name: string }[], prefix: string) => list.some((c) => c.name.startsWith(`${prefix} `) || c.name === prefix);

describe('[types] validator case file', () => {
  test('version 1', () => assert.equal(cases.version, 1));
  for (const c of cases.validate) {
    test(`validate: ${c.name}`, () => {
      const r = validate(c.schema, c.value);
      assert.equal(r.ok, c.ok, JSON.stringify(r));
      if (c.ok) {
        if ('out' in c) assert.deepEqual((r as { value: unknown }).value, c.out);
      } else {
        assert.deepEqual((r as { issues: TypeIssue[] }).issues, c.issues);
      }
    });
  }
  test('coverage: every WbType has valid, invalid and null cases; names are unique', () => {
    for (const t of WB_TYPES) {
      for (const tag of ['valid', 'invalid', 'null when nullable', 'null when not nullable']) assert.ok(has(cases.validate, `${t} ${tag}`), `${t} ${tag}`);
    }
    const names = [...cases.validate, ...cases.validateCell].map((c) => c.name);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    assert.deepEqual(dupes, []);
  });
  test('coverage: every validator message the plan pins has a case', () => {
    const messages = new Set(cases.validate.flatMap((c) => (c.ok ? [] : c.issues.map((i) => i.message))));
    for (const m of [
      'Must be at least 2 characters', 'Must be at most 3 characters', 'Invalid format', 'Must be at least 1', 'Must be at most 5',
      'Must be a multiple of 5', 'Must be a whole number', 'Must have at most 2 decimal places', 'Pick one of the options',
      'Invalid date', 'Invalid date and time', 'Invalid email', 'Invalid URL', 'Invalid UUID', 'Required', 'Unknown field',
    ]) assert.ok(messages.has(m), m);
  });
});

describe('[rows] validateCell case file', () => {
  for (const c of cases.validateCell) {
    test(`validateCell: ${c.name}`, () =>
      assert.deepEqual(validateCell(col(c.column.type, c.column), c.value), c.ok ? { ok: true, value: c.out } : { ok: false, message: c.message }));
  }
  test('coverage: every writable ColumnType has valid, invalid, empty and required-empty cases', () => {
    for (const t of WRITABLE_TYPES) {
      for (const tag of ['valid', 'invalid', 'empty', 'required-empty']) {
        assert.ok(cases.validateCell.some((c) => c.column.type === t && c.name.startsWith(`${t} ${tag}`)), `${t} ${tag}`);
      }
    }
  });
  test('coverage: status and each system column type have a read-only case', () => {
    const readOnly = (t: ColumnType, message: string) =>
      cases.validateCell.some((c) => c.column.type === t && !c.ok && c.message === message);
    assert.ok(readOnly('status', 'Written only by the workflow'), 'status');
    for (const t of SYSTEM_TYPES) assert.ok(readOnly(t, 'Read-only column'), t);
    assert.equal(WRITABLE_TYPES.length + 1 + SYSTEM_TYPES.length, 24);
  });
  test('coverage: every cell message the plan pins has a case', () => {
    const messages = new Set(cases.validateCell.flatMap((c) => (c.ok ? [] : [c.message])));
    for (const m of [
      'Required', 'Must be a whole number', 'Must be at least 1', 'Must have at most 2 decimal places', 'Must be at most 3 characters',
      'Invalid format', 'Invalid phone number', 'Invalid email', 'Invalid URL', 'Invalid date', 'Pick one of the options', 'Invalid UUID',
    ]) assert.ok(messages.has(m), m);
  });
});
