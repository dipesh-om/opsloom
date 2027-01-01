import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { RELATED_VIEW_LIMITS, RelatedViewsSchema, TableSettingsSchema } from './index.ts';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const view = (over: Record<string, unknown> = {}) => ({ key: 'docs', label: 'Documents', source: { kind: 'link', linkColumnId: U1 }, placements: ['card'], ...over });

describe('[rows] related views settings schema', () => {
  test('a full view round-trips and is part of the table settings', () => {
    const v = view({ source: { kind: 'link', linkColumnId: U1, groupBy: U2, order: 'created_at' }, columns: [U2], placements: ['card', 'tab', 'sheet', 'step_form', 'page'] });
    assert.deepEqual(RelatedViewsSchema.parse([v]), [v]);
    assert.deepEqual(TableSettingsSchema.parse({ relatedViews: [view()] }), { relatedViews: [view()] });
  });

  test('filters take the rows query filter list (clauses and OR groups) and are bounded', () => {
    const f = [{ column: 'doc_type', op: 'eq', value: 'puc' }, { any: [{ column: 'a', op: 'is_empty' }, { column: 'b', op: 'is_empty' }] }];
    assert.deepEqual(RelatedViewsSchema.parse([view({ filters: f })]), [view({ filters: f })]);
    for (const bad of [[], [{ column: '', op: 'eq' }], [{ column: 'a', op: 'nope' }], Array.from({ length: 200 }, () => ({ column: 'a', op: 'eq', value: 1 }))])
      assert.equal(RelatedViewsSchema.safeParse([view({ filters: bad })]).success, false, JSON.stringify(bad).slice(0, 60));
  });

  test('a step view takes a status column id only; no columns or filters, no link keys', () => {
    const step = view({ source: { kind: 'step', statusColumnId: U1 } });
    assert.deepEqual(RelatedViewsSchema.parse([step]), [step]);
    for (const x of [view({ source: { kind: 'step' } }), view({ source: { kind: 'step', statusColumnId: U1, groupBy: U2 } }), { ...step, columns: [U2] }, { ...step, filters: [{ column: 'a', op: 'is_empty' }] }])
      assert.equal(RelatedViewsSchema.safeParse([x]).success, false, JSON.stringify(x));
  });

  test('bad shapes are refused: unknown keys, ids that are not uuids, empty lists, unknown placement or order', () => {
    const bad = (x: unknown) => assert.equal(RelatedViewsSchema.safeParse(x).success, false, JSON.stringify(x));
    bad([view({ extra: 1 })]);
    bad([view({ key: 'Bad Key' })]);
    bad([view({ label: '  ' })]);
    bad([view({ source: { kind: 'link', linkColumnId: 'x' } })]);
    bad([view({ source: { kind: 'step', linkColumnId: U1 } })]);
    bad([view({ source: { kind: 'link', linkColumnId: U1, order: 'name' } })]);
    bad([view({ columns: [] })]);
    bad([view({ columns: ['not-a-uuid'] })]);
    bad([view({ placements: [] })]);
    bad([view({ placements: ['popup'] })]);
  });

  test('duplicates and the size caps are refused', () => {
    const bad = (x: unknown) => assert.equal(RelatedViewsSchema.safeParse(x).success, false);
    bad([view(), view()]);
    bad([view({ placements: ['card', 'card'] })]);
    bad([view({ columns: [U1, U1] })]);
    bad(Array.from({ length: RELATED_VIEW_LIMITS.views + 1 }, (_, i) => view({ key: `v${i}` })));
  });
});
