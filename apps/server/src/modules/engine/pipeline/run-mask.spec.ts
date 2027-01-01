import { maskChangesRow, maskContextRow, maskRun, snapshotOfChanges } from './run-mask';

const hidden = new Set(['secret']);
const transitions = [{ key: 'submit', mappings: { typed: { column: 'secret' } }, readAs: 'actor', transforms: [] }];
const parts = {
  rowId: 'r1',
  history: [
    {
      transitionKey: 'submit',
      input: { typed: 'NEWSECRET', note: 'hello', secret: 'SAMEKEY' },
      steps: [{ step: 'check', message: 'saw NEWSECRET', detail: { secret: 'X', ok: true } }],
      changes: [{ column: 'secret', old: 'A', new: 'B' }, { column: 'code', old: 'a', new: 'b' }],
    },
    { transitionKey: 'fin', input: null, steps: null, changes: { 'a.b': { from: 1, to: 2 } } },
  ],
  // the shapes the system stores: an emitter's default payload (run context + the whole row), a row invoker's (row + changedColumns), another table's event
  events: [
    { tableId: 't1', rowId: 'r1', payload: { note: 'ctx', origin: 'ORIGIN-LEAK', actorId: 'ACTOR-LEAK', rowId: 'RID-LEAK', row: { secret: 'EMITTED', code: 'c' } } },
    { tableId: 't1', rowId: 'r1', payload: { row: { secret: 'INVOKED', code: 'c' }, rowId: 'r1', tableId: 't1', changedColumns: ['secret', 'code'], origin: 'api' } },
    { tableId: 't2', rowId: 'x9', payload: { row: { other: 'KEEP' } } },
    { tableId: 't3', rowId: 'y1', payload: { row: { classified: 'GONE' }, changedColumns: ['classified', 'ok'] } },
  ],
  eventHidden: new Map([['t1:r1', new Set(['secret'])], ['t3:y1', new Set(['classified'])]]),
  jobs: [{ result: { echoed: 'NEWSECRET' }, lastError: 'boom NEWSECRET' }],
};

describe('[security] [access] maskRun', () => {
  test('nothing hidden: the same objects back', () => {
    const r = maskRun(new Set(), transitions, parts);
    expect(r.history).toBe(parts.history);
    expect(r.emptyContext).toBe(false);
  });

  test('history input: the mapped field and the same-named field go, the others stay', () => {
    const r = maskRun(hidden, transitions, parts);
    expect(r.history[0]!.input).toEqual({ note: 'hello' });
    expect(r.history[1]!.input).toBeNull();
  });

  test('steps lose hidden keys at any depth and every message; changes lose the hidden column, a path-shaped one is emptied', () => {
    const r = maskRun(hidden, transitions, parts);
    expect(r.history[0]!.steps).toEqual([{ step: 'check', detail: { ok: true } }]);
    expect(r.history[0]!.changes).toEqual([{ column: 'code', old: 'a', new: 'b' }]);
    expect(r.history[1]!.changes).toEqual({});
  });

  test('an event keeps only structure when ITS row has hidden columns (the emitted row, the run context copy), whichever table it is on; others are untouched', () => {
    const r = maskRun(hidden, transitions, parts);
    expect(JSON.stringify(r.events)).not.toMatch(/EMITTED|INVOKED|GONE|ctx|ORIGIN-LEAK|ACTOR-LEAK|RID-LEAK/);
    expect(r.events[1]!.payload).toEqual({ rowId: 'r1', tableId: 't1', changedColumns: ['code'] });
    expect(r.events[3]!.payload).toEqual({ changedColumns: ['ok'] });
    expect(r.events[2]).toBe(parts.events[2]);
  });

  test('events are masked even when the bound row hides nothing', () => {
    expect(JSON.stringify(maskRun(new Set(), transitions, parts).events)).not.toContain('EMITTED');
  });

  test('jobs lose result and lastError', () => {
    expect(maskRun(hidden, transitions, parts).jobs).toEqual([{ result: null, lastError: null }]);
  });

  test('the context is emptied whenever a transform exists, whatever read_as says', () => {
    expect(maskRun(hidden, transitions, parts).emptyContext).toBe(false);
    for (const readAs of ['workflow', 'actor']) expect(maskRun(hidden, [{ key: 't', mappings: {}, readAs, transforms: [{ key: 'x' }] }], parts).emptyContext).toBe(true);
    expect(maskRun(hidden, [{ key: 't', mappings: {}, readAs: 'workflow', transforms: [] }], parts).emptyContext).toBe(false);
  });

  test('a row snapshot in the run context loses the columns hidden on its own row (the row-triggered run), other keys stay', () => {
    const ctx = { row: { secret: 'SNAP', code: 'c' }, rowId: 'r', tableId: 't', changedColumns: ['secret', 'code'], origin: 'api' };
    expect(maskContextRow(ctx, hidden)).toEqual({ row: { code: 'c' }, rowId: 'r', tableId: 't', changedColumns: ['code'], origin: 'api' });
    expect(maskContextRow({ note: 1 }, hidden)).toEqual({ note: 1 });
  });

  test('an event keeps rowId / tableId only when they are its own, never the ones a payload names, and an id-shaped key must be a uuid', () => {
    const ev = { tableId: 't1', rowId: 'r1', payload: { tableId: 'OTHER-TABLE', rowId: 'OTHER-ROW', actorId: 'not-a-uuid', invokerId: '0f8fad5b-d9cb-469f-a165-70867728950e' } };
    const r = maskRun(new Set(), [], { history: [], events: [ev], jobs: [], eventHidden: new Map([['t1:r1', new Set(['secret'])]]) });
    expect(r.events[0]!.payload).toEqual({ invokerId: '0f8fad5b-d9cb-469f-a165-70867728950e' });
  });

  test('the start entry changes (the diff of a row-triggered input) lose the hidden keys on both sides, or the row when it cannot be attributed', () => {
    const changes = { row: { to: { code: 'c', secret: 'PLANTSECRET' }, from: null }, rowId: { to: 'r', from: null }, tableId: { to: 't', from: null }, changedColumns: { to: ['secret', 'code'], from: null } };
    expect(snapshotOfChanges(changes, null)).toEqual({ row: { code: 'c', secret: 'PLANTSECRET' }, rowId: 'r', tableId: 't' });
    expect(maskChangesRow(changes, hidden, false)).toEqual({ ...changes, row: { to: { code: 'c' }, from: null }, changedColumns: { to: ['code'], from: null } });
    expect(JSON.stringify(maskChangesRow(changes, new Set(), true))).not.toContain('PLANTSECRET');
    expect(maskChangesRow({ other: { to: 1 } }, hidden, true)).toEqual({ other: { to: 1 } });
  });
});
