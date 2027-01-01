import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { COLUMN_TYPES } from './column-types/registry.ts';
import { checklistSummary, PhotoChecklistOptionsSchema, validatePhotoChecklist } from './photo-checklist.ts';

const options = PhotoChecklistOptionsSchema.parse({
  groups: [
    { id: 'front', title: 'Front & Back', verdict: true, shots: [{ id: 'bumper', label: 'Front bumper', min: 2 }, { id: 'plate', label: 'Plate', allowNa: false, max: 1 }, { id: 'extra', label: 'Extra', required: false }] },
    { id: 'tools', title: 'Tools', shots: [{ id: 'jack', label: 'Jack' }] },
  ],
});
const photo = (n: string, extra = {}) => ({ path: `ws/t/r/${n}.jpg`, name: `${n}.jpg`, size: 10, mime: 'image/jpeg', ...extra });
const full = {
  shots: { bumper: { photos: [photo('a'), photo('b')] }, plate: { photos: [photo('c')] }, jack: { na: true, photos: [] } },
  groups: { front: { verdict: 'ok' } },
};

describe('[types] photo checklist options', () => {
  it('rejects duplicate ids, min > max and bad ids', () => {
    const bad = (groups: unknown) => PhotoChecklistOptionsSchema.safeParse({ groups }).success;
    assert.equal(bad([{ id: 'g', title: 'G', shots: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }]), false);
    assert.equal(bad([{ id: 'g', title: 'G', shots: [{ id: 'a', label: 'A', min: 3, max: 2 }] }]), false);
    assert.equal(bad([{ id: 'G!', title: 'G', shots: [{ id: 'a', label: 'A' }] }]), false);
    assert.equal(bad([]), false);
  });
});

describe('[types] validatePhotoChecklist', () => {
  it('treats empty as null, or Required when the column is required', () => {
    assert.deepEqual(validatePhotoChecklist(options, null, false), { ok: true, value: null });
    assert.deepEqual(validatePhotoChecklist(options, {}, false), { ok: true, value: null });
    assert.deepEqual(validatePhotoChecklist(options, undefined, true), { ok: false, message: 'Required' });
  });
  it('accepts a complete value when required', () => {
    assert.equal(validatePhotoChecklist(options, full, true).ok, true);
  });
  it('names what is missing when required', () => {
    const r = validatePhotoChecklist(options, { ...full, shots: { ...full.shots, bumper: { photos: [photo('a')] } } }, true);
    assert.deepEqual(r, { ok: false, message: 'Front bumper: 1 more photo needed (or mark N/A)' });
    const noVerdict = validatePhotoChecklist(options, { shots: full.shots }, true);
    assert.deepEqual(noVerdict, { ok: false, message: 'Front & Back: choose Ok or Not Ok' });
  });
  it('allows partial values when not required', () => {
    assert.equal(validatePhotoChecklist(options, { shots: { bumper: { photos: [photo('a')] } } }, false).ok, true);
  });
  it('enforces N/A rules', () => {
    assert.partialDeepStrictEqual(validatePhotoChecklist(options, { shots: { plate: { na: true, photos: [] } } }, false), { ok: false });
    assert.partialDeepStrictEqual(validatePhotoChecklist(options, { shots: { jack: { na: true, photos: [photo('a')] } } }, false), { ok: false });
    assert.partialDeepStrictEqual(validatePhotoChecklist(options, { shots: { jack: { na: false, photos: [] } } }, false), { ok: false });
  });
  it('rejects unknown ids, extra photos, bad types, long remarks and verdicts on plain groups', () => {
    const bad = (v: unknown) => validatePhotoChecklist(options, v, false).ok;
    assert.equal(bad({ shots: { nope: { photos: [] } } }), false);
    assert.equal(bad({ shots: { plate: { photos: [photo('a'), photo('b')] } } }), false);
    assert.equal(bad({ shots: { jack: { photos: [photo('a', { mime: 'application/pdf', name: 'a.pdf' })] } } }), false);
    assert.equal(bad({ shots: { jack: { photos: [photo('a', { mime: 'image/png' })] } } }), false); // extension mismatch
    assert.equal(bad({ shots: { jack: { photos: [photo('a', { remark: 'x'.repeat(281) })] } } }), false);
    assert.equal(bad({ groups: { tools: { verdict: 'ok' } } }), false);
    assert.equal(bad({ groups: { nope: { verdict: 'ok' } } }), false);
    assert.equal(bad({ extra: 1 }), false);
  });
  it('keeps an optional remark on a shot (e.g. why it is N/A) and bounds it', () => {
    const r = validatePhotoChecklist(options, { shots: { jack: { na: true, photos: [], remark: 'no jack in this model' } } }, false);
    assert.deepEqual(r, { ok: true, value: { shots: { jack: { photos: [], na: true, remark: 'no jack in this model' } } } });
    assert.equal(validatePhotoChecklist(options, { shots: { jack: { na: true, photos: [], remark: 'x'.repeat(281) } } }, false).ok, false);
  });
  it('allows a verdict on a group whose shots are all N/A', () => {
    const v = { shots: { bumper: { na: true, photos: [] }, plate: { photos: [photo('p')] } }, groups: { front: { verdict: 'not_ok' } } };
    assert.equal(validatePhotoChecklist(options, v, false).ok, true);
  });
  it('rejects more photos in all than the cell limit', () => {
    const many = PhotoChecklistOptionsSchema.parse({ groups: Array.from({ length: 11 }, (_, g) => ({ id: `g${g}`, title: 'G', shots: [{ id: `s${g}`, label: 'S', max: 10 }] })) });
    const shots = Object.fromEntries(many.groups.map((g, i) => [g.shots[0]!.id, { photos: Array.from({ length: 10 }, (_, k) => photo(`p${i}-${k}`)) }]));
    assert.deepEqual(validatePhotoChecklist(many, { shots }, false), { ok: false, message: 'At most 100 photos in all' });
  });
  it('ignores shots removed from the checklist in the summary', () => {
    const v = { shots: { gone: { photos: [photo('x')] }, jack: { photos: [photo('y')] } } } as never;
    assert.equal(checklistSummary(options, v), '1 of 4 shots');
  });
  it('accepts HEIC as stored', () => {
    assert.equal(validatePhotoChecklist(options, { shots: { jack: { photos: [photo('a', { name: 'a.HEIC', mime: 'image/heic' })] } } }, false).ok, true);
  });
  it('refuses a column without a valid checklist', () => {
    assert.partialDeepStrictEqual(validatePhotoChecklist(undefined, full, false), { ok: false });
  });
  it('summarises shots done', () => {
    assert.equal(checklistSummary(options, validatePhotoChecklist(options, full, true).ok ? (full as never) : null), '3 of 4 shots');
  });
});

describe('[types] photo_checklist descriptor', () => {
  const d = COLUMN_TYPES.get('photo_checklist')!;
  const column = { type: 'photo_checklist', required: false, options: { checklist: options } } as never;
  it('is registered as a json, unindexed, non-filterable-by-value user type', () => {
    assert.equal(d.kind, 'user');
    assert.equal(d.storage.pgType, 'jsonb');
    assert.deepEqual(d.filterOps, ['is_empty', 'is_not_empty']);
  });
  it('validates through the column options and formats a summary', () => {
    assert.partialDeepStrictEqual(d.validate(column, full), { ok: true });
    assert.equal(d.format(column, full as never), '3 of 4 shots');
    assert.equal(d.csv.decode(column, 'x'), undefined);
  });
});
