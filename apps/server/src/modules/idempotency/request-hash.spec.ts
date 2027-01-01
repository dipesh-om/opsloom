import { canonicalJson, isValidIdempotencyKey, requestHash } from './request-hash';

describe('[platform] idempotency request hash (Rev 7b F4)', () => {
  test('request hash ignores key order and covers method and the concrete path', () => {
    expect(requestHash('POST', '/v1/tables/T1/rows', { a: 1, b: 2 })).toBe(requestHash('POST', '/v1/tables/T1/rows', { b: 2, a: 1 }));
    expect(requestHash('POST', '/v1/tables/T1/rows', {})).not.toBe(requestHash('POST', '/v1/tables/T2/rows', {})); // concrete path, not the pattern
    expect(requestHash('POST', '/v1/tables/T1/rows', {})).not.toBe(requestHash('PATCH', '/v1/tables/T1/rows', {}));
  });

  test('the body is part of the hash; nested key order does not matter', () => {
    expect(requestHash('POST', '/p', { a: { x: 1, y: [1, { q: 1, p: 2 }] } })).toBe(requestHash('POST', '/p', { a: { y: [1, { p: 2, q: 1 }], x: 1 } }));
    expect(requestHash('POST', '/p', { n: 1 })).not.toBe(requestHash('POST', '/p', { n: 2 }));
    expect(requestHash('POST', '/p', [1, 2])).not.toBe(requestHash('POST', '/p', [2, 1]));
  });

  test('the method is case-insensitive and the hash is sha256 hex', () => {
    expect(requestHash('post', '/p', {})).toBe(requestHash('POST', '/p', {}));
    expect(requestHash('POST', '/p', {})).toMatch(/^[0-9a-f]{64}$/);
  });

  test('canonicalJson sorts keys, drops undefined like JSON.stringify and treats no body as null', () => {
    expect(canonicalJson({ b: 1, a: undefined, c: [undefined, 2] })).toBe('{"b":1,"c":[null,2]}');
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson('s')).toBe('"s"');
    expect(canonicalJson(new Date('2026-01-01T00:00:00Z'))).toBe('"2026-01-01T00:00:00.000Z"');
  });

  test('keys are 8–128 characters of [A-Za-z0-9_.:-] (the table check)', () => {
    expect(isValidIdempotencyKey('0192f0c1-aaaa-7bbb-8ccc-0123456789ab')).toBe(true);
    expect(isValidIdempotencyKey('abc:def.1_2')).toBe(true);
    expect(isValidIdempotencyKey('short')).toBe(false);
    expect(isValidIdempotencyKey('x'.repeat(129))).toBe(false);
    expect(isValidIdempotencyKey('has space1')).toBe(false);
  });
});
