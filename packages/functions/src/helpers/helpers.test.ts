import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { expect } from '../test-expect.ts';
import { createHelpers, HELPERS_DTS, HELPERS_SOURCE, runFunction } from '../index.ts';

type Loose = { ok: boolean; output?: any; error?: any; durationMs: number };
const NOW = '2026-09-27T10:30:00.000Z';
const run = (code: string, now = NOW): Promise<Loose> => runFunction({ code, input: {}, now }) as Promise<Loose>;

describe('[functions] helpers', () => {
  const call = async (expr: string) => (await run(`(input, h) => ${expr}`)).output;
  const errorOf = async (expr: string) => (await run(`(input, h) => ${expr}`)).error;
  test('dates', async () => {
    expect(await call('[h.date.now(), h.date.today(), h.date.addDays("2026-02-27", 2), h.date.addMonths("2026-01-31", 1), h.date.diffDays("2026-10-01", "2026-09-27")]'))
      .toEqual(['2026-09-27T10:30:00.000Z', '2026-09-27', '2026-03-01', '2026-02-28', 4]);
    expect(await call('h.date.format("2026-09-07", "MMM D, YYYY")')).toBe('Sep 7, 2026');
  });
  test('math rounds half away from zero', async () => expect(await call('[h.math.round(2.5), h.math.round(-2.5), h.math.round(1.005, 2), h.math.avg([])]')).toEqual([3, -3, 1.01, null]));
  test('number formatting without Intl', async () =>
    expect(await call('[h.number.format(1234567.891, {decimals: 2}), h.number.format(1234567.891, {decimals: 0, grouping: "indian", prefix: "₹"}), h.number.parse("1,234.5")]'))
      .toEqual(['1,234,567.89', '₹12,34,568', 1234.5]));
  test('strings', async () => expect(await call('[h.string.slug("Crème Brûlée!"), h.string.upper("straße"), h.string.template("Hi {{a.b}}{{x}}", {a: {b: "Z"}})]')).toEqual(['creme-brulee', 'STRASSE', 'Hi Z']));
  test('json helpers skip prototype keys', async () => expect(await call('h.json.merge({a: 1}, JSON.parse(\'{"__proto__": {"p": 1}, "b": 2}\'))')).toEqual({ a: 1, b: 2 }));
  test('non-determinism is removed and h is frozen', async () => {
    for (const expr of ['Math.random()', 'Date.now()', 'new Date()'])
      expect((await run(`() => ${expr}`, '2026-09-27T00:00:00Z')).error?.message).toBe('Use h.date.now()');
    expect((await run('(i, h) => { h.math.round = null; }', '2026-09-27T00:00:00Z')).error?.code).toBe('function_error');
    expect(await call('new Date("2026-01-01T00:00:00Z").getUTCFullYear()')).toBe(2026);
  });
  test('HELPERS_DTS declares every helper', () => {
    for (const name of ['now', 'addMonths', 'round', 'slug', 'format', 'merge']) assert.match(HELPERS_DTS, new RegExp(`\\b${name}\\(`));
  });

  // ---- edge cases beyond the plan snippet ----

  test('date edge cases: leap years, month ends, negatives, instants', async () => {
    expect(await call(`[
      h.date.addMonths("2024-01-31", 1), h.date.addMonths("2024-02-29", 12), h.date.addMonths("2026-03-31", -1),
      h.date.addMonths("2026-12-15", 1), h.date.addMonths("2026-01-15", -13), h.date.addDays("2024-02-28", 1),
      h.date.addDays("2026-03-01", -1), h.date.diffDays("2026-09-27", "2026-10-01"), h.date.diffDays("2025-01-01", "2024-01-01"),
      h.date.startOfMonth("2024-02-17"), h.date.endOfMonth("2024-02-17"), h.date.endOfMonth("2100-02-01"), h.date.endOfMonth("2000-02-01"),
      h.date.addDays("2026-09-27T23:30:00Z", 1), h.date.addMonths("2026-01-31T08:00:00.5Z", 1),
      h.date.diffDays("2026-10-01T00:10:00Z", "2026-09-30T23:50:00Z"), h.date.startOfMonth("2026-09-27T10:30:00Z")
    ]`)).toEqual([
      '2024-02-29', '2025-02-28', '2026-02-28',
      '2027-01-15', '2024-12-15', '2024-02-29',
      '2026-02-28', -4, 366,
      '2024-02-01', '2024-02-29', '2100-02-28', '2000-02-29',
      '2026-09-28T23:30:00.000Z', '2026-02-28T08:00:00.500Z',
      1, '2026-09-01',
    ]);
  });
  test('date.parse normalises valid input and returns null otherwise', async () => {
    expect(await call(`[h.date.parse("2026-09-27"), h.date.parse("2026-09-27T10:30:00+05:30"), h.date.parse("2026-09-27T10:30Z"),
      h.date.parse("2026-02-30"), h.date.parse("2026-13-01"), h.date.parse("27/09/2026"), h.date.parse("2026-09-27T10:30:00"), h.date.parse(42), h.date.parse("")]`))
      .toEqual(['2026-09-27', '2026-09-27T05:00:00.000Z', '2026-09-27T10:30:00.000Z', null, null, null, null, null, null]);
  });
  test('date.format patterns, isBefore and invalid arguments', async () => {
    expect(await call('[h.date.format("2026-09-07", "YYYY-MM-DD"), h.date.format("2026-09-07", "DD/MM/YYYY"), h.date.format("2026-12-25T23:59:59Z", "MMM D, YYYY"), h.date.format("2026-01-05T00:00:00+05:30", "DD/MM/YYYY")]'))
      .toEqual(['2026-09-07', '07/09/2026', 'Dec 25, 2026', '04/01/2026']);
    expect(await call('[h.date.isBefore("2026-01-01", "2026-01-02"), h.date.isBefore("2026-01-02", "2026-01-01"), h.date.isBefore("2026-01-01", "2026-01-01"), h.date.isBefore("2026-01-01", "2026-01-01T00:00:01Z")]'))
      .toEqual([true, false, false, true]);
    expect((await errorOf('h.date.addDays("nope", 1)')).message).toMatch(/^h\.date\.addDays: invalid date/);
    expect((await errorOf('h.date.addDays("2026-01-01", 1.5)')).message).toMatch(/^h\.date\.addDays: n must be an integer/);
    expect((await errorOf('h.date.format("2026-01-01", "YY")')).message).toMatch(/^h\.date\.format: unsupported pattern/);
  });
  test('today() follows the call clock, not the host clock', async () => {
    expect((await run('(i, h) => [h.date.now(), h.date.today()]', '2030-01-01T23:59:59+05:30')).output).toEqual(['2030-01-01T23:59:59+05:30', '2030-01-01']);
  });
  test('math edge cases', async () => {
    expect(await call(`[h.math.round(1234.5, -2), h.math.round(-1.005, 2), h.math.round(0.1 + 0.2, 10), h.math.round(1.23456, 99), h.math.round(-0.4),
      h.math.round(1e21, 2), h.math.round(1e20, 2), h.math.sum([1, 2, 3.5]), h.math.sum([]), h.math.avg([1, 2]), h.math.min([3, -1, 2]), h.math.max([3, -1, 2]),
      h.math.min([]), h.math.max([]), h.math.clamp(5, 0, 3), h.math.clamp(-5, 0, 3), h.math.clamp(2, 0, 3)]`))
      .toEqual([1200, -1.01, 0.3, 1.23456, 0, 1e21, 1e20, 6.5, 0, 1.5, -1, 3, null, null, 3, 0, 2]);
    expect((await errorOf('h.math.sum([1, "2"])')).message).toMatch(/^h\.math\.sum: /);
    expect((await errorOf('h.math.clamp(1, 3, 0)')).message).toMatch(/^h\.math\.clamp: /);
    expect((await errorOf('h.math.round("1")')).message).toMatch(/^h\.math\.round: /);
  });
  test('string edge cases', async () => {
    expect(await call(`[h.string.trim("  a b  "), h.string.lower("ÀÉÎ"), h.string.pad("7", 3, "0"), h.string.pad("7", 3), h.string.pad("ab", 5, "-", "end"), h.string.pad("abcdef", 3, "0"),
      h.string.contains("Hello", "ELL"), h.string.contains("Hello", "ELL", {ci: true}), h.string.contains("Hello", ""),
      h.string.slug("  --Hello,   World 2026--  "), h.string.slug("ﬁnal Ⅻ"), h.string.slug("İstanbul"),
      h.string.template("{{ a }}-{{a.b.c}}-{{n}}-{{t}}-{{z}}-{{o}}-{{arr.1}}", {a: "x", n: 0, t: true, z: null, o: {k: 1}, arr: [1, 2]}),
      h.string.template("{{a}}", {a: "{{b}}", b: "no"}), h.string.template("{{constructor}}{{toString}}", {})]`))
      .toEqual(['a b', 'àéî', '007', '  7', 'ab---', 'abcdef', false, true, true, 'hello-world-2026', 'final-xii', 'istanbul', 'x--0-true--{"k":1}-2', '{{b}}', '']);
    expect((await errorOf('h.string.upper(1)')).message).toMatch(/^h\.string\.upper: /);
    expect((await errorOf('h.string.pad("a", 3, "")')).message).toMatch(/^h\.string\.pad: /);
  });
  test('number edge cases', async () => {
    expect(await call(`[h.number.format(1234.5), h.number.format(-1234567.891, {decimals: 1}), h.number.format(0.5, {decimals: 0}), h.number.format(-0.4, {decimals: 0}),
      h.number.format(1.005, {decimals: 2}), h.number.format(123, {grouping: "indian"}), h.number.format(1234, {grouping: "indian"}), h.number.format(123456789, {grouping: "none", prefix: "$"}),
      h.number.format(-1234.5, {decimals: 2, prefix: "$"}), h.number.format(1e-7), h.number.format(1000, {decimals: 20})]`))
      .toEqual(['1,234.5', '-1,234,567.9', '1', '0', '1.01', '123', '1,234', '$123456789', '-$1,234.50', '0.0000001', '1,000.0000000000']);
    expect(await call(`[h.number.parse("12,34,568"), h.number.parse(" -1,000.25 "), h.number.parse("+.5"), h.number.parse("1.2.3"), h.number.parse("1e3"),
      h.number.parse("١٢"), h.number.parse(""), h.number.parse("1,"), h.number.parse("abc"), h.number.parse(12), h.number.parse("0x10")]`))
      .toEqual([1234568, -1000.25, 0.5, null, null, null, null, null, null, null, null]);
    expect((await errorOf('h.number.format(Infinity)')).message).toMatch(/^h\.number\.format: /);
    expect((await errorOf('h.number.format(1, {grouping: "euro"})')).message).toMatch(/^h\.number\.format: /);
  });
  test('json edge cases', async () => {
    expect(await call(`[h.json.get({a: {b: [10, {c: 3}]}}, "a.b.1.c"), h.json.get({a: 1}, "a.x", "fb"), h.json.get({a: null}, "a", "fb"), h.json.get({}, "toString", "fb"),
      h.json.get({}, "__proto__", "fb"), h.json.get({a: {b: 2}}, ["a", "b"]), h.json.get(null, "a", 0),
      h.json.pick({a: 1, b: 2, c: 3}, ["a", "c", "zz"]), h.json.omit({a: 1, b: 2, c: 3}, ["b"]),
      h.json.merge({a: {x: 1, y: 2}, l: [1, 2]}, {a: {y: 3, z: 4}, l: [9]})]`))
      .toEqual([3, 'fb', null, 'fb', 'fb', 2, 0, { a: 1, c: 3 }, { a: 1, c: 3 }, { a: { x: 1, y: 3, z: 4 }, l: [9] }]);
    expect(await call(`(() => { const a = {n: {v: 1}}; const b = {n: {w: 2}}; const m = h.json.merge(a, b); const c = h.json.clone(m); c.n.v = 9;
      return [a, b, m, c, h.json.merge({}, JSON.parse('{"constructor": {"prototype": {"x": 1}}, "prototype": 1}')), ({}).x === undefined]; })()`))
      .toEqual([{ n: { v: 1 } }, { n: { w: 2 } }, { n: { v: 1, w: 2 } }, { n: { v: 9, w: 2 } }, {}, true]);
    expect((await errorOf('h.json.merge(1, {})')).message).toMatch(/^h\.json\.merge: /);
  });
  test('h is deeply frozen, non-writable on the global and the same object as the argument', async () => {
    for (const code of ['(i, h) => { h.date.extra = 1; }', '(i, h) => { h.math.round.x = 1; }', '() => { globalThis.h = 1; }', '() => { delete globalThis.h; }', '() => { Object.defineProperty(globalThis, "h", {value: 1}); }'])
      expect((await run(code)).error?.code).toBe('function_error');
    expect(await call('[h === globalThis.h, Object.isFrozen(h), Object.isFrozen(h.string), Object.isFrozen(h.string.slug)]')).toEqual([true, true, true, true]);
  });
  test('the Date constructor cannot be recovered to read the host clock', async () => {
    for (const expr of ['Date()', 'Date("2026-01-01")', 'new Date.prototype.constructor()', 'Reflect.construct(Date, [])', 'new (Object.getPrototypeOf(new Date(0)).constructor)()',
      'new (class extends Date {})()', 'Reflect.construct(Date, [], Object)', 'new (new Date(0)).constructor()'])
      assert.equal((await run(`() => ${expr}`)).error?.message, 'Use h.date.now()', expr);
    expect(await call(`[new Date(0) instanceof Date, Object.prototype.toString.call(new Date(0)), Date.name, Date.prototype.constructor === Date, typeof Date.UTC,
      Date.parse("2026-01-01T00:00:00Z"), new Date(2026, 0, 1).toISOString(), new Date("2026-01-01T05:00").toISOString(), new Date(new Date(5)).getTime(),
      new (class extends Date {})(7).getTime(), JSON.stringify({d: new Date(0)})]`))
      .toEqual([true, '[object Date]', 'Date', true, 'function', 1767225600000, '2026-01-01T00:00:00.000Z', '2026-01-01T05:00:00.000Z', 5, 7, '{"d":"1970-01-01T00:00:00.000Z"}']);
  });
  test('local-time Date methods are UTC, whatever the host timezone', async () => {
    expect(await call(`(() => { const d = new Date(Date.UTC(2026, 8, 7, 5, 3, 9, 4));
      return [d.getTimezoneOffset(), d.getHours(), d.getDate(), d.getDay(), d.getFullYear(), d.toString(), d.toDateString(), d.toTimeString(), String(d),
        d.toLocaleString(), d.toLocaleDateString(), d.toLocaleTimeString(), new Date(Date.parse("Sep 7 2026 10:00")).toISOString(), new Date("Sep 7 2026 10:00 GMT+0530").toISOString(),
        (d.setHours(23), d.toISOString()), String(new Date(NaN))]; })()`))
      .toEqual([0, 5, 7, 1, 2026, 'Mon Sep 07 2026 05:03:09 GMT+0000', 'Mon Sep 07 2026', '05:03:09 GMT+0000', 'Mon Sep 07 2026 05:03:09 GMT+0000',
        '09/07/2026, 05:03:09 AM', '09/07/2026', '05:03:09 AM', '2026-09-07T10:00:00.000Z', '2026-09-07T04:30:00.000Z', '2026-09-07T23:03:09.004Z', 'Invalid Date']);
  });
  test('HELPERS_SOURCE is self-contained and createHelpers runs on the host too', () => {
    // Evaluated with no access to this module's scope: any outer reference would throw here.
    const fromSource = new Function(`"use strict"; return ${HELPERS_SOURCE};`)()(NOW);
    assert.equal(fromSource.math.round(1.005, 2), 1.01);
    assert.equal(createHelpers(NOW).date.today(), '2026-09-27');
    assert.deepEqual(createHelpers(NOW).number.format(1234567.891, { decimals: 0, grouping: 'indian', prefix: '₹' }), '₹12,34,568');
  });
  test('the prelude keeps per-call overhead small', async () => {
    await run('() => 1');
    // ~6 ms on an idle box (mostly QuickJS parsing the prelude). Load only adds time to individual calls, so the
    // fastest of several calls tracks the real per-call cost; a mean would be dominated by scheduling stalls.
    const fastestOf = async (n: number) => {
      let best = Infinity;
      for (let i = 0; i < n; i++) {
        const t0 = performance.now();
        await run('(i, h) => h.math.round(1.005, 2)');
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    let best = await fastestOf(20);
    if (best >= 50) best = Math.min(best, await fastestOf(20)); // retry once
    expect(best).toBeLessThan(50);
  });
});
