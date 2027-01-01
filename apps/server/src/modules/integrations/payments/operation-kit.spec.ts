import type { HttpResult } from '../../../common/http/transport';
import type { NativeCallContext } from '../native-operation.port';
import { providerFailure } from './operation-kit';

const res = (status: number): HttpResult => ({ status, headers: {}, text: '', url: '' });
const ctx = (context: string) => ({ context }) as unknown as NativeCallContext;
const describe_ = (r: HttpResult) => (r.status === 400 ? 'bad amount for a@b.co' : null);

describe('[integrations] providerFailure', () => {
  test('[integrations] a 502/504 on a call that may have been applied is unknown and never auto-retried', () => {
    for (const status of [502, 504]) {
      expect(providerFailure('Acme', describe_, ctx('post_action'), res(status), false)).toMatchObject({ ok: false, responseClass: 'unknown', status });
    }
  });

  test('[integrations] a 502/504 on a wire-idempotent call stays retryable and retries after 1s in a post-action', () => {
    expect(providerFailure('Acme', describe_, ctx('post_action'), res(502), true)).toEqual({ retryInSeconds: 1 });
    expect(providerFailure('Acme', describe_, ctx('execute'), res(502), true)).toMatchObject({ ok: false, responseClass: 'retryable' });
  });

  test('[integrations] a 429 retries after 1s in a post-action, whatever the idempotency', () => {
    expect(providerFailure('Acme', describe_, ctx('post_action'), res(429), false)).toEqual({ retryInSeconds: 1 });
  });

  test('[integrations] messages: 401 names the credentials, a described error is redacted, else the bare status', () => {
    expect(providerFailure('Acme', describe_, ctx('execute'), res(401), false)).toMatchObject({ error: 'Acme rejected the credentials (HTTP 401)' });
    const described = providerFailure('Acme', describe_, ctx('execute'), res(400), false) as { error: string };
    expect(described.error).toBe('Acme: bad amount for [redacted] (HTTP 400)');
    expect(providerFailure('Acme', describe_, ctx('execute'), res(418), false)).toMatchObject({ error: 'Acme answered HTTP 418' });
  });
});
