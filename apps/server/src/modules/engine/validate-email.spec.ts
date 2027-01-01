import { emailTemplateProblems } from './validate';

const live = new Set(['name', 'pan', 'amount']);
const unreadable = new Set(['pan']);
const probs = (t: string, m: Record<string, unknown> = {}) => emailTemplateProblems(t, m, live, unreadable);

describe('[workflows] email template column check', () => {
  test('a readable column and a scalar payload field are accepted', () => {
    expect(probs('Hi {{row.name}} {{payload.n}}', { n: 5, label: '{{row.amount}}' })).toEqual([]);
    expect(probs('{{payload.label}}', { label: '$.row.amount' })).toEqual([]);
  });
  test('a hidden or masked column is refused, directly or through the mapping', () => {
    expect(probs('{{row.pan}}')).toHaveLength(1);
    expect(probs('{{payload.p}}', { p: '{{row.pan}}' })).toHaveLength(1);
    expect(probs('{{payload.p}}', { p: '$.row.pan' })).toHaveLength(1);
  });
  test('containers are refused: {{row}}, {{payload}} with an empty mapping, a $.row mapping', () => {
    expect(probs('{{row}}')).toHaveLength(1);
    expect(probs('{{payload}}')).toHaveLength(1);
    expect(probs('{{payload.row}}')).toHaveLength(1);
    expect(probs('{{payload.x}}', { x: '$.row' })).toHaveLength(1);
    expect(probs('{{payload.x}}', { x: '{{row}}' })).toHaveLength(1);
    expect(probs('{{payload.x.pan}}', { x: '$.row' })).toHaveLength(1);
    expect(probs('{{payload.x}}', { x: { a: 1 } })).toHaveLength(1);
  });
  test('run, effects, transforms, calls and unknown columns are refused', () => {
    for (const t of ['{{run.context.k}}', '{{effects.e.values.pan}}', '{{transforms.t.out}}', '{{calls.c.x}}', '{{row.newcol}}', '{{row.pan.x}}']) expect(probs(t)).toHaveLength(1);
  });
  test('a text the validator and the renderer would read differently is refused', () => {
    // renderer sees "{{payload.x {{row}}" as the token {{row}} inside literal text; the key 'x {{row' must not make it a payload field
    expect(probs('{{payload.x {{row}}', { 'x {{row': 5 }).length).toBeGreaterThan(0);
    expect(probs('{{row.name', {})).toHaveLength(1);
    expect(probs('{{ row }} {{', {}).length).toBeGreaterThan(0);
    expect(probs('{{payload.x}}', { x: 'a {{ b' })).toHaveLength(1);
    expect(probs('{{payload.x}}', { 'x y': 1 }).length).toBeGreaterThan(0);
    expect(probs('{{row.name}} and {{payload.n}}', { n: 1 })).toEqual([]);
  });
  test('without a bound table no row column is allowed', () => {
    expect(emailTemplateProblems('{{row.name}}', {}, null, new Set())).toHaveLength(1);
  });
});
