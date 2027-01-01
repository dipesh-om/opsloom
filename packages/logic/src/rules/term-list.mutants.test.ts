// Mutant-killing tests for term-list.ts: the shape issues (exact code, message, path) and the evaluation paths a normal
// run does not reach (a failing bracket, when, source or multiplier; Dec overflow; a hostile definition).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LOGIC_LIMITS, type RuleDefinition, type RuleTrace, type TermListBody } from '@wb/types';
import { openSession } from '../eval/evaluate.ts';
import { POISON } from '../eval/values.ts';
import type { Limits } from '../eval/limits.ts';
import { evaluateRule } from './evaluate-rule.ts';
import { evalTermList, termListShapeIssues } from './term-list.ts';
import { version } from './fixtures.ts';

const ASOF = '2026-09-15';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const limits = (over: Partial<Limits> = {}): Limits => ({ ...LOGIC_LIMITS, ...over });
const bad = (message: string, path: string) => ({ code: 'invalid_definition', message, path });
const line = (extra: Any = {}) => ({ sign: 1, source: { '+': [1] }, ...extra });
const body = (lines: Any[], extra: Any = {}): TermListBody => ({ lines, round: null, ...extra }) as TermListBody;

describe('[rules] [term-list] shape issues', () => {
  test('a body that is not a term list', () => {
    const want = [bad('A term list needs lines.', '')];
    assert.deepEqual(termListShapeIssues(null as unknown as TermListBody, limits()), want);
    assert.deepEqual(termListShapeIssues('x' as unknown as TermListBody, limits()), want);
    assert.deepEqual(termListShapeIssues({ round: null } as unknown as TermListBody, limits()), want);
    assert.deepEqual(termListShapeIssues({ lines: {}, round: null } as unknown as TermListBody, limits()), want);
  });
  test('a valid body has no issues', () => {
    assert.deepEqual(termListShapeIssues(body([line(), line({ sign: -1 })], { round: 2, brackets: [{ lines: [0, 1], when: true }] }), limits()), []);
    assert.deepEqual(termListShapeIssues(body([]), limits()), []);
  });
  test('too many lines is a limit issue, with the numbers formatted', () => {
    const lines = Array.from({ length: 3 }, () => line());
    assert.deepEqual(termListShapeIssues(body(lines), limits({ termLines: 2 })), [
      { code: 'limit', limit: 'termLines', message: 'The term list has 3 lines; the limit is 2 (termLines).', path: '/lines' },
    ]);
    const big = Array.from({ length: 1001 }, () => line());
    assert.deepEqual(termListShapeIssues(body(big), limits({ termLines: 1000 })), [
      { code: 'limit', limit: 'termLines', message: 'The term list has 1,001 lines; the limit is 1,000 (termLines).', path: '/lines' },
    ]);
    assert.deepEqual(termListShapeIssues(body([line(), line()]), limits({ termLines: 2 })), []);
  });
  test('the sign of every line must be 1 or -1', () => {
    const r = termListShapeIssues(body([line({ sign: 2 }), line(), line({ sign: '1' }), null as Any, line({ sign: -1 }), line({ sign: 0 })]), limits());
    assert.deepEqual(r, [
      bad('Line 1: the sign must be 1 or -1.', '/lines/0/sign'),
      bad('Line 3: the sign must be 1 or -1.', '/lines/2/sign'),
      bad('Line 4: the sign must be 1 or -1.', '/lines/3/sign'),
      bad('Line 6: the sign must be 1 or -1.', '/lines/5/sign'),
    ]);
  });
  test('rounding is null, absent, or a whole number from 0 to 10', () => {
    const msg = 'Rounding must be null (none) or a whole number of places from 0 to 10.';
    for (const ok of [null, undefined, 0, 1, 10]) assert.deepEqual(termListShapeIssues({ lines: [], round: ok } as unknown as TermListBody, limits()), [], String(ok));
    for (const no of [11, -1, 1.5, '2', NaN, Infinity]) assert.deepEqual(termListShapeIssues({ lines: [], round: no } as unknown as TermListBody, limits()), [bad(msg, '/round')], String(no));
  });
  test('the brackets must be a list; the issues found so far are kept', () => {
    const r = termListShapeIssues({ lines: [line({ sign: 5 })], round: 99, brackets: {} } as unknown as TermListBody, limits());
    assert.deepEqual(r, [
      bad('Line 1: the sign must be 1 or -1.', '/lines/0/sign'),
      bad('Rounding must be null (none) or a whole number of places from 0 to 10.', '/round'),
      bad('The brackets must be a list.', '/brackets'),
    ]);
  });
  test('too many brackets is a limit issue; the issues found so far are kept', () => {
    const brackets = Array.from({ length: 3 }, () => ({ lines: [], when: true }));
    assert.deepEqual(termListShapeIssues(body([line({ sign: 3 })], { brackets }), limits({ termLines: 2 })), [
      bad('Line 1: the sign must be 1 or -1.', '/lines/0/sign'),
      { code: 'limit', limit: 'termLines', message: 'The term list has more than 2 brackets (termLines).', path: '/brackets' },
    ]);
    const big = Array.from({ length: 1001 }, () => ({ lines: [], when: true }));
    assert.deepEqual(termListShapeIssues(body([], { brackets: big }), limits({ termLines: 1000 })), [
      { code: 'limit', limit: 'termLines', message: 'The term list has more than 1,000 brackets (termLines).', path: '/brackets' },
    ]);
    assert.deepEqual(termListShapeIssues(body([], { brackets: brackets.slice(0, 2) }), limits({ termLines: 2 })), []);
  });
  test('a bracket needs a list of line numbers; the others are still checked', () => {
    const r = termListShapeIssues(body([line(), line()], { brackets: [null, { when: true }, { lines: 'x', when: true }, { lines: [9], when: true }] }), limits());
    assert.deepEqual(r, [
      bad('Bracket 1 needs a list of line numbers.', '/brackets/0/lines'),
      bad('Bracket 2 needs a list of line numbers.', '/brackets/1/lines'),
      bad('Bracket 3 needs a list of line numbers.', '/brackets/2/lines'),
      bad('Bracket 4 names line 9, which does not exist (lines are numbered from 0).', '/brackets/3/lines/0'),
    ]);
  });
  test('a line number must be a whole number in range', () => {
    const lines = [line(), line()];
    const one = (li: unknown) => termListShapeIssues(body(lines, { brackets: [{ lines: [li], when: true }] }), limits());
    for (const ok of [0, 1]) assert.deepEqual(one(ok), [], String(ok));
    assert.deepEqual(one(2), [bad('Bracket 1 names line 2, which does not exist (lines are numbered from 0).', '/brackets/0/lines/0')]);
    assert.deepEqual(one(-1), [bad('Bracket 1 names line -1, which does not exist (lines are numbered from 0).', '/brackets/0/lines/0')]);
    assert.deepEqual(one(1.5), [bad('Bracket 1 names line 1.5, which does not exist (lines are numbered from 0).', '/brackets/0/lines/0')]);
    assert.deepEqual(one('a'), [bad('Bracket 1 names line a, which does not exist (lines are numbered from 0).', '/brackets/0/lines/0')]);
    assert.deepEqual(one(null), [bad('Bracket 1 names line null, which does not exist (lines are numbered from 0).', '/brackets/0/lines/0')]);
  });
  test('a line in two brackets, or twice in one', () => {
    const lines = [line(), line()];
    assert.deepEqual(termListShapeIssues(body(lines, { brackets: [{ lines: [0], when: true }, { lines: [1, 0], when: true }] }), limits()), [
      bad('Line 0 is in more than one bracket.', '/brackets/1/lines/1'),
    ]);
    assert.deepEqual(termListShapeIssues(body(lines, { brackets: [{ lines: [1, 1], when: true }] }), limits()), [
      bad('Line 1 is in more than one bracket.', '/brackets/0/lines/1'),
    ]);
  });
  test('a bracket longer than the list stops at the first excess and says so', () => {
    const lines = [line(), line()];
    assert.deepEqual(termListShapeIssues(body(lines, { brackets: [{ lines: [0, 1, 0, 1, 0, 1], when: true }] }), limits()), [
      bad('Line 0 is in more than one bracket.', '/brackets/0/lines/2'),
      bad('Bracket 1 names more lines than the list has.', '/brackets/0/lines'),
    ]);
    // exactly as many as there are lines is fine
    assert.deepEqual(termListShapeIssues(body(lines, { brackets: [{ lines: [1, 0], when: true }] }), limits()), []);
  });
});

