import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { AlterTableRequestSchema, RECORD_LAYOUT_LIMITS, TableSettingsSchema } from './index.ts';

const section = (over: Record<string, unknown> = {}) => ({ id: 's1', title: 'Customer', columns: 2, fields: ['name', 'email'], ...over });

describe('[ops-ui] table settings: record layout and count pills (CE-O5)', () => {
  test('a layout of sections and a pills column round-trip through the settings schema and the alter request', () => {
    const settings = { editFormId: 'f1', recordLayout: { sections: [section({ collapsed: true, visibleToRoles: ['support'] }), section({ id: 's2', title: 'Money', columns: 1, fields: ['amount'] })] }, countPills: { column: 'status' } };
    assert.deepEqual(TableSettingsSchema.parse(settings), settings);
    assert.deepEqual(AlterTableRequestSchema.parse({ settings }).settings, settings);
  });
  test('settings without the new keys stay valid (additive)', () => {
    assert.deepEqual(TableSettingsSchema.parse({ editFormId: 'f1' }), { editFormId: 'f1' });
    assert.deepEqual(TableSettingsSchema.parse({}), {});
  });
  test('unknown section keys, bad ids, empty titles, 3 columns, empty or duplicate fields and duplicate ids are refused', () => {
    const bad = (s: unknown) => assert.equal(TableSettingsSchema.safeParse({ recordLayout: { sections: s } }).success, false);
    bad([section({ extra: 1 })]);
    bad([section({ id: 'Has Space' })]);
    bad([section({ title: '   ' })]);
    bad([section({ columns: 3 })]);
    bad([section({ fields: [] })]);
    bad([section({ fields: ['a', 'a'] })]);
    bad([section(), section({ fields: ['other'] })]); // duplicate section id
    bad([section({ id: 'a', fields: ['x'] }), section({ id: 'b', fields: ['x'] })]); // a field in two sections
  });
  test('size caps: sections, fields per section, roles per section', () => {
    const many = (n: number, f: (i: number) => unknown) => Array.from({ length: n }, (_, i) => f(i));
    const ok = (s: unknown) => TableSettingsSchema.safeParse({ recordLayout: { sections: s } }).success;
    assert.equal(ok(many(RECORD_LAYOUT_LIMITS.sections, (i) => section({ id: `s${i}`, fields: [`f${i}`] }))), true);
    assert.equal(ok(many(RECORD_LAYOUT_LIMITS.sections + 1, (i) => section({ id: `s${i}`, fields: [`f${i}`] }))), false);
    assert.equal(ok([section({ fields: many(RECORD_LAYOUT_LIMITS.fields + 1, (i) => `f${i}`) })]), false);
    assert.equal(ok([section({ visibleToRoles: many(RECORD_LAYOUT_LIMITS.roles + 1, (i) => `r${i}`) })]), false);
  });
  test('pills need a column; the alter request still refuses other unknown settings keys', () => {
    assert.equal(TableSettingsSchema.safeParse({ countPills: {} }).success, false);
    assert.equal(AlterTableRequestSchema.safeParse({ settings: { nope: 1 } }).success, false);
  });
});
