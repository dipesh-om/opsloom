import { createHash } from 'node:crypto';
import { RuleDefinitionSchema, RULE_KEY_RE, type RuleKind } from '@wb/types';
import { validateRule } from '@wb/logic';
import { addEditor, isEdit, defaultDraft, definitionOf, draftHash, nestsDeeperThan, todayIn, type DraftContent } from './dto';

describe('[rules] draft defaults and hashing', () => {
  test.each(['expression', 'decision_table', 'term_list', 'code'] as RuleKind[])('the default %s draft is a valid definition', (kind) => {
    const d = defaultDraft(kind);
    const def = definitionOf(kind, d);
    expect(RuleDefinitionSchema.safeParse(def).success).toBe(true);
    expect(validateRule(def).filter((p) => p.level === 'error')).toEqual([]);
  });

  test('the content hash ignores key order and changes with content', () => {
    const a: DraftContent = { inputs: { x: { type: 'number', required: true } }, params: {}, body: { '+': [1, { var: 'x' }] }, output: { type: 'number' }, tests: [] };
    const reordered: DraftContent = { tests: [], output: { type: 'number' }, body: { '+': [1, { var: 'x' }] }, params: {}, inputs: { x: { required: true, type: 'number' } } };
    expect(draftHash('expression', a)).toBe(draftHash('expression', reordered));
    expect(draftHash('expression', a)).toMatch(/^[0-9a-f]{64}$/);
    expect(draftHash('expression', { ...a, body: { '+': [2, { var: 'x' }] } })).not.toBe(draftHash('expression', a));
    expect(draftHash('code', a)).not.toBe(draftHash('expression', a));
  });

  test('the content hash is stable for a draft with integer-like keys: any key order gives the same hash, which is pinned', () => {
    const a: DraftContent = { inputs: { x: { type: 'number', required: true } }, params: {}, body: { '10': 1, '2': 2, a: { '1': 'b', '0': 'a' } }, output: { type: 'number' }, tests: [] };
    const reordered: DraftContent = { tests: [], output: { type: 'number' }, body: { a: { '0': 'a', '1': 'b' }, '2': 2, '10': 1 }, params: {}, inputs: { x: { required: true, type: 'number' } } };
    expect(draftHash('expression', a)).toBe(draftHash('expression', reordered));
    // sorted by code unit at every level ("10" before "2"), the shared canonicalJson
    expect(draftHash('expression', a)).toBe(createHash('sha256').update('{"body":{"10":1,"2":2,"a":{"0":"a","1":"b"}},"inputs":{"x":{"required":true,"type":"number"}},"kind":"expression","output":{"type":"number"},"params":{},"tests":[]}').digest('hex'));
  });

  test('the key rule', () => {
    expect(RULE_KEY_RE.test('travel_allowance')).toBe(true);
    expect(RULE_KEY_RE.test('Fuel')).toBe(false);
  });
});

describe('[rules] request guards and dates', () => {
  test('nestsDeeperThan counts arrays and objects and survives any depth', () => {
    expect(nestsDeeperThan({ a: [1, { b: 2 }] }, 3)).toBe(false);
    expect(nestsDeeperThan({ a: [1, { b: [] }] }, 3)).toBe(true);
    expect(nestsDeeperThan(5, 0)).toBe(false);
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i++) deep = [deep];
    expect(nestsDeeperThan(deep, 256)).toBe(true);
  });

  test("todayIn is the workspace zone's calendar date; an unknown zone is UTC", () => {
    const at = new Date('2026-10-01T20:00:00Z');
    expect(todayIn('Asia/Kolkata', at)).toBe('2026-10-02');
    expect(todayIn('UTC', at)).toBe('2026-10-01');
    expect(todayIn('America/Los_Angeles', new Date('2026-10-02T03:00:00Z'))).toBe('2026-10-01');
    expect(todayIn('Not/AZone', at)).toBe('2026-10-01');
    expect(todayIn(null, at)).toBe('2026-10-01');
  });
});

describe('[rules] what counts as an edit of a draft', () => {
  const stored = { name: 'Fuel', description: null as string | null };
  test('the same canonical content, name and description is not an edit', () => {
    expect(isEdit('h', 'h', stored, {})).toBe(false);
    expect(isEdit('h', 'h', stored, { name: 'Fuel', description: null })).toBe(false);
  });
  test('a different content hash is an edit', () => expect(isEdit('h', 'h2', stored, {})).toBe(true));
  test('a different name or description is an edit', () => {
    expect(isEdit('h', 'h', stored, { name: 'Fuel 2' })).toBe(true);
    expect(isEdit('h', 'h', stored, { description: 'x' })).toBe(true);
  });
  test('key order in the body does not change the hash (canonical JSON), so a reordered resend is no edit', () => {
    const base = { inputs: {}, params: { a: { type: 'number', value: 1 }, b: { type: 'number', value: 2 } }, body: { '+': [1, 2] }, output: { type: 'number' }, tests: [] } as unknown as DraftContent;
    const reordered = { tests: [], output: { type: 'number' }, body: { '+': [1, 2] }, params: { b: { value: 2, type: 'number' }, a: { value: 1, type: 'number' } }, inputs: {} } as unknown as DraftContent;
    expect(isEdit(draftHash('expression', base), draftHash('expression', reordered), stored, {})).toBe(false);
  });
  test('addEditor keeps a set in first-edit order', () => {
    expect(addEditor([], 'a')).toEqual(['a']);
    expect(addEditor(['a', 'b'], 'a')).toEqual(['a', 'b']);
    expect(addEditor(['a'], 'b')).toEqual(['a', 'b']);
  });
});