describe('[rules] [term-list] evaluation', () => {
  const OUT = { record: { total: 'number', lines: { list: { record: { index: 'number', amount: 'number', skipped: 'boolean' } } } } };
  const run = (def: Partial<Extract<RuleDefinition, { kind: 'term_list' }>>, input: Record<string, unknown> = {}, opts: Any = {}) =>
    evaluateRule(version('tl', { kind: 'term_list', inputs: {}, params: {}, output: { type: OUT }, tests: [], body: { lines: [], round: null }, ...def } as RuleDefinition), input, { asOf: ASOF, trace: true, ...opts });
  const num = (n: number) => ({ '+': [n] });
  const err = (code: string, message: string, path: string) => ({ code, message, path });
  const fails = (r: RuleTrace) => r.errors.map((e) => [e.code, e.path]);

  test('a line is sign x source x multiplier, rounded; the trace and the value agree', () => {
    const r = run({ body: { lines: [line({ source: num(2.5), sign: -1 }), line({ source: num(1.25), multiplier: num(2) })], round: 0 } });
    assert.deepEqual(r.lines, [{ index: 0, amount: -3, skipped: false }, { index: 1, amount: 3, skipped: false }]);
    assert.deepEqual(r.value, { total: 0, lines: [{ index: 0, amount: -3, skipped: false }, { index: 1, amount: 3, skipped: false }] });
  });
  test('no rounding when round is null or absent', () => {
    const lines = [line({ source: num(0.123456) })];
    assert.equal((run({ body: { lines, round: null } }).value as { total: number }).total, 0.123456);
    assert.equal((run({ body: { lines } as unknown as TermListBody }).value as { total: number }).total, 0.123456);
    assert.equal((run({ body: { lines, round: 2 } }).value as { total: number }).total, 0.12);
  });
  test('a when that is falsy skips the line with the reason "when"; a truthy one runs it', () => {
    const r = run({ body: { lines: [line({ when: num(0) }), line({ when: num(1) }), line({ when: false }), line({ when: true })], round: null } });
    assert.deepEqual(r.lines, [
      { index: 0, amount: 0, skipped: true, reason: 'when' },
      { index: 1, amount: 1, skipped: false },
      { index: 2, amount: 0, skipped: true, reason: 'when' },
      { index: 3, amount: 1, skipped: false },
    ]);
    assert.equal((r.value as { total: number }).total, 2);
  });
  test('a bracket that fails skips its lines with the reason "bracket", and their own when is not asked', () => {
    const r = run({
      body: {
        lines: [line({ when: { '/': [1, 0] } }), line()],
        brackets: [{ lines: [0], when: false }],
        round: null,
      },
    });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.lines, [{ index: 0, amount: 0, skipped: true, reason: 'bracket' }, { index: 1, amount: 1, skipped: false }]);
  });
  test('a bracket that passes lets the when decide', () => {
    const r = run({ body: { lines: [line({ when: false }), line()], brackets: [{ lines: [0, 1], when: true }], round: null } });
    assert.deepEqual(r.lines, [{ index: 0, amount: 0, skipped: true, reason: 'when' }, { index: 1, amount: 1, skipped: false }]);
  });
  test('a bracket that fails to evaluate fails the list; the other lines still run and report', () => {
    const r = run({ body: { lines: [line(), line(), line({ source: { '/': [1, 0] } })], brackets: [{ lines: [0, 1], when: { '/': [1, 0] } }], round: null } });
    assert.equal(r.value, null);
    assert.deepEqual(fails(r), [['division_by_zero', '/brackets/0/when'], ['division_by_zero', '/lines/2/source']]);
  });
  test('a when that fails to evaluate fails the list; later lines still report', () => {
    const r = run({ body: { lines: [line({ when: { '/': [1, 0] } }), line({ when: { '/': [1, 0] } })], round: null } });
    assert.equal(r.value, null);
    assert.deepEqual(fails(r), [['division_by_zero', '/lines/0/when'], ['division_by_zero', '/lines/1/when']]);
  });
  test('a source and a multiplier that both fail are both reported', () => {
    const r = run({ body: { lines: [line({ source: { '/': [1, 0] }, multiplier: { '/': [2, 0] } })], round: null } });
    assert.equal(r.value, null);
    assert.deepEqual(fails(r), [['division_by_zero', '/lines/0/source'], ['division_by_zero', '/lines/0/multiplier']]);
    assert.deepEqual(r.lines, []);
  });
  test('a multiplier that fails alone, and a source that is not a number', () => {
    const m = run({ body: { lines: [line({ multiplier: { '/': [2, 0] } })], round: null } });
    assert.deepEqual(fails(m), [['division_by_zero', '/lines/0/multiplier']]);
    const s = run({ body: { lines: [line({ source: { cat: ['a'] } })], round: null } });
    assert.equal(s.value, null);
    assert.deepEqual(fails(s), [['type_mismatch', '/lines/0/source']]);
    const t = run({ body: { lines: [line({ multiplier: { cat: ['a'] } })], round: null } });
    assert.deepEqual(fails(t), [['type_mismatch', '/lines/0/multiplier']]);
  });
  test('a product past the range of a number is a limit error at the line; the other lines still run', () => {
    const r = run({ body: { lines: [line({ source: num(1e-300), multiplier: num(1e-300) }), line()], round: null } });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors.map((e) => ({ ...e })), [err('limit', 'limit: number out of range', '/lines/0')]);
    assert.deepEqual(r.lines, [{ index: 1, amount: 1, skipped: false }]);
  });
  test('a total whose terms are too far apart is a limit error at the line that adds', () => {
    const r = run({ body: { lines: [line({ source: num(1e300) }), line({ source: num(1e-300) })], round: null } });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors.map((e) => ({ ...e })), [err('limit', 'limit: scales too far apart', '/lines/1')]);
  });
  test('a failing line is neither skipped nor counted', () => {
    const r = run({ body: { lines: [line({ source: { '/': [1, 0] } })], round: null } });
    assert.deepEqual(r.lines, []);
  });
});

