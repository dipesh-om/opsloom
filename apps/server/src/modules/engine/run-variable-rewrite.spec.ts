import { rewriteRunVariable } from './run-variable-rewrite';

const r = (v: unknown, from = 'amount', to = 'total') => rewriteRunVariable(v, from, to);

describe('[engine] rewriteRunVariable (a renamed run variable follows into the places that read or write it)', () => {
  test('{{run.context.x}} tokens, whole or inside text, with or without spaces; the rest of the path stays', () => {
    expect(r('{{run.context.amount}}')).toEqual({ value: '{{run.context.total}}', count: 1 });
    expect(r('Pay {{ run.context.amount }} now, then {{run.context.amount.currency}}')).toEqual({ value: 'Pay {{ run.context.total }} now, then {{run.context.total.currency}}', count: 2 });
  });
  test('$.run.context.x paths and JSON-logic var paths (string and array form)', () => {
    expect(r('$.run.context.amount.value')).toEqual({ value: '$.run.context.total.value', count: 1 });
    expect(r({ '>': [{ var: 'run.context.amount' }, 10] })).toEqual({ value: { '>': [{ var: 'run.context.total' }, 10] }, count: 1 });
    expect(r({ var: ['run.context.amount', 0] })).toEqual({ value: { var: ['run.context.total', 0] }, count: 1 });
  });
  test('{run: path} targets and sources are context-relative, with the optional $. / run. / context. prefix kept', () => {
    expect(r({ out: { run: 'amount' }, other: { column: 'amount' } })).toEqual({ value: { out: { run: 'total' }, other: { column: 'amount' } }, count: 1 });
    expect(r({ run: 'amount.value' }).value).toEqual({ run: 'total.value' });
    expect(r({ run: 'context.amount' }).value).toEqual({ run: 'context.total' });
    expect(r({ run: '$.run.amount' }).value).toEqual({ run: '$.run.total' });
  });
  test('a longer name that starts the same is not touched (amount vs amount_due), nor is a nested key of the same name', () => {
    const v = { a: '{{run.context.amount_due}}', b: { var: 'run.context.amount_due' }, c: { run: 'amount_due' }, d: '{{run.context.x.amount}}', e: { run: 'x.amount' } };
    expect(r(v)).toEqual({ value: v, count: 0 });
  });
  test('other roots and plain text are not touched: row, input, payload, a literal that only looks like a path', () => {
    const v = { a: '{{row.amount}}', b: '{{input.amount}}', c: '$.payload.amount', d: 'run.context.amount', e: { var: 'row.amount' }, f: ['amount', 1, null, true] };
    expect(r(v)).toEqual({ value: v, count: 0 });
  });
  test('walks arrays and nested objects, counts every hit, and does not mutate its input', () => {
    const v = { list: [{ x: '{{run.context.amount}}' }, { y: { run: 'amount' } }], deep: { deeper: ['$.run.context.amount'] } };
    const copy = JSON.parse(JSON.stringify(v));
    expect(r(v)).toEqual({ value: { list: [{ x: '{{run.context.total}}' }, { y: { run: 'total' } }], deep: { deeper: ['$.run.context.total'] } }, count: 3 });
    expect(v).toEqual(copy);
  });
  test('a variable named run or context is read as the key, not a prefix', () => {
    expect(r({ run: 'context' }, 'context', 'ctx').value).toEqual({ run: 'ctx' });
    expect(r({ run: 'run.x' }, 'run', 'r2').value).toEqual({ run: 'r2.x' });
    expect(r('{{run.context.context}}', 'context', 'ctx').value).toBe('{{run.context.ctx}}');
  });
  test('a string that starts with $. but is not a run path still has its {{ }} tokens rewritten', () => {
    expect(r('$.5 fee on {{run.context.amount}}')).toEqual({ value: '$.5 fee on {{run.context.total}}', count: 1 });
    expect(r('$.run.context.amount')).toEqual({ value: '$.run.context.total', count: 1 });
  });
  test('the payload root (an emitter that sends the whole run context): {{payload.x}} and var paths, not {run: path}', () => {
    const payload = (v: unknown) => rewriteRunVariable(v, 'amount', 'total', ['payload']);
    expect(payload({ body: 'Paid {{payload.amount}} of {{ payload.amount_due }}', w: { var: 'payload.amount.value' }, c: '{{run.context.amount}}', t: { run: 'amount' } })).toEqual({
      value: { body: 'Paid {{payload.total}} of {{ payload.amount_due }}', w: { var: 'payload.total.value' }, c: '{{run.context.amount}}', t: { run: 'amount' } },
      count: 2,
    });
  });
});
