import { InputError } from '../../common/http/render';
import { BlockedRequestError } from '../../common/http/ssrf';
import type { HttpResult } from '../../common/http/transport';
import { classifyResponse, sentFromError } from './classify';

// Track O Task 16c (Rev 7b F2): the pure response classifier.
const http = (status: number): HttpResult => ({ status, headers: {}, text: '', url: 'http://api.test/x' });
const err = (code: string): Error => Object.assign(new Error(`socket ${code}`), { code });

describe('[integrations] classifyResponse', () => {
  test.each([429, 502, 503, 504])('HTTP %i -> retryable', (status) => expect(classifyResponse(http(status), true)).toBe('retryable'));
  test('a refused connection on the wire the same way: sentFromError keys on code and syscall', () => {
    expect(sentFromError(err('ECONNREFUSED'))).toBe(false);
    expect(sentFromError(Object.assign(err('EHOSTUNREACH'), { syscall: 'connect' }))).toBe(false);
    expect(sentFromError(Object.assign(err('EHOSTUNREACH'), { syscall: 'read' }))).toBe(true);
    expect(sentFromError(err('EHOSTUNREACH'))).toBe(true);
    expect(sentFromError(new Error('Timed out after 100 ms'))).toBe(true);
  });
  test('connection refused / DNS failure before send -> retryable', () => {
    expect(classifyResponse(err('ECONNREFUSED'), false)).toBe('retryable');
    expect(classifyResponse(err('ENOTFOUND'), false)).toBe('retryable');
  });
  test('timeout after send -> unknown', () => expect(classifyResponse(err('ETIMEDOUT'), true)).toBe('unknown'));
  test('reset after send -> unknown; the same reset before send -> retryable', () => {
    expect(classifyResponse(err('ECONNRESET'), true)).toBe('unknown');
    expect(classifyResponse(err('ECONNRESET'), false)).toBe('retryable');
  });
  test.each([500, 501, 505, 599])('HTTP %i -> unknown', (status) => expect(classifyResponse(http(status), true)).toBe('unknown'));
  test.each([400, 401, 403, 404, 409, 422])('HTTP %i -> permanent', (status) => expect(classifyResponse(http(status), true)).toBe('permanent'));
  test('a 2xx that is not a success (success_condition false) -> permanent', () => {
    expect(classifyResponse(http(200), true)).toBe('permanent');
    expect(classifyResponse(http(204), true)).toBe('permanent');
  });
  test('an SSRF block or an input/render error -> permanent, whatever `sent` says', () => {
    expect(classifyResponse(new BlockedRequestError('private address'), false)).toBe('permanent');
    expect(classifyResponse(new InputError('bad input'), false)).toBe('permanent');
    expect(classifyResponse(new BlockedRequestError('redirect to another host'), true)).toBe('permanent');
  });
});
