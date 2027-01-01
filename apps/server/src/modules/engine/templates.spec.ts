import { jsonDiff } from './json-diff';
import { buildRoot } from './roots';
import { passes, renderMapping } from './templates';

describe('[engine] templates', () => {
  test('$.path copies any JSON type; text templates interpolate; exact {{x}} keeps type', () => {
    const root = { run: { id: 'r1', context: { amount: 12, tags: ['a'] } }, input: { note: 'hi' } };
    expect(renderMapping({ a: '$.run.context.amount', t: '$.run.context.tags', s: 'Run {{run.id}}: {{input.note}}', e: '{{run.context.amount}}', l: 5 }, root))
      .toEqual({ a: 12, t: ['a'], s: 'Run r1: hi', e: 12, l: 5 });
  });
  test('missing $.path renders null, missing text token renders empty', () =>
    expect(renderMapping({ a: '$.nope.x', s: 'x{{nope}}y' }, {})).toEqual({ a: null, s: 'xy' }));
  test('substituted values are never expanded again', () =>
    expect(renderMapping('{{input.v}}!', { input: { v: '{{input.v}}' } })).toBe('{{input.v}}!'));
  test('objects and arrays recurse; {} renders literally', () =>
    expect(renderMapping({ list: ['$.a', { b: '{{a}}' }], empty: {} }, { a: 1 })).toEqual({ list: [1, { b: 1 }], empty: {} }));
  test('passes: null rule is true; __proto__ paths miss', () => {
    expect(passes(null, {})).toBe(true);
    // A missing path reads as null (it would be Object.prototype, an object, if __proto__ resolved).
    expect(passes({ '!!': [{ var: '__proto__' }] }, {})).toBe(false);
    expect(passes({ '==': [{ var: '__proto__' }, null] }, {})).toBe(true);
  });
});

describe('[engine] __proto__ stays data', () => {
  test('a __proto__ key in a template renders as an own key, never a prototype', () => {
    const out = renderMapping(JSON.parse('{"__proto__": {"x": "$.a"}, "p": "$.__proto__"}'), { a: 1 }) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(JSON.stringify(out)).toBe('{"__proto__":{"x":1},"p":null}');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
  test('a __proto__ key in a diff is an own changed leaf', () => {
    const d = jsonDiff(JSON.parse('{"__proto__": {"x": 1}}'), JSON.parse('{"__proto__": {"x": 2}}'));
    expect(Object.getPrototypeOf(d)).toBe(Object.prototype);
    expect(JSON.stringify(d)).toBe('{"__proto__.x":{"from":1,"to":2}}');
  });
});

describe('[engine] json diff', () => {
  test('dot paths for nested changes', () =>
    expect(jsonDiff({ a: 1, o: { x: 1 } }, { a: 2, o: { x: 1, y: 3 } })).toEqual({ a: { from: 1, to: 2 }, 'o.y': { from: null, to: 3 } }));
  test('arrays compare whole; key order and missing-vs-null do not count; non-objects are {}', () => {
    expect(jsonDiff({ t: [1, 2], o: { a: 1, b: 2 }, n: null }, { t: [1, 3], o: { b: 2, a: 1 } })).toEqual({ t: { from: [1, 2], to: [1, 3] } });
    expect(jsonDiff(null, { a: 1 })).toEqual({ a: { from: null, to: 1 } });
  });
  test('objects nest at most 3 levels', () =>
    expect(jsonDiff({ a: { b: { c: { d: { e: 1 } } } } }, { a: { b: { c: { d: { e: 2 } } } } })).toEqual({
      'a.b.c.d': { from: { e: 1 }, to: { e: 2 } },
    }));
});

describe('[engine] roots', () => {
  test('buildRoot defaults row, input and calls and omits absent hooks', () => {
    const run = { id: 'r1', runNo: 1, workflowKey: 'wf', state: 'draft', status: 'running' as const, context: {}, depth: 0, correlationKey: null, startedBy: null, startedByRoles: [], parentRunId: null };
    const actor = { id: 'u1', kind: 'user' as const, roles: ['member'], attributes: {} };
    const root = buildRoot({ run, actor });
    expect(root).toEqual({ row: null, run, input: {}, actor, calls: {}, now: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) });
    expect(buildRoot({ run, actor, now: '2026-10-05T01:02:03.004Z' }).now).toBe('2026-10-05T01:02:03.004Z');
    expect(renderMapping({ at: '{{now}}', raw: '$.now' }, buildRoot({ run, actor, now: '2026-10-05T01:02:03.004Z' }))).toEqual({ at: '2026-10-05T01:02:03.004Z', raw: '2026-10-05T01:02:03.004Z' });
    expect('transition' in root).toBe(false);
    expect(buildRoot({ run, actor, transition: { key: 'go', name: 'Go' }, payload: 1 }).transition).toEqual({ key: 'go', name: 'Go' });
  });
});
