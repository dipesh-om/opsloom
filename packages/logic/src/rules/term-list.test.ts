import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { RuleDefinition } from '@wb/types';
import { evaluateRule } from './evaluate-rule.ts';
import { validateRule } from './validate.ts';
import { BRACKETED, INVOICE_DUE, INVOICE_FIXTURE, ROUNDING_LIST, longList, version } from './fixtures.ts';

const ASOF = '2026-09-15';

describe('[rules] term lists', () => {
  test('the INVOICE_DUE fixture gives 4550; tip 80 gives 4520', () => {
    assert.equal((evaluateRule(INVOICE_DUE, INVOICE_FIXTURE, { asOf: ASOF }).value as { total: number }).total, 4550);
    assert.equal((evaluateRule(INVOICE_DUE, { ...INVOICE_FIXTURE, tip: 80 }, { asOf: ASOF }).value as { total: number }).total, 4520);
  });
  test('per-line rounding; the total is the sum of rounded lines', () => {
    const r = evaluateRule(ROUNDING_LIST, { a: 0.005, b: 0.005 }, { asOf: ASOF }).value as { total: number; lines: { amount: number }[] };
    assert.deepEqual(r.lines.map((l) => l.amount), [0.01, 0.01]);
    assert.equal(r.total, 0.02);
    const neg = evaluateRule(ROUNDING_LIST, { a: -0.005, b: 0.004 }, { asOf: ASOF }).value as { total: number; lines: { amount: number }[] };
    assert.deepEqual(neg.lines.map((l) => l.amount), [-0.01, 0]);
  });
  test('when and brackets skip lines', () => {
    const r = evaluateRule(BRACKETED, { q: 250, l: 200, penalties_waived: true }, { asOf: ASOF, trace: true });
    assert.deepEqual(r.lines!.map((l) => [l.index, l.skipped, l.reason]), [[0, true, 'bracket'], [1, true, 'bracket']]);
    const v = evaluateRule(BRACKETED, { q: 250, l: 50, penalties_waived: false }, { asOf: ASOF, trace: true });
    assert.deepEqual(v.lines!.map((l) => [l.index, l.skipped, l.reason]), [[0, false, undefined], [1, true, 'when']]);
    assert.equal((v.value as { total: number }).total, 250);
  });
  test('201 lines is a limit problem', () => assert.equal(validateRule(longList(201), {})[0].code, 'limit'));
  test('200 lines are fine, 201 are refused at run time too', () => {
    assert.deepEqual(validateRule(longList(200), {}).filter((p) => p.level === 'error'), []);
    assert.equal(evaluateRule(version('l200', longList(200)), {}, { asOf: ASOF }).value, 200);
    const r = evaluateRule(version('l201', longList(201)), {}, { asOf: ASOF });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].code, 'limit');
  });
  test('term evaluation spends the ops budget', () => {
    const r = evaluateRule(version('l200', longList(200)), {}, { asOf: ASOF, limits: { ops: 20 } });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].code, 'limit');
  });
  test('a bracket index out of range, or a line in two brackets, is invalid_definition', () => {
    const def = BRACKETED.definition as unknown as { body: Record<string, unknown> };
    const out = { ...def, body: { ...def.body, brackets: [{ lines: [0, 5], when: true }] } } as RuleDefinition;
    assert.equal(validateRule(out, {})[0].code, 'invalid_definition');
    assert.equal(evaluateRule(version('o', out), { q: 1, l: 1, penalties_waived: false }, { asOf: ASOF }).errors[0].code, 'invalid_argument');
    const twice = { ...def, body: { ...def.body, brackets: [{ lines: [0], when: true }, { lines: [0, 1], when: true }] } } as RuleDefinition;
    assert.equal(validateRule(twice, {})[0].code, 'invalid_definition');
  });
});

