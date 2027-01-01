import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CommitEffectSchema, FOR_EACH_MAX, FOR_EACH_ROOT_NAMES, LIMITS, RowTargetSchema } from './index.ts';

const fire = { key: 'f', kind: 'fire_transition', table: 'rows_t', target: { id: '{{item.id}}' }, transitionKey: 'replace_system', input: { note: '{{item.note}}' } };
const create = { key: 'c', kind: 'create_row', table: 'rows_t', values: { title: '{{item.title}}', due_date: '$.item.due', agreement: '{{row.id}}' } };
const forEach = (over: Record<string, unknown> = {}) => ({ key: 'loop', kind: 'for_each', table: '', over: 'transforms.plan.items', effect: fire, ...over });

describe('[engine] for_each commit effect', () => {
  test('accepts a fire_transition inner effect with an id target and input, and a create_row inner effect', () => {
    assert.equal(CommitEffectSchema.safeParse(forEach()).success, true);
    assert.equal(CommitEffectSchema.safeParse(forEach({ effect: create, as: 'entry', max: Math.floor(FOR_EACH_MAX / 2), onItemFailure: 'skip' })).success, true);
  });
  test('the item cap is positive and not above the bulk limit', () => {
    assert.ok(FOR_EACH_MAX >= 1 && FOR_EACH_MAX <= LIMITS.bulkMax);
    assert.equal(CommitEffectSchema.safeParse(forEach({ max: FOR_EACH_MAX })).success, true);
  });
  test('rejects max out of range, an unknown onItemFailure, and a bad as', () => {
    for (const max of [FOR_EACH_MAX + 1, 0, -1, 1.5]) assert.equal(CommitEffectSchema.safeParse(forEach({ max })).success, false, `max ${max}`);
    assert.equal(CommitEffectSchema.safeParse(forEach({ onItemFailure: 'retry' })).success, false);
    for (const as of ['', '1x', 'a-b', 'a.b']) assert.equal(CommitEffectSchema.safeParse(forEach({ as })).success, false, `as ${as}`);
  });
  test('rejects an inner for_each, ledger_post or update_row', () => {
    assert.equal(CommitEffectSchema.safeParse(forEach({ effect: forEach() })).success, false);
    assert.equal(CommitEffectSchema.safeParse(forEach({ effect: { key: 'l', kind: 'ledger_post', table: '' } })).success, false);
    assert.equal(CommitEffectSchema.safeParse(forEach({ effect: { ...create, kind: 'update_row' } })).success, false);
  });
  test('needs over and effect, and refuses target, values and a table of its own', () => {
    assert.equal(CommitEffectSchema.safeParse({ key: 'loop', kind: 'for_each', table: '', effect: create }).success, false);
    assert.equal(CommitEffectSchema.safeParse({ key: 'loop', kind: 'for_each', table: '', over: 'transforms.a.b' }).success, false);
    assert.equal(CommitEffectSchema.safeParse(forEach({ target: { id: 'x' } })).success, false);
    assert.equal(CommitEffectSchema.safeParse(forEach({ values: { a: 1 } })).success, false);
    assert.equal(CommitEffectSchema.safeParse(forEach({ table: 'rows_t' })).success, false);
  });
  test('the other kinds do not take the for_each fields', () => {
    assert.equal(CommitEffectSchema.safeParse({ ...create, over: 'transforms.a.b' }).success, false);
    assert.equal(CommitEffectSchema.safeParse({ ...create, effect: create }).success, false);
    assert.equal(CommitEffectSchema.safeParse(create).success, true);
  });
  test('names the 11 root names', () => {
    assert.deepEqual([...FOR_EACH_ROOT_NAMES].sort(), ['actor', 'calls', 'effects', 'from', 'input', 'now', 'row', 'run', 'to', 'transforms', 'transition']);
  });
});

describe('[engine] RowTargetSchema id target', () => {
  test('accepts { id: template }', () => {
    assert.equal(RowTargetSchema.safeParse({ id: '{{item.id}}' }).success, true);
  });
  test('refuses an empty id or extra keys', () => {
    assert.equal(RowTargetSchema.safeParse({ id: '' }).success, false);
    assert.equal(RowTargetSchema.safeParse({ id: 'x', linkColumn: 'y' }).success, false);
  });
});
