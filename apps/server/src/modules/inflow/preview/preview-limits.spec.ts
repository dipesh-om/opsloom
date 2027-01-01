import type { SyncMapping } from '@wb/types';
import { capSchema, CELL_MAX_CHARS, clip, dropProps, fitRows, redact, SCHEMA_BYTES, unsavedBindingsAt } from './preview-limits';
import { inferSchema } from './infer-schema';

const fn = (functionId: string, bindings: unknown[] = [], versionId = 'v'): SyncMapping['transform'] => ({ functionId, versionId, bindings } as never);
const map = (transform?: SyncMapping['transform']): SyncMapping => ({ source: '$.a', columnId: 'c', ...(transform ? { transform } : {}) });
const b1 = { name: 'all', kind: 'query', table: 'secret', limit: 100 };

describe('[inflow] preview limits', () => {
  test('clip cuts long cells with a marker and bounds nesting', () => {
    const st = { hit: false };
    const out = clip({ a: 'x'.repeat(CELL_MAX_CHARS + 10), b: [1, 'ok'] }, st) as { a: string };
    expect(out.a).toHaveLength(CELL_MAX_CHARS + 1);
    expect(out.a.endsWith('…')).toBe(true);
    expect(st.hit).toBe(true);
    const deep = clip(JSON.parse('{"a":'.repeat(12) + '1' + '}'.repeat(12)), { hit: false });
    expect(JSON.stringify(deep)).toContain('…');
  });

  test('fitRows keeps the serialised total inside the budget and drops trailing rows first', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ source: { i }, values: { v: 'y'.repeat(3000) }, errors: {}, skipped: false }));
    const { rows: fit, truncated } = fitRows(rows, 20_000);
    expect(truncated).toBe(true);
    expect(fit).toHaveLength(20);
    expect(JSON.stringify(fit).length).toBeLessThan(20_000 + 20 * 120);
    expect(fit[0]!.values).toHaveProperty('v');
    expect(fit[19]!.values).toEqual({});
    const small = fitRows([{ source: 1, values: { a: 1 }, errors: {}, skipped: false }], 1000);
    expect(small.truncated).toBe(false);
  });

  test('the budget counts UTF-8 bytes, not UTF-16 characters', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ source: { i }, values: { v: '日'.repeat(3000) }, errors: {}, skipped: false }));
    const { rows: fit, truncated } = fitRows(rows, 20_000);
    expect(truncated).toBe(true);
    expect(fit.filter((r) => 'v' in r.values)).toHaveLength(2); // 9 KB a row in UTF-8 (3000 chars would let 6 through)
    expect(Buffer.byteLength(JSON.stringify(fit))).toBeLessThan(20_000 + 20 * 120);
  });

  test('an oversize source is replaced, not cut', () => {
    const { rows, truncated } = fitRows([{ source: { big: Array.from({ length: 100 }, () => 'z'.repeat(1000)) }, values: {}, errors: {}, skipped: false }], 1_000_000);
    expect(rows[0]!.source).toEqual({ truncated: true });
    expect(truncated).toBe(true);
  });

  test('redact and dropProps hide the named fields only', () => {
    expect(redact({ a: 1, s: 'x' }, new Set(['s']))).toEqual({ a: 1, s: '[hidden]' });
    expect(redact([1], new Set(['s']))).toEqual([1]);
    const schema = inferSchema([{ a: 1, s: 'x' }]);
    expect(Object.keys(dropProps(schema, new Set(['s'])).properties!)).toEqual(['a']);
  });

  test('capSchema leaves out a schema over the cap', () => {
    const big = { type: 'object', 'x-wb-type': 'object', description: 'd'.repeat(SCHEMA_BYTES + 1) } as never;
    expect(capSchema(big)).toEqual({ schema: null, truncated: true });
    expect(capSchema(inferSchema([{ a: 1 }])).truncated).toBe(false);
  });

  test('infer drops select options that are long strings and ignores oversize keys', () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ s: `${'q'.repeat(150)}${i % 2}`, [`k${'x'.repeat(300)}`]: 1 }));
    const s = inferSchema(rows);
    expect(s.properties!.s!['x-wb-type']).toBe('text');
    expect(Object.keys(s.properties!)).toEqual(['s']);
  });

  test('bindings are only allowed when a saved transform of that function carries the identical list', () => {
    expect(unsavedBindingsAt([map(fn('f1'))], [])).toBeNull();
    expect(unsavedBindingsAt([map(fn('f1', [b1]))], [map(fn('f1', [b1]))])).toBeNull();
    expect(unsavedBindingsAt([map(), map(fn('f1', [b1]))], [])).toBe(1);
    expect(unsavedBindingsAt([map(fn('f1', [{ ...b1, table: 'other' }]))], [map(fn('f1', [b1]))])).toBe(0);
    expect(unsavedBindingsAt([map(fn('f2', [b1]))], [map(fn('f1', [b1]))])).toBe(0);
    // the saved bindings were checked against the saved version only
    expect(unsavedBindingsAt([map(fn('f1', [b1], 'v2'))], [map(fn('f1', [b1], 'v'))])).toBe(0);
  });
});

describe('[rules] fitRows with calculated values and checks', () => {
  test('[rules] calc and checks pass through, count in the budget and are dropped with an over-budget row', () => {
    const row = (n: number) => ({ source: {}, values: {}, errors: {}, skipped: false, calc: { d: 'x'.repeat(n) }, checks: [{ key: 'c', ok: false, severity: 'warn', message: 'm' }] });
    const kept = fitRows([row(10)], 10_000);
    expect(kept.rows[0]).toMatchObject({ calc: { d: 'x'.repeat(10) }, checks: [{ key: 'c' }] });
    const cut = fitRows([row(5000)], 1000);
    expect(cut.rows[0]).toMatchObject({ calc: {}, checks: [], source: { truncated: true } });
    expect(cut.truncated).toBe(true);
  });
});
