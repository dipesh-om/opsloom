import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { maskValue } from './access.ts';
import { COLUMN_TYPES } from './index.ts';
import { parseSensitiveCell, renderSensitiveMask, sensitiveCell, sensitiveTail, validateSensitive, verhoeffCheckDigit, verhoeffValid } from './sensitive.ts';

// Numbers are built at run time from a base plus the computed check digit: no 12-digit ID number is written in the repo.
const valid = (base11: string): string => base11 + verhoeffCheckDigit(base11);
const BASE = '23456789012';
const FULL = '••••••••••';

describe('[types] [security] verhoeff', () => {
  test('a generated number validates and any single-digit change fails', () => {
    const n = valid(BASE);
    assert.equal(n.length, 12);
    assert.equal(verhoeffValid(n), true);
    for (let i = 0; i < n.length; i++) for (const d of '0123456789') if (d !== n[i]) assert.equal(verhoeffValid(n.slice(0, i) + d + n.slice(i + 1)), false);
  });
  test('any adjacent transposition of different digits fails', () => {
    const n = valid(BASE);
    for (let i = 0; i < n.length - 1; i++) if (n[i] !== n[i + 1]) assert.equal(verhoeffValid(n.slice(0, i) + n[i + 1] + n[i] + n.slice(i + 2)), false);
  });
  test('refuses non-digits and the empty string', () => {
    assert.equal(verhoeffValid(''), false);
    assert.equal(verhoeffValid('12a4'), false);
  });
});

describe('[types] [security] validateSensitive', () => {
  const n = valid(BASE);
  test('aadhaar accepts 12 digits with spaces or hyphens and stores the digits only', () => {
    assert.deepEqual(validateSensitive('aadhaar', n), { ok: true, value: n });
    assert.deepEqual(validateSensitive('aadhaar', `${n.slice(0, 4)} ${n.slice(4, 8)} ${n.slice(8)}`), { ok: true, value: n });
    assert.deepEqual(validateSensitive('aadhaar', `${n.slice(0, 4)}-${n.slice(4, 8)}-${n.slice(8)}`), { ok: true, value: n });
  });
  test('aadhaar refuses a bad checksum, a wrong length, a leading 0 or 1, and non-strings, without echoing the value', () => {
    const wrong = n.slice(0, 11) + String((Number(n[11]) + 1) % 10);
    for (const bad of [wrong, n.slice(0, 11), `${n}0`, valid('0' + BASE.slice(1)), valid('1' + BASE.slice(1)), 'abcdefghijkl', 12345, {}]) {
      const r = validateSensitive('aadhaar', bad);
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.message, 'Invalid ID number');
    }
  });
  test('none accepts any non-empty text up to 4096 bytes, trimmed; refuses more', () => {
    assert.deepEqual(validateSensitive('none', '  abc '), { ok: true, value: 'abc' });
    assert.equal(validateSensitive('none', 'a'.repeat(4096)).ok, true);
    assert.equal(validateSensitive('none', 'a'.repeat(4097)).ok, false);
    assert.equal(validateSensitive('none', 5).ok, false);
    assert.equal(validateSensitive('none', '   ').ok, false);
  });
});

describe('[types] [security] the stored cell and its mask', () => {
  const token = '6f1c2d3e-0000-4000-8000-000000000001';
  test('tail: the last up to 4 characters, nothing when the value is too short to reveal', () => {
    assert.equal(sensitiveTail({ kind: 'last', n: 4 }, '12345678'), '5678');
    assert.equal(sensitiveTail({ kind: 'last', n: 4 }, '1234567'), '');
    assert.equal(sensitiveTail({ kind: 'full' }, '12345678'), '');
    assert.equal(sensitiveTail({ kind: 'first_last', a: 1, b: 2 }, '12345678'), ''); // only full and last are allowed for this kind
  });
  test('cell round trip; a malformed cell parses to null', () => {
    assert.deepEqual(parseSensitiveCell(sensitiveCell(token, '5678')), { token, tail: '5678' });
    assert.deepEqual(parseSensitiveCell(sensitiveCell(token, '')), { token, tail: '' });
    for (const bad of ['', 'x', `${token}.12345`, `${token}.`, `${token.slice(1)}.1234`, null, 5]) assert.equal(parseSensitiveCell(bad), null);
  });
  test('the mask has the CE-A3 width and matches maskValue for a last-n format; a malformed or empty cell masks to a full mask', () => {
    const value = valid(BASE);
    const spec = { kind: 'last', n: 4 } as const;
    assert.equal(renderSensitiveMask(spec, sensitiveCell(token, sensitiveTail(spec, value))), maskValue(spec, value));
    assert.equal(renderSensitiveMask({ kind: 'full' }, sensitiveCell(token, '')), maskValue({ kind: 'full' }, value));
    assert.equal(renderSensitiveMask(spec, sensitiveCell(token, '')), FULL); // no tail stored: a full mask
    assert.equal(renderSensitiveMask(spec, null), null);
    assert.equal(renderSensitiveMask(spec, 'garbage'), FULL);
  });
});

describe('[types] [security] the sensitive cell validator', () => {
test('a rendered mask or a stored cell is never accepted as a value to seal', () => {
  const col = { type: 'sensitive', options: { validator: 'none' }, isSystem: false } as never;
  const d = COLUMN_TYPES.get('sensitive');
  assert.equal(d.validate(col, '••••••1234').ok, false);
  assert.equal(d.validate(col, '0198a3c2-1111-7222-8333-444455556666.1234').ok, false);
  assert.equal(d.validate(col, '0198a3c2-1111-7222-8333-444455556666').ok, false);
  assert.equal(d.validate(col, 'plain value').ok, true);
});
});
