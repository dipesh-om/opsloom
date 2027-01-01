import type { ActivityItem, ActivityKind, EffectiveAccess } from '@wb/types';
import { collapseEdits, decodeFeedCursor, encodeFeedCursor, stripActivity } from './activity.service';

const item = (kind: ActivityKind, changes: unknown, extra: Record<string, unknown> = {}): ActivityItem => ({
  id: 'i1', kind, at: '2026-01-01T10:00:00.000000Z', actorId: 'u1', actorName: null, data: { origin: 'ui', changes, ...extra },
});
const edit = (actor: string, hhmm: string, changes: unknown[], origin = 'ui'): ActivityItem => ({
  id: `${actor}-${hhmm}`, kind: 'edit', at: `2026-01-01T${hhmm}:00.000000Z`, actorId: actor, actorName: null, data: { origin, changes },
});
const KEYS = ['salary', 'amount', 'bonus'];
const CTX = { columnKeys: KEYS, columnKeyById: new Map<string, string>([['c-amount', 'amount']]) };
const ACC = { columns: { salary: 'hidden', amount: 'read' } } as unknown as EffectiveAccess;

describe('[collab] activity post-processing', () => {
  test('hidden changes stripped; an edit left empty is dropped', () => {
    expect(stripActivity(item('edit', [{ column: 'salary', old: 1, new: 2 }]), ACC, CTX)).toBeNull();
    expect(stripActivity(item('workflow_write', [{ column: 'salary', old: 1, new: 2 }, { column: 'amount', old: 1, new: 2 }]), ACC, CTX)!.data.changes).toEqual([{ column: 'amount', old: 1, new: 2 }]);
    expect(stripActivity(item('transition', [{ column: 'salary', old: 1, new: 2 }], { statusColumnId: 'c-amount' }), ACC, CTX)).not.toBeNull();
  });
  test('[security] a column missing from the access map is hidden; transition input and steps lose hidden keys', () => {
    expect(stripActivity(item('edit', [{ column: 'bonus', old: 1, new: 2 }]), ACC, CTX)).toBeNull();
    const t = stripActivity(item('transition', [{ column: 'salary', old: 1, new: 2 }], { statusColumnId: 'c-amount', input: { salary: 5, note: 'x' }, steps: [{ key: 's', message: 'salary is 9', result: { salary: 9, amount: 1 } }] }), ACC, CTX)!;
    expect(JSON.stringify(t)).not.toContain('salary');
    expect(t.data.input).toBeNull();
    expect(t.data.inputHidden).toBe(true);
    expect(t.data.steps).toEqual([{ key: 's', result: { amount: 1 } }]);
  });
  test('[security] a viewer with no hidden column sees input, steps and context diffs', () => {
    const all = { columns: { salary: 'read', amount: 'read', bonus: 'read' } } as unknown as EffectiveAccess;
    const t = stripActivity(item('transition', { 'ctx.total': { from: 1, to: 2 } }, { statusColumnId: 'c-amount', input: { sal: 5 }, steps: [{ key: 's', message: 'ok' }] }), all, CTX)!;
    expect(t.data).toMatchObject({ input: { sal: 5 }, changes: { 'ctx.total': { from: 1, to: 2 } }, steps: [{ key: 's', message: 'ok' }] });
    expect(t.data.inputHidden).toBeUndefined();
  });
  test('[security] D context-diff changes and a mapped input never reach a viewer with a hidden column; a deleted column fails closed', () => {
    const t = stripActivity(item('transition', { 'ctx.pay': { from: 1, to: 99999 } }, { statusColumnId: 'c-amount', input: { sal: 99999 } }), ACC, CTX)!;
    expect(JSON.stringify(t)).not.toContain('99999');
    expect(t.data.changes).toEqual({});
    // no live column is hidden, but access lists a key that is no longer a live column (deleted): fail closed
    const deleted = { columns: { amount: 'read', salary: 'read', bonus: 'read', gone: 'hidden' } } as unknown as EffectiveAccess;
    expect(stripActivity(item('transition', {}, { statusColumnId: 'c-amount', input: { sal: 1 } }), deleted, CTX)!.data.input).toBeNull();
    const unlisted = { columns: { amount: 'read', salary: 'read', bonus: 'read', ghost: 'read' } } as unknown as EffectiveAccess;
    expect(stripActivity(item('transition', {}, { statusColumnId: 'c-amount', input: { sal: 1 } }), unlisted, CTX)!.data.input).toBeNull();
    // an object-shaped change on an edit is emptied and the item dropped for such a viewer
    expect(stripActivity(item('edit', { 'a.b': { from: 1, to: 2 } }), ACC, CTX)).toBeNull();
  });
  test('[security] an assignment in a hidden status column is dropped', () => {
    const a = (key: string | null): ActivityItem => ({ id: 'a', kind: 'assignment', at: 'x', actorId: null, actorName: null, data: { statusColumnKey: key, added: ['u'], removed: [] } });
    expect(stripActivity(a('salary'), ACC, CTX)).toBeNull();
    expect(stripActivity(a('amount'), ACC, CTX)).not.toBeNull();
    expect(stripActivity(a(null), ACC, CTX)).not.toBeNull();
  });
  test('[security] a transition of a hidden or unknown status column is dropped', () => {
    const t = item('transition', [], { statusColumnId: 'c-salary' });
    expect(stripActivity(t, ACC, { columnKeys: KEYS, columnKeyById: new Map([['c-salary', 'salary']]) })).toBeNull();
    expect(stripActivity(t, ACC, { columnKeys: KEYS, columnKeyById: new Map() })).toBeNull();
    expect(stripActivity(t, ACC, { columnKeys: KEYS, columnKeyById: new Map([['c-salary', 'amount']]) })).not.toBeNull();
  });
  test('adjacent edits by one person collapse keeping first old and last new', () =>
    expect(collapseEdits([edit('c', '10:10', [{ column: 'amount', old: 2, new: 3 }]), edit('c', '10:05', [{ column: 'amount', old: 1, new: 2 }])])).toEqual([
      expect.objectContaining({ id: 'c-10:10', data: expect.objectContaining({ changes: [{ column: 'amount', old: 1, new: 3 }] }) }),
    ]));
  test('edits by different people or more than 15 minutes apart stay separate', () =>
    expect(collapseEdits([edit('c', '10:30', []), edit('c', '10:10', []), edit('d', '10:09', [])])).toHaveLength(3));
  test('a transition without a resolvable status column is dropped (fail closed)', () =>
    expect(stripActivity(item('transition', []), ACC, CTX)).toBeNull());
  test('null actors never collapse; a cancelling pair stays as two items; the window is measured from the surviving item', () => {
    const nul = (hhmm: string) => ({ ...edit('x', hhmm, [{ column: 'amount', old: 1, new: 2 }]), actorId: null });
    expect(collapseEdits([nul('10:10'), nul('10:09')])).toHaveLength(2);
    const e = (id: string, hhmm: string, o: number, n: number) => ({ ...edit('c', hhmm, [{ column: 'amount', old: o, new: n }]), id });
    const out = collapseEdits([e('K', '10:30', 3, 4), e('L', '10:10', 2, 3), e('M', '10:05', 3, 2), e('N', '10:04', 1, 3)]);
    expect(out.map((i) => i.id)).toEqual(['K', 'L', 'M']);
    expect(out[2]!.data.changes).toEqual([{ column: 'amount', old: 1, new: 2 }]);
    expect(collapseEdits([e('P', '10:10', 1, 2), e('Q', '10:05', 2, 1)]).map((i) => i.id)).toEqual(['P', 'Q']);
  });
  test('a run never spans more than 15 minutes overall', () => {
    const e = (hhmm: string, o: number) => edit('c', hhmm, [{ column: 'amount', old: o, new: o + 1 }]);
    expect(collapseEdits([e('10:20', 3), e('10:12', 2), e('10:04', 1)]).map((i) => i.id)).toEqual(['c-10:20', 'c-10:04']);
  });
  test('another origin, or a non-edit in between, breaks the run', () => {
    expect(collapseEdits([edit('c', '10:10', [], 'api'), edit('c', '10:09', [], 'ui')])).toHaveLength(2);
    const note = { ...edit('c', '10:08', []), kind: 'comment' as const };
    expect(collapseEdits([edit('c', '10:10', []), note, edit('c', '10:07', [])])).toHaveLength(3);
  });
});