describe('[rules] term lists (review)', () => {
  /** Half away from zero on a scaled integer: `v / 10^from` to `to` places, as a scaled integer at `to`. */
  const roundScaled = (v: bigint, from: number, to: number): bigint => {
    if (from <= to) return v * 10n ** BigInt(to - from);
    const d = 10n ** BigInt(from - to);
    const q = v / d;
    const r = v % d;
    const neg = v < 0n;
    const ar = neg ? -r : r;
    return 2n * ar >= d ? q + (neg ? -1n : 1n) : q;
  };
  const text = (v: bigint, places: number) => Number(v) / 10 ** places;
  test('each line is sign × source × multiplier rounded half away from zero; the total is the sum of the rounded lines', () => {
    const line = fc.record({
      sign: fc.constantFrom(1 as const, -1 as const),
      src: fc.integer({ min: -2_000_000, max: 2_000_000 }), // 4 places
      mult: fc.option(fc.integer({ min: -500, max: 500 }), { nil: undefined }), // 2 places
      when: fc.option(fc.boolean(), { nil: undefined }),
    });
    fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 12 }), fc.option(fc.integer({ min: 0, max: 3 }), { nil: null }), fc.boolean(), fc.integer({ min: 0, max: 11 }), (lines, round, bracketOk, inBracket) => {
        const brackets = inBracket < lines.length ? [{ lines: [inBracket], when: bracketOk }] : [];
        const def = {
          kind: 'term_list',
          inputs: {},
          params: {},
          body: {
            lines: lines.map((l) => ({ sign: l.sign, source: l.src / 1e4, ...(l.mult === undefined ? {} : { multiplier: l.mult / 100 }), ...(l.when === undefined ? {} : { when: l.when }) })),
            brackets,
            round,
          },
          output: { type: { record: { total: 'number', lines: { list: { record: { index: 'number', amount: 'number', skipped: 'boolean' } } } } } },
          tests: [],
        } as unknown as RuleDefinition;
        const got = evaluateRule(version('p', def), {}, { asOf: ASOF }).value as { total: number; lines: { index: number; amount: number; skipped: boolean }[] };
        const P = round ?? 6;
        let total = 0n;
        const want = lines.map((l, i) => {
          const skipped = l.when === false || (i === inBracket && !bracketOk);
          if (skipped) return { index: i, amount: 0, skipped: true };
          const exact = BigInt(l.sign) * BigInt(l.src) * BigInt(l.mult ?? 100); // 6 places
          const a = round === null ? exact : roundScaled(exact, 6, round);
          total += a;
          return { index: i, amount: text(a, P), skipped: false };
        });
        assert.deepEqual(got.lines, want);
        assert.equal(got.total, text(total, P));
      }),
      { numRuns: 300 },
    );
  });
  test('ties round away from zero on both sides', () => {
    const one = (x: number) => (evaluateRule(ROUNDING_LIST, { a: x, b: 0 }, { asOf: ASOF }).value as { lines: { amount: number }[] }).lines[0].amount;
    assert.equal(one(0.125), 0.13);
    assert.equal(one(-0.125), -0.13);
    assert.equal(one(2.675), 2.68); // a float would give 2.67
    assert.equal(one(-2.675), -2.68);
  });
  test('the shorthand output "currency" is the total; a record or text output is refused at validation, checked at run time', () => {
    const def = (type: unknown) => ({ ...INVOICE_DUE.definition, output: { type } }) as RuleDefinition;
    assert.equal(evaluateRule(version('n', def('currency')), INVOICE_FIXTURE, { asOf: ASOF }).value, 4550);
    assert.deepEqual(validateRule(def('currency'), {}).filter((p) => p.level === 'error'), []);
    assert.equal(validateRule(def('number'), {}).find((p) => p.level === 'error')?.code, 'type_mismatch'); // the lines are currency
    assert.equal(validateRule(def('text'), {}).find((p) => p.level === 'error')?.code, 'type_mismatch');
    const t = evaluateRule(version('n', def('text')), INVOICE_FIXTURE, { asOf: ASOF });
    assert.equal(t.value, null);
    assert.equal(t.errors[0].code, 'output_type');
  });
  test('a skipped line costs nothing and is 0; a bracket is asked once', () => {
    const def = {
      ...BRACKETED.definition,
      body: { ...(BRACKETED.definition.body as object), lines: [{ sign: 1, source: { var: 'q' } }, { sign: 1, source: { '/': [1, 0] } }] },
    } as RuleDefinition;
    const r = evaluateRule(version('b', def), { q: 1, l: 1, penalties_waived: true }, { asOf: ASOF, trace: true });
    assert.deepEqual(r.errors, []); // the failing line never ran
    assert.deepEqual(r.value, { total: 0, lines: [{ index: 0, amount: 0, skipped: true }, { index: 1, amount: 0, skipped: true }] });
    assert.equal(r.nodes.filter((n) => n.path.startsWith('/brackets/0/when') && n.op === '!').length, 1);
  });
  test('a 200-line list whose lines call rules spends one budget', () => {
    const leaf = version('leaf', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { sum: [{ map: [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], { '+': [{ var: '' }, 1] }] }] } } as RuleDefinition);
    const list = version('list', { kind: 'term_list', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { lines: Array.from({ length: 200 }, () => ({ sign: 1, source: { rule: ['leaf', {}] }, multiplier: { rule: ['leaf', {}] }, when: { '>': [{ rule: ['leaf', {}] }, 0] } })), round: 2 } } as RuleDefinition);
    const src = { resolve: (k: string) => (k === 'leaf' ? leaf : null) };
    const ok = evaluateRule(list, {}, { asOf: ASOF, rules: src });
    assert.equal(ok.value, 200 * 65 * 65);
    const r = evaluateRule(list, {}, { asOf: ASOF, rules: src, limits: { ops: 5_000 } });
    assert.equal(r.errors[0].limit, 'ops');
  });
});
