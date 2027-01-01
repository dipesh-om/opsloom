import type { ColumnDTO, ColumnType, SyncMapping } from '@wb/types';
import type { MappedRecord } from './mapping';
import { assertNoWebhookMatchBy, failPendingReferences, matchByProblem } from './match-by';

const col = (key: string, type: ColumnType, o: Partial<ColumnDTO> = {}): ColumnDTO => ({
  id: `col_${key}`, tableId: 'tbl', key, label: key, type, position: 0, required: false, unique: false, defaultValue: null, options: {}, rules: {},
  width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: 'ready',
  calc: null, calcStatus: null, calcHiddenOverride: false, ...o,
});
const link = col('drawdown', 'link', { linkTableId: 'tbl_drawdowns' });
const ref = col('reference', 'text', { unique: true });

describe('[inflow] matchBy save-time rules', () => {
  test('a link column matched by a unique, ready, visible column is fine', () => {
    expect(matchByProblem(link, ref, true)).toBeNull();
  });
  test('only a link column can be matched', () => {
    expect(matchByProblem(col('note', 'text'), ref, true)).toBe('Match by works only on a link column');
    expect(matchByProblem(undefined, ref, true)).toBe('Match by works only on a link column');
  });
  test('the match column must exist on the linked table', () => {
    expect(matchByProblem(link, undefined, true)).toBe('The match column does not exist on the linked table');
    expect(matchByProblem(link, { ...ref, deletedAt: '2026-01-01T00:00:00Z' }, true)).toBe('The match column does not exist on the linked table');
  });
  test('the match column must be unique', () => {
    expect(matchByProblem(link, { ...ref, unique: false }, true)).toBe('The match column must be unique');
  });
  test('its unique index must be ready', () => {
    expect(matchByProblem(link, { ...ref, indexStatus: 'building' }, true)).toBe("The match column's unique index is not ready (building)");
    expect(matchByProblem(link, { ...ref, indexStatus: 'failed' }, true)).toBe("The match column's unique index is not ready (failed)");
  });
  test('a sensitive column or a type with no unique mode cannot be matched on', () => {
    expect(matchByProblem(link, col('secret', 'sensitive', { unique: true }), true)).toBe('A sensitive column cannot be matched on');
    expect(matchByProblem(link, col('flag', 'checkbox', { unique: true }), true)).toBe('A checkbox column cannot be matched on');
  });
  test('the saver must be able to see the match column', () => {
    expect(matchByProblem(link, ref, false)).toBe("You can't see the match column");
  });
});

describe('[inflow] matchBy on a webhook sync', () => {
  const m = (matchBy?: { columnId: string }): SyncMapping[] => [{ source: '$.a', columnId: 'c1' }, { source: '$.b', columnId: 'c2', ...(matchBy ? { matchBy } : {}) }];
  test('is refused, naming the mapping row; other triggers and plain mappings pass', () => {
    expect(() => assertNoWebhookMatchBy('webhook', m({ columnId: 'x' }))).toThrow(/mapping\[1\]\.matchBy: A webhook sync cannot match/);
    expect(() => assertNoWebhookMatchBy('webhook', m())).not.toThrow();
    for (const t of ['manual', 'schedule']) expect(() => assertNoWebhookMatchBy(t, m({ columnId: 'x' }))).not.toThrow();
  });
});

describe('[inflow] a webhook record with a reference still waiting', () => {
  const rec = (o: Partial<MappedRecord> = {}): MappedRecord => ({ values: { amount: 10 }, errors: {}, skipped: false, key: null, hash: '', pending: {}, ...o });

  test('fails with one error per waiting column and keeps the errors it already had', () => {
    const out = failPendingReferences(rec({ errors: { amount: 'bad' }, pending: { drawdown: 'DD-0001', other: 'X' } }));
    expect(out.errors).toEqual({ amount: 'bad', drawdown: 'A webhook sync cannot match a link column by reference', other: 'A webhook sync cannot match a link column by reference' });
  });

  test('a record with nothing waiting comes back as it was', () => {
    const r = rec({ key: 'k', hash: 'h' });
    expect(failPendingReferences(r)).toBe(r);
  });
});
