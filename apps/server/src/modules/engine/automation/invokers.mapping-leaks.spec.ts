import { mappingLeaks } from './invokers.service';

const cols = ['code', 'secret', 'note'].map((key) => ({ key, deletedAt: null }));
const hidden = new Set(['secret']);
const leaks = (m: Record<string, unknown>) => mappingLeaks(m, cols, hidden);

describe('[security] [access] [engine] a row invoker inputMapping that copies a state-hidden column', () => {
  test('copies of the hidden column are found, under any key and shape', () => {
    expect(leaks({ leakSecret: '$.payload.row.secret' })).toEqual(['secret']);
    expect(leaks({ r: '$.payload.row' })).toEqual(['secret']);
    expect(leaks({ o: { x: '$.payload.row.secret' } })).toEqual(['secret']);
    expect(leaks({ a: ['$.payload.row'] })).toEqual(['secret']);
    expect(leaks({ s: 'v={{payload.row.secret}}' })).toEqual(['secret']);
    expect(leaks({ row: '$.payload.row' })).toEqual(['secret']); // no rowId/tableId next to it: not attributable
  });
  test('readable columns and the attributed default shape pass', () => {
    expect(leaks({ code: '$.payload.row.code', n: '{{payload.row.note}}' })).toEqual([]);
    expect(leaks({ row: '$.payload.row', rowId: '$.payload.rowId', tableId: '$.payload.tableId' })).toEqual([]);
    expect(leaks({ id: '$.payload.rowId' })).toEqual([]);
  });
});