describe('[rules] [term-list] a hostile body evaluated directly (the shape check refuses these in a run)', () => {
  const session = () => openSession({ mode: 'strict', params: {}, asOf: ASOF });
  const trace = () => ({ lines: undefined }) as unknown as RuleTrace;

  test('a line repeated in two brackets belongs to the first', () => {
    const s = session();
    const t = trace();
    const v = evalTermList(s, body([line()], { brackets: [{ lines: [0], when: true }, { lines: [0], when: false }] }), {}, t) as { lines: { skipped: boolean }[] };
    assert.deepEqual(s.errors, []);
    assert.deepEqual(v.lines.map((l) => l.skipped), [false]);
    assert.deepEqual(t.lines, [{ index: 0, amount: 1, skipped: false }]);
  });
  test('the trace lines are filled in even when the list fails', () => {
    const s = session();
    const t = trace();
    evalTermList(s, body([line(), line({ source: { '/': [1, 0] } })]), {}, t);
    assert.deepEqual(t.lines, [{ index: 0, amount: 1, skipped: false }]);
  });
  test('a session that has stopped gives nothing, and the trace lines are still set', () => {
    const s = openSession({ mode: 'strict', params: {}, asOf: ASOF, limits: { ops: 1 } });
    s.run({ '+': [1, { '+': [1, 1] }] }, {}, '');
    assert.equal(s.stopped, true);
    const t = trace();
    assert.equal(evalTermList(s, body([line()]), {}, t), POISON);
    assert.deepEqual(t.lines, []);
  });
});

function err(code: string, message: string, path: string) {
  return { code, message, path };
}
