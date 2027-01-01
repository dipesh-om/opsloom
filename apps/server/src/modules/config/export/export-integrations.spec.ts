import { matchKeyOf, mappingSignature } from './export-integrations';

const columns = new Map([['c_drawdown', { key: 'drawdown' }], ['c_reference', { key: 'reference' }], ['c_amount', { key: 'amount' }]]);

describe('[platform] export of a mapping row\'s matchBy', () => {
  test('the match column is written as its key; none, or a column that is gone, writes nothing', () => {
    expect(matchKeyOf({ source: '$.d', columnId: 'c_drawdown', matchBy: { columnId: 'c_reference' } }, columns)).toBe('reference');
    expect(matchKeyOf({ source: '$.d', columnId: 'c_drawdown' }, columns)).toBeUndefined();
    expect(matchKeyOf({ source: '$.d', columnId: 'c_drawdown', matchBy: { columnId: 'c_gone' } }, columns)).toBeUndefined();
  });

  test('two syncs that differ only in the match column have different signatures (so legacy keys are not merged)', () => {
    const by = (matchBy?: string) => mappingSignature([{ source: '$.d', columnId: 'c_drawdown', ...(matchBy ? { matchBy: { columnId: matchBy } } : {}) }], columns);
    expect(by('c_reference')).toEqual([['$.d', 'drawdown', 'reference']]);
    expect(JSON.stringify(by('c_reference'))).not.toBe(JSON.stringify(by()));
    expect(by()).toEqual([['$.d', 'drawdown', null]]);
  });
});
