import { diffVersions, type DiffSide } from './diff';

const side = (kind: DiffSide['kind'], over: Partial<DiffSide> = {}): DiffSide => ({
  kind,
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: 15 }, rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  ...over,
});

describe('[rules] diffVersions', () => {
  test('a params change shows the value; the expression text is identical', () => {
    const a = side('expression');
    const b = side('expression', { params: { ...a.params, base_km_per_day: { type: 'number', value: 20 } } });
    const d = diffVersions(1, 2, a, b);
    expect(d).toMatchObject({ a: 1, b: 2, inputs: [], output: null });
    expect(d.params).toEqual([{ name: 'base_km_per_day', before: 15, after: 20 }]);
    expect(d.body.kind).toBe('text');
    if (d.body.kind === 'text') {
      expect(d.body.before).toBe(d.body.after);
      expect(d.body.before).toContain('visit_km');
    }
  });
  test('a changed type shows both declarations; added and removed names have a null side', () => {
    const a = side('expression');
    const b = side('expression', { params: { rate_per_km: { type: 'number', value: 5 }, extra: { type: 'number', value: 1 } }, inputs: {} });
    const d = diffVersions(1, null, a, b);
    expect(d.b).toBeNull();
    expect(d.params).toEqual([
      { name: 'base_km_per_day', before: { type: 'number', value: 15 }, after: null },
      { name: 'extra', before: null, after: { type: 'number', value: 1 } },
      { name: 'rate_per_km', before: { type: 'currency', value: 5 }, after: { type: 'number', value: 5 } },
    ]);
    expect(d.inputs).toEqual([{ name: 'visit_km', before: { type: 'number', required: true }, after: null }]);
  });
  test('output change is reported, no change is null', () => {
    expect(diffVersions(1, 2, side('expression'), side('expression', { output: { type: 'number' } })).output).toEqual({ before: { type: 'currency' }, after: { type: 'number' } });
  });
  test('decision tables list the rows that changed, were added or removed', () => {
    const row = (n: number) => ({ tests: [{ '>=': [n] }], outputs: [n] });
    const a = side('decision_table', { body: { hitPolicy: 'first', inputs: [], outputs: [], rows: [row(1), row(2), row(3)], default: null } });
    const b = side('decision_table', { body: { hitPolicy: 'first', inputs: [], outputs: [], rows: [row(1), row(9)], default: null } });
    const d = diffVersions(1, 2, a, b);
    expect(d.body).toEqual({ kind: 'rows', changes: [{ index: 1, before: row(2), after: row(9) }, { index: 2, before: row(3), after: null }] });
  });
  test('term lists list the lines that changed', () => {
    const line = (n: number) => ({ sign: 1, source: n });
    const a = side('term_list', { body: { lines: [line(1)], round: 2 } });
    const b = side('term_list', { body: { lines: [line(1), line(2)], round: 2 } });
    expect(diffVersions(1, 2, a, b).body).toEqual({ kind: 'lines', changes: [{ index: 1, before: null, after: line(2) }] });
  });
  test('code shows both sources', () => {
    const a = side('code', { body: { language: 'js', source: '(i) => 1' } });
    const b = side('code', { body: { language: 'js', source: '(i) => 2' } });
    expect(diffVersions(1, 2, a, b).body).toEqual({ kind: 'code', before: '(i) => 1', after: '(i) => 2' });
  });
  test('a kind never changes, but a malformed body does not throw', () => {
    expect(diffVersions(1, 2, side('expression', { body: { garbage: [] } }), side('expression', { body: 5 })).body.kind).toBe('text');
    expect(diffVersions(1, 2, side('decision_table', { body: null }), side('decision_table', { body: 'x' })).body).toEqual({ kind: 'rows', changes: [] });
  });
  test('a huge table is bounded', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ tests: [], outputs: [i] }));
    const d = diffVersions(1, 2, side('decision_table', { body: { rows: [] } }), side('decision_table', { body: { rows } }));
    expect(d.body.kind === 'rows' && d.body.changes.length).toBe(1000);
  });
});
