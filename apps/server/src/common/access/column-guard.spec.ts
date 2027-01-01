import type { EffectiveAccess } from '@wb/types';
import { tableMetaFixture } from '../../modules/access/scope/fixtures';
import { assertReadable, assertWritable, stripHidden, visibleColumns } from './column-guard';

function accessFixture(columns: Record<string, EffectiveAccess['columns'][string]>): EffectiveAccess {
  return { tableId: 't', actions: ['view', 'edit'], columns, transitions: {}, startable: [], canManage: false };
}

describe('[access] column guard', () => {
  const access = accessFixture({ salary: 'hidden', amount: 'read', title: 'edit' });

  test('stripHidden drops hidden and unknown columns only', () => {
    expect(stripHidden({ salary: 1, amount: 2, title: 'x' }, access)).toEqual({ amount: 2, title: 'x' });
    expect(stripHidden({ unknownColumn: 1 }, access)).toEqual({});
  });

  test('assertReadable: hidden_column for a hidden column, passes for read/edit', () => {
    expect(() => assertReadable(access, ['salary'])).toThrow(expect.objectContaining({ code: 'hidden_column' }));
    expect(() => assertReadable(access, ['amount', 'title'])).not.toThrow();
  });

  test('assertWritable: hidden -> column_hidden, read (incl. status/system) -> column_read_only, edit -> ok', () => {
    expect(() => assertWritable(access, ['salary'])).toThrow(expect.objectContaining({ code: 'column_hidden' }));
    expect(() => assertWritable(access, ['amount'])).toThrow(expect.objectContaining({ code: 'column_read_only' }));
    expect(() => assertWritable(access, ['title'])).not.toThrow();
  });

  test('visibleColumns lists only non-hidden, non-deleted columns', () => {
    const t = tableMetaFixture({ salary: 'number', amount: 'number', title: 'text' });
    const acc = accessFixture({
      salary: 'hidden',
      amount: 'read',
      title: 'edit',
      row_no: 'read',
      created_at: 'read',
      updated_at: 'read',
      created_by: 'read',
      updated_by: 'read',
    });
    const keys = visibleColumns(acc, t).map((c) => c.key);
    expect(keys).not.toContain('salary');
    expect(keys).toEqual(expect.arrayContaining(['amount', 'title', 'row_no']));
  });

  describe('a key missing from the access map is hidden (fail closed), inherited names included', () => {
    const sparse = accessFixture({ title: 'edit' });

    test('visibleColumns leaves out a column the map does not list', () => {
      const t = tableMetaFixture(Object.fromEntries([['title', 'text'], ['unlisted', 'text'], ['constructor', 'text']] as const));
      const keys = visibleColumns(sparse, t).map((c) => c.key);
      expect(keys).toContain('title');
      expect(keys).not.toContain('unlisted');
      expect(keys).not.toContain('constructor');
    });

    test('stripHidden drops an unlisted key, including one named like an Object.prototype member', () => {
      expect(stripHidden({ title: 1, unlisted: 2, constructor: 3, toString: 4 }, sparse)).toEqual({ title: 1 });
    });

    test('assertReadable throws hidden_column for an unlisted or inherited key', () => {
      expect(() => assertReadable(sparse, ['unlisted'])).toThrow(expect.objectContaining({ code: 'hidden_column' }));
      expect(() => assertReadable(sparse, ['constructor'])).toThrow(expect.objectContaining({ code: 'hidden_column' }));
    });

    test('assertWritable throws column_hidden for an unlisted or inherited key', () => {
      expect(() => assertWritable(sparse, ['unlisted'])).toThrow(expect.objectContaining({ code: 'column_hidden' }));
      expect(() => assertWritable(sparse, ['constructor'])).toThrow(expect.objectContaining({ code: 'column_hidden' }));
    });
  });
});
