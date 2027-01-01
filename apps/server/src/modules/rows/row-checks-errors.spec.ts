import type { ResolvedAccess, RowCheck, TableMeta } from '@wb/types';
import { blockedByChecks } from './row-writer';
import { readRuleIssues, toRowDTO } from './row-mapper';

const meta = { columnsByKey: new Map([['scheme', {}], ['year', {}], ['cost', {}]]), table: { checks: [] as RowCheck[] } } as unknown as TableMeta;
const access = (hidden: string[]): ResolvedAccess => ({ columns: Object.fromEntries(['scheme', 'year', 'cost'].map((k) => [k, hidden.includes(k) ? 'hidden' : 'edit'])) }) as unknown as ResolvedAccess;
const check = (over: Partial<RowCheck> = {}): RowCheck => ({ key: 'c', label: 'C', expression: true, severity: 'block', message: 'Too old', columns: ['scheme'], ...over });
const errorsOf = (e: unknown): Record<string, string> => (e as { details: { errors: Record<string, string> } }).details.errors;

describe('[rules] blocked by row checks', () => {
  test('the message goes on each named column', () => {
    const e = blockedByChecks(access([]), [{ check: check({ columns: ['scheme', 'year'] }), message: 'Too old', reads: [] }]);
    expect(errorsOf(e)).toEqual({ scheme: 'Too old', year: 'Too old' });
  });
  test('a check naming a hidden column gives a generic message that names no column', () => {
    const e = blockedByChecks(access(['cost']), [{ check: check({ message: 'cost above 5', columns: ['cost'] }), message: 'cost above 5', reads: [] }]);
    expect(errorsOf(e)).toEqual({ _value: 'This row does not pass a check on this table' });
    expect(JSON.stringify(e)).not.toContain('cost');
  });
  test('a check that reads a hidden column through its input mapping is generic too', () => {
    const e = blockedByChecks(access(['cost']), [{ check: check({ message: 'Too old', inputs: { c: { column: 'cost' } } }), message: 'Too old', reads: ['cost'] }]);
    expect(errorsOf(e)).toEqual({ _value: 'This row does not pass a check on this table' });
  });
  test('the reads the check evaluation computed (auto-bound hidden column) make it generic', () => {
    const e = blockedByChecks(access(['cost']), [{ check: check({ message: 'Too old' }), message: 'Too old', reads: ['scheme', 'cost'] }]);
    expect(errorsOf(e)).toEqual({ _value: 'This row does not pass a check on this table' });
  });
  test('a check naming no column goes under _value', () => {
    expect(errorsOf(blockedByChecks(access([]), [{ check: check({ columns: [] }), message: 'Too old', reads: [] }]))).toEqual({ _value: 'This row does not pass a check on this table' });
  });
});

describe('[rules] check issues on a read', () => {
  test('an issue is shown only to a reader who sees every column the check named and read', () => {
    const m = { ...meta, table: { checks: [check()] } } as unknown as TableMeta;
    const issue = { kind: 'check', key: 'c', code: 'check_failed', message: 'Too old', severity: 'warn', columns: ['scheme', 'cost'], at: '2026-10-02T00:00:00.000Z' };
    const rec = { id: '00000000-0000-7000-8000-000000000001', row_no: 1, version: 1, created_at: new Date(), updated_at: new Date(), _rule_issues: [issue] };
    const m2 = { ...m, table: { ...m.table, recordPrefix: 'R', checks: [check()] } } as unknown as TableMeta;
    expect(readRuleIssues(rec)).toHaveLength(1);
    expect(toRowDTO(m2, rec, access(['cost']) as never).ruleIssues).toEqual([]);
    expect(toRowDTO(m2, rec, access([]) as never).ruleIssues).toHaveLength(1);
  });
});
