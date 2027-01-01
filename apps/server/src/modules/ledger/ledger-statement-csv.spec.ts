import { statementCsvHeader, statementCsvLine, statementCsvOpeningLine } from './ledger-statement-csv';

describe('[integrations] ledger statement csv cells', () => {
  const item = { entryId: '0190d7a0-0000-7000-8000-000000000001', seq: '7', kind: 'posting', effectiveAt: '2026-10-21T10:00:00.000000Z', bucket: 'payable', currency: 'INR', amountMinor: '-100', runningMinor: '900', tag: null };
  test('header and a line; integer amounts (negative too) stay plain numbers', () => {
    expect(statementCsvHeader()).toBe('Seq,Effective at,Kind,Entry,Bucket,Currency,Amount (minor),Running (minor),Tag\r\n');
    expect(statementCsvLine(item)).toBe('7,2026-10-21T10:00:00.000000Z,posting,0190d7a0-0000-7000-8000-000000000001,payable,INR,-100,900,\r\n');
  });
  test('text cells starting with a formula trigger are prefixed with a quote; commas and quotes are quoted', () => {
    const l = statementCsvLine({ ...item, bucket: '=cmd|x', tag: '@sum', kind: '+1', currency: 'a,"b' });
    expect(l).toContain(",'=cmd|x,");
    expect(l).toContain(",'@sum\r\n");
    expect(l).toContain(",'+1,");
    expect(l).toContain(',"a,""b",');
  });
  test('a non-integer amount cell is guarded like text', () => {
    expect(statementCsvLine({ ...item, amountMinor: '=1+1' })).toContain(",'=1+1,");
  });
  test('an opening row has the opening in Running and nothing in seq, entry, amount; a negative opening stays a number', () => {
    expect(statementCsvOpeningLine({ bucket: 'payable', currency: 'INR', openingMinor: '-1200' }, '2026-10-01T00:00:00Z')).toBe(',2026-10-01T00:00:00Z,opening balance,,payable,INR,,-1200,\r\n');
  });
});
