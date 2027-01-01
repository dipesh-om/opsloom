import { capBody, configuredHeaders, isRetryableStatus, RESULT_BODY_BYTES } from './webhook.handler';

// Track D Task 9: the pure parts of the webhook handler.

describe('[engine] webhook: what is retried', () => {
  test.each([408, 425, 429, 500, 502, 503, 504, 599])('%d retries', (s) => expect(isRetryableStatus(s)).toBe(true));
  test.each([301, 302, 400, 401, 403, 404, 410, 422])('%d is permanent', (s) => expect(isRetryableStatus(s)).toBe(false));
});

describe('[engine] webhook: result body cap', () => {
  test('a body within 64 KB is kept whole', () => {
    expect(capBody('ok')).toEqual({ body: 'ok', truncated: false });
    expect(capBody('x'.repeat(RESULT_BODY_BYTES))).toMatchObject({ truncated: false });
  });
  test('a longer body is cut at 64 KB', () => {
    const c = capBody('x'.repeat(RESULT_BODY_BYTES + 10));
    expect(c.truncated).toBe(true);
    expect(c.body).toHaveLength(RESULT_BODY_BYTES);
  });
  test('the cut never splits a multi-byte character', () => {
    const c = capBody('é'.repeat(RESULT_BODY_BYTES)); // 2 bytes each: 128 KB
    expect(c.truncated).toBe(true);
    expect(Buffer.byteLength(c.body)).toBeLessThanOrEqual(RESULT_BODY_BYTES);
    expect(c.body).not.toContain('�');
  });
});

describe('[engine] webhook: configured headers', () => {
  test('strings, numbers and booleans pass; the platform-owned ones and junk are dropped', () => {
    expect(
      configuredHeaders({ 'X-Demo': 1, Authorization: 'Bearer t', 'Idempotency-Key': 'evil', 'content-type': 'text/plain', Host: 'x', 'Content-Length': '1', 'bad name': 'v', nested: { a: 1 }, nothing: null, flag: true }),
    ).toEqual({ 'X-Demo': '1', Authorization: 'Bearer t', flag: 'true' });
  });
  test('a header value cannot smuggle a line break', () => {
    expect(configuredHeaders({ 'X-A': 'one\r\nX-B: two' })).toEqual({ 'X-A': 'one X-B: two' });
  });
  test('not an object: no headers', () => {
    expect(configuredHeaders(undefined)).toEqual({});
    expect(configuredHeaders(['a'])).toEqual({});
  });
});
