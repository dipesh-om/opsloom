import { syncConfigHash } from './runs.service';

const base = { table_id: 't', connection_id: 'c', stream: 'file', params: {}, filters: null, mapping: [{ source: '$.a', columnId: 'x' }], upsert_key_column_id: 'x', mode: 'full', cursor_field: null, on_delete: 'keep', as_of: null };

describe('[inflow] syncConfigHash (CE-M6: an approval is bound to the reviewed configuration)', () => {
  it('is stable for the same configuration', () => expect(syncConfigHash({ ...base })).toBe(syncConfigHash({ ...base })));
  it.each([
    ['mapping', { mapping: [] }],
    ['delete policy', { on_delete: 'delete' }],
    ['upsert key', { upsert_key_column_id: 'y' }],
    ['mode', { mode: 'incremental' }],
    ['connection', { connection_id: 'd' }],
  ])('changes when the %s changes', (_n, over) => expect(syncConfigHash({ ...base, ...over })).not.toBe(syncConfigHash({ ...base })));
});
