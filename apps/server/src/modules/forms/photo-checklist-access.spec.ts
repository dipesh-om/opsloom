import type { AccessLevel, FormDefinition } from '@wb/types';
import { checklistWriteRefusals, CHECKLIST_NOT_EDITABLE } from './photo-checklist-access';

const def = (extra: unknown[] = []): Pick<FormDefinition, 'sections'> =>
  ({
    sections: [
      {
        id: 's1',
        title: 'S',
        description: null,
        columns: 1,
        visible_if: null,
        fields: [{ key: 'note', type: 'text', column: 'note' }, { key: 'photos', type: 'photo_checklist', column: 'photos' }, ...extra],
      },
    ],
  }) as never;
const value = { shots: { bumper: { photos: [{ path: 'p/1.jpg', name: '1.jpg', size: 4, mime: 'image/jpeg' }] } } };
const levels = (photos: AccessLevel | undefined): Record<string, AccessLevel> => ({ note: 'edit', ...(photos ? { photos } : {}) });

describe('[engine] checklistWriteRefusals', () => {
  test('a changed checklist value on a read or hidden column is refused', () => {
    for (const l of ['read', 'hidden'] as const) {
      expect(checklistWriteRefusals(def(), levels(l), { note: 'x', photos: value }, null)).toEqual({ photos: CHECKLIST_NOT_EDITABLE });
    }
    // a column with no level at all is hidden (fail closed)
    expect(checklistWriteRefusals(def(), levels(undefined), { photos: value }, null)).toEqual({ photos: CHECKLIST_NOT_EDITABLE });
  });
  test('an editable column, no value, or the stored value sent back unchanged is fine', () => {
    expect(checklistWriteRefusals(def(), levels('edit'), { photos: value }, null)).toEqual({});
    expect(checklistWriteRefusals(def(), levels('read'), { note: 'x' }, null)).toEqual({});
    expect(checklistWriteRefusals(def(), levels('read'), { photos: null }, null)).toEqual({});
    // key order does not matter; the hidden column never counts as "unchanged"
    const reordered = { shots: { bumper: { photos: [{ mime: 'image/jpeg', size: 4, name: '1.jpg', path: 'p/1.jpg' }] } } };
    expect(checklistWriteRefusals(def(), levels('read'), { photos: reordered }, { photos: value })).toEqual({});
    expect(checklistWriteRefusals(def(), levels('hidden'), { photos: value }, { photos: value })).toEqual({ photos: CHECKLIST_NOT_EDITABLE });
  });
  test('a different value than the stored one is refused', () => {
    expect(checklistWriteRefusals(def(), levels('read'), { photos: { shots: {} } }, { photos: value })).toEqual({ photos: CHECKLIST_NOT_EDITABLE });
  });
  test('other field types and run-local checklist fields are not judged', () => {
    const local = { key: 'extra', type: 'photo_checklist' };
    expect(checklistWriteRefusals(def([local]), levels('edit'), { extra: value, note: 'x' }, null)).toEqual({});
    expect(checklistWriteRefusals(def([local]), { note: 'read' }, { extra: value, note: 'x' }, null)).toEqual({});
  });
});