describe('[collab] feed cursor', () => {
  const id = '0192f2a0-7b1c-7000-8000-000000000001';
  test('round trips nextCursor and accepts before + beforeId', () => {
    const at = '2026-01-01T10:00:00.123456Z';
    expect(decodeFeedCursor(encodeFeedCursor({ at, id }), undefined)).toEqual({ at, id });
    expect(decodeFeedCursor(at, id)).toEqual({ at, id });
    expect(decodeFeedCursor('2026-01-01T10:00:00Z', id)!.at).toBe('2026-01-01T10:00:00.000000Z');
    expect(decodeFeedCursor(undefined, undefined)).toBeNull();
  });
  test.each([['2026-02-30T10:00:00Z', 'u'], ['2026-13-01T10:00:00Z', 'u'], ['0000-01-01T00:00:00Z', 'u'], ['2026-01-01T24:00:00Z', 'u']])('calendar-invalid %s is invalid_cursor', (b) =>
    expect(() => decodeFeedCursor(b, id)).toThrow(expect.objectContaining({ code: 'invalid_cursor' })));
  test.each([['garbage', undefined], ['2026-01-01T10:00:00.1Z', undefined], ['2026-01-01T10:00:00.1Z', 'nope']])('rejects %s / %s', (b, bid) =>
    expect(() => decodeFeedCursor(b, bid)).toThrow(expect.objectContaining({ code: 'invalid_cursor' })));

});

