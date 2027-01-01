// the real module object (not an interop copy), so the spy sees the call from the code under test
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodeCrypto = require('node:crypto') as typeof import('node:crypto');
import { createHash } from 'node:crypto';
import { API_KEY_RE, generateApiKey, hashSecret, hashesEqual, parseApiKey } from './api-key.format';

describe('[security] API key format (FF4)', () => {
  test('wb_<env>_<prefix>_<secret>: 10-char public prefix, 52-char base32 secret (32 random bytes)', () => {
    const k = generateApiKey('test');
    expect(k.key).toMatch(/^wb_test_[a-z2-7]{10}_[a-z2-7]{52}$/);
    expect(k.key).toBe(`wb_test_${k.prefix}_${k.secret}`);
    expect(generateApiKey('live').key).toMatch(/^wb_live_/);
    expect(API_KEY_RE.test(k.key)).toBe(true);
  });

  test('every key is fresh', () => {
    const keys = new Set(Array.from({ length: 200 }, () => generateApiKey('test').key));
    expect(keys.size).toBe(200);
  });

  test('the stored hash is sha256 of the secret alone (32 bytes), never of the whole key', () => {
    const k = generateApiKey('test');
    expect(k.hash).toHaveLength(32);
    expect(k.hash.equals(createHash('sha256').update(k.secret).digest())).toBe(true);
    expect(hashSecret(k.secret).equals(k.hash)).toBe(true);
  });

  test('parseApiKey splits a valid key and rejects every malformed shape', () => {
    const k = generateApiKey('live');
    expect(parseApiKey(k.key)).toEqual({ env: 'live', prefix: k.prefix, secret: k.secret });
    const bad = [
      '', 'wb_', 'wb_test_', 'wb_test_abc_def', `${k.key}x`, ` ${k.key}`, `${k.key}\n`, k.key.toUpperCase(), k.key.replace('wb_live', 'wb_prod'),
      k.key.replace('wb_', 'xx_'), `${k.key}_extra`, k.key.slice(0, -1), k.key.replace(k.prefix, k.prefix.slice(0, 9)), `wb_live_${k.prefix}_${'1'.repeat(52)}`,
      'wb_live_aaaaaaaaaa_' + 'a'.repeat(51) + '\u0000',
    ];
    for (const b of bad) expect(parseApiKey(b)).toBeNull();
  });

  describe('[security] timing-safe compare', () => {
    test('hashesEqual is true only for identical digests and never throws on a length mismatch', () => {
      const a = hashSecret('a'.repeat(52));
      expect(hashesEqual(a, hashSecret('a'.repeat(52)))).toBe(true);
      expect(hashesEqual(a, hashSecret('b'.repeat(52)))).toBe(false);
      expect(hashesEqual(a, Buffer.alloc(5))).toBe(false);
      expect(hashesEqual(a, Buffer.alloc(0))).toBe(false);
    });

    test('hashesEqual goes through crypto.timingSafeEqual', () => {
      const spy = jest.spyOn(nodeCrypto, 'timingSafeEqual');
      try {
        const a = hashSecret('x');
        hashesEqual(a, hashSecret('x'));
        hashesEqual(a, hashSecret('y'));
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
