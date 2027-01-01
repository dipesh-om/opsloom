import { maskEventPayload } from './event-payload-mask';

describe('[security] [access] [engine] maskEventPayload (ACCESS-LOCK-HIDDEN-EVENT-RUNTIME-MASK)', () => {
  const payload = { code: 'c', secret: 's', stage: 'review', row: { code: 'c', secret: 's', ref: 'r' }, other: 1 };

  test('drops a hidden column from row and from the top level; keeps the rest; does not change its input', () => {
    const out = maskEventPayload(payload, new Set(['secret'])) as Record<string, unknown>;
    expect(out).toEqual({ code: 'c', stage: 'review', row: { code: 'c', ref: 'r' }, other: 1 });
    expect(payload.row.secret).toBe('s');
  });

  test('nothing hidden: the payload itself; a payload that is not an object is returned as is', () => {
    expect(maskEventPayload(payload, new Set())).toBe(payload);
    expect(maskEventPayload('x', new Set(['a']))).toBe('x');
    expect(maskEventPayload(null, new Set(['a']))).toBeNull();
  });

  test('a payload without a row object is masked at the top level only', () => {
    expect(maskEventPayload({ secret: 1, a: 2 }, new Set(['secret']))).toEqual({ a: 2 });
  });

  test('a column an emitter copied under another name is not found (judged only at save): documented limit', () => {
    expect(maskEventPayload({ sec: 'S', row: {} }, new Set(['secret']))).toEqual({ sec: 'S', row: {} });
  });
});

describe('[security] [access] [engine] maskEventPayload keeps the engine keys', () => {
  test('a hidden column named like a metadata key leaves that key; row.<same name> is still dropped', () => {
    const p = { input: { a: 1 }, rowId: 'r', eventId: 'e', row: { input: 'cell', rowId: 'cell' } };
    expect(maskEventPayload(p, new Set(['input', 'rowId']))).toEqual({ input: { a: 1 }, rowId: 'r', eventId: 'e', row: {} });
  });
});
