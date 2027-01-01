// Track R: exact assertions for the path resolvers: the plain-name fast path must agree with the general one, and the
// walk stops on a value that has no members.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveLegacyPath, resolvePath } from './paths.ts';

const both: [string, (r: unknown, p: string) => unknown][] = [
  ['strict', resolvePath],
  ['legacy', resolveLegacyPath],
];

describe('[rules] paths: names that look plain are not taken as plain', () => {
  for (const [mode, resolve] of both) {
    test(`${mode}: surrounding white space of any kind is trimmed`, () => {
      const data = { a: 1, b: { c: 2 } };
      for (const pad of [' ', '\t', '\n', ' ', ' ', '﻿', '　']) {
        assert.equal(resolve(data, `${pad}a`), 1, JSON.stringify(pad + 'a'));
        assert.equal(resolve(data, `a${pad}`), 1, JSON.stringify('a' + pad));
        assert.equal(resolve(data, `${pad}b.c${pad}`), 2);
      }
      assert.equal(resolve({ ' a': 1 }, ' a'), undefined);
      assert.equal(resolve({ 'a ': 1 }, 'a '), undefined);
    });

    test(`${mode}: no path at all is the root`, () => {
      const root = { a: 1 };
      assert.equal(resolve(root, undefined as never), root);
      assert.equal(resolve(root, null as never), root);
      assert.equal(resolve(root, ''), root);
      assert.equal(resolve(root, '   '), root);
      assert.equal(resolve(root, '$'), root);
      assert.equal(resolve(root, ' $ '), root);
    });

    test(`${mode}: a leading "$." is dropped and only there`, () => {
      assert.equal(resolve({ a: 1 }, '$.a'), 1);
      assert.equal(resolve({ a: 1 }, ' $.a'), 1);
      assert.equal(resolve({ a: { $: { b: 1 }, b: 2 } }, 'a.$.b'), 1);
      assert.equal(resolve({ $: { a: 1 } }, '$.$.a'), 1);
      assert.equal(resolve({ '$': 5 }, '$$'), undefined);
    });

    test(`${mode}: the characters a plain name may hold are letters, digits and underscore`, () => {
      const data = { aZ_09: 1, z: 2, A: 3, Z: 4, '0': 5, '9': 6, _: 7, a: 8 };
      for (const [name, v] of Object.entries(data)) assert.equal(resolve(data, name), v, name);
      assert.equal(resolve({ '{': 1, '[': 2, '`': 3, '@': 4, '/': 5, ':': 6 }, '{'), 1);
      assert.equal(resolve({ '{': 1, '[': 2, '`': 3, '@': 4, '/': 5, ':': 6 }, '['), 2);
      assert.equal(resolve({ '{': 1, '[': 2, '`': 3, '@': 4, '/': 5, ':': 6 }, '`'), 3);
      assert.equal(resolve({ '@': 4, '/': 5, ':': 6 }, '@'), 4);
      assert.equal(resolve({ '@': 4, '/': 5, ':': 6 }, '/'), 5);
      assert.equal(resolve({ '@': 4, '/': 5, ':': 6 }, ':'), 6);
    });

    test(`${mode}: a path through a value with no members is undefined, never an error`, () => {
      for (const v of [null, undefined, 5, true, 0, false]) {
        assert.equal(resolve({ a: v }, 'a.b'), undefined);
        assert.equal(resolve({ a: v }, 'a.b.c'), undefined);
        assert.equal(resolve({ a: { b: v } }, 'a.b.c'), undefined);
      }
      assert.equal(resolve(null, 'a'), undefined);
      assert.equal(resolve(undefined, 'a'), undefined);
      assert.equal(resolve([null], '0.x'), undefined);
    });

    test(`${mode}: lists, texts and own keys`, () => {
      const data = { xs: [10, 20, 30], t: 'héllo', o: { k: 1 } };
      assert.equal(resolve(data, 'xs.0'), 10);
      assert.equal(resolve(data, 'xs.-1'), 30);
      assert.equal(resolve(data, 'xs.-3'), 10);
      assert.equal(resolve(data, 'xs.-4'), undefined);
      assert.equal(resolve(data, 'xs.3'), undefined);
      assert.equal(resolve(data, 'xs.2'), 30);
      assert.equal(resolve(data, 'xs.length'), 3);
      assert.equal(resolve(data, 'xs.1.x'), undefined);
      assert.equal(resolve(data, 'xs.a'), undefined);
      assert.equal(resolve(data, 'xs.1.5'), undefined);
      assert.equal(resolve(data, 't.1'), 'é');
      assert.equal(resolve(data, 't.-1'), 'o');
      assert.equal(resolve(data, 't.5'), undefined);
      assert.equal(resolve(data, 't.-6'), undefined);
      assert.equal(resolve(data, 't.length'), 5);
      assert.equal(resolve(data, 't.x'), undefined);
      assert.equal(resolve(data, 'o.k'), 1);
      assert.equal(resolve(data, 'o.toString'), undefined);
      assert.equal(resolve(data, 'toString'), undefined);
    });
  }

  test('the text walk reports the length of each text it walks', () => {
    for (const [, resolve] of both) {
      const seen: number[] = [];
      assert.equal((resolve as (r: unknown, p: string, f: (n: number) => void) => unknown)({ t: 'abc' }, 't.1', (n) => seen.push(n)), 'b');
      assert.deepEqual(seen, [3]);
    }
  });

  test('strict: the names that would reach the prototype are empty, even as own keys; legacy reads an own constructor', () => {
    const data = JSON.parse('{"a":{"__proto__":1,"constructor":2,"prototype":3,"b":4}}');
    for (const k of ['__proto__', 'constructor', 'prototype']) assert.equal(resolvePath(data, `a.${k}`), undefined);
    assert.equal(resolveLegacyPath(data, 'a.constructor'), 2);
    assert.equal(resolveLegacyPath(data, 'a.prototype'), 3);
    assert.equal(resolvePath(data, 'a.b'), 4);
  });
});