describe('[collab] activity: a key reused by a younger column', () => {
  const T = (iso: string) => Date.parse(iso);
  const all = { columns: { salary: 'read', amount: 'read', bonus: 'read' } } as unknown as EffectiveAccess;
  const born = (m: Record<string, string>) => ({ ...CTX, columnCreatedAt: new Map(Object.entries(m).map(([k, v]) => [k, T(v)])) });
  const OLD = '2025-12-01T00:00:00Z';
  const NEW = '2026-02-01T00:00:00Z'; // item.at is 2026-01-01
  test('[security] a change older than the live column of that key is dropped; a key that is not a live column too (fail closed)', () => {
    const ctx = born({ salary: NEW, amount: OLD });
    expect(stripActivity(item('edit', [{ column: 'salary', old: 1, new: 2 }]), all, ctx)).toBeNull();
    expect(stripActivity(item('edit', [{ column: 'amount', old: 1, new: 2 }]), all, ctx)!.data.changes).toEqual([{ column: 'amount', old: 1, new: 2 }]);
    expect(stripActivity(item('edit', [{ column: 'bonus', old: 1, new: 2 }]), all, born({ amount: OLD }))).toBeNull();
  });
  test('[security] a transition older than a live column loses input, context changes and the reused key in steps, like a hidden column', () => {
    const t = stripActivity(item('transition', { 'ctx.pay': { from: 1, to: 99999 } }, { statusColumnId: 'c-amount', input: { salary: 99999 }, steps: [{ key: 's', message: 'salary 99999', result: { salary: 99999, amount: 1 } }] }), all, born({ salary: NEW, amount: OLD }))!;
    expect(JSON.stringify(t)).not.toContain('99999');
    expect(t.data.inputHidden).toBe(true);
    expect(t.data.steps).toEqual([{ key: 's', result: { amount: 1 } }]);
    // no younger column: unchanged for a viewer with no hidden column
    expect(stripActivity(item('transition', {}, { statusColumnId: 'c-amount', input: { salary: 5 } }), all, born({ salary: OLD, amount: OLD, bonus: OLD }))!.data.input).toEqual({ salary: 5 });
  });
});
