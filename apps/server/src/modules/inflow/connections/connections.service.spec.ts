import { PlatformError } from '../../../common/errors';
import { REST_MANIFEST } from '../registry/manifests';
import { checkSecretPattern, originChanged, scrubTestResult, toConnectionDTO, validateConnectionConfig } from './connections.service';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof PlatformError ? e.code : 'other';
  }
  return undefined;
};

describe('[inflow] connection helpers', () => {
  test('validateConnectionConfig accepts a valid rest config and rejects a bad one with issues', () => {
    expect(() => validateConnectionConfig(REST_MANIFEST, { baseUrl: 'https://api.example.com', auth: 'bearer' })).not.toThrow();
    let err: PlatformError | undefined;
    try {
      validateConnectionConfig(REST_MANIFEST, {});
    } catch (e) {
      err = e as PlatformError;
    }
    expect(err?.code).toBe('invalid_config');
    expect((err?.details as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
    expect(codeOf(() => validateConnectionConfig(REST_MANIFEST, { baseUrl: 'https://x.io', auth: 'bearer', extra: 1 }))).toBe('invalid_config');
  });

  test('checkSecretPattern: no pattern accepts anything; a mismatch is invalid_config and never echoes the secret', () => {
    expect(() => checkSecretPattern(REST_MANIFEST, 'anything')).not.toThrow();
    const m = { ...REST_MANIFEST, secretPattern: '^(sk|rk)_(test|live)_' };
    expect(() => checkSecretPattern(m, 'sk_test_abc')).not.toThrow();
    let err: PlatformError | undefined;
    try {
      checkSecretPattern(m, 'nope-secret-value');
    } catch (e) {
      err = e as PlatformError;
    }
    expect(err?.code).toBe('invalid_config');
    expect(JSON.stringify(err?.toEnvelope())).not.toContain('nope-secret-value');
  });

  test('checkSecretPattern refuses secrets shorter than the scrub minimum without echoing them', () => {
    let err: PlatformError | undefined;
    try {
      checkSecretPattern(REST_MANIFEST, 'abc');
    } catch (e) {
      err = e as PlatformError;
    }
    expect(err?.code).toBe('invalid_config');
    expect(JSON.stringify(err?.toEnvelope())).not.toContain('abc');
    expect(() => checkSecretPattern(REST_MANIFEST, 'abcd')).not.toThrow();
  });

  test('originChanged compares origins only: a path-only change keeps the secret', () => {
    expect(originChanged({ baseUrl: 'https://a.io/v1' }, { baseUrl: 'https://a.io/v2' })).toBe(false);
    expect(originChanged({ baseUrl: 'https://a.io/v1' }, { baseUrl: 'https://A.io:443/other' })).toBe(false);
    expect(originChanged({ baseUrl: 'https://a.io' }, { baseUrl: 'https://b.io' })).toBe(true);
    expect(originChanged({ baseUrl: 'https://a.io' }, { baseUrl: 'http://a.io' })).toBe(true);
    expect(originChanged({ baseUrl: 'https://a.io' }, { baseUrl: 'https://a.io:8443' })).toBe(true);
    expect(originChanged({}, {})).toBe(false);
    expect(originChanged({ baseUrl: 'https://a.io' }, {})).toBe(true);
    expect(originChanged({ baseUrl: 'not a url' }, { baseUrl: 'not a url' })).toBe(false);
  });

  test('originChanged covers every place the credential goes: baseUrl origin plus the tokenUrl origin of oauth2_client_credentials', () => {
    const oauth = (tokenUrl: string, baseUrl = 'https://a.io') => ({ baseUrl, auth: 'oauth2_client_credentials', tokenUrl });
    expect(originChanged(oauth('https://a.io/token'), oauth('https://evil.io/token'))).toBe(true);
    expect(originChanged(oauth('https://a.io/token'), oauth('https://a.io/oauth/token'))).toBe(false);
    // switching into oauth2 with a foreign tokenUrl adds a place the secret is sent to
    expect(originChanged({ baseUrl: 'https://a.io', auth: 'api_key' }, oauth('https://evil.io/token'))).toBe(true);
    expect(originChanged({ baseUrl: 'https://a.io', auth: 'api_key' }, oauth('https://a.io/token'))).toBe(false);
    // a tokenUrl of another auth kind is never used, so it is not a destination
    expect(originChanged({ baseUrl: 'https://a.io', auth: 'api_key', tokenUrl: 'https://x.io/t' }, { baseUrl: 'https://a.io', auth: 'api_key', tokenUrl: 'https://y.io/t' })).toBe(false);
  });

  test('toConnectionDTO exposes hasSecret and never the secret id', () => {
    const dto = toConnectionDTO({
      id: 'c1', workspace_id: 'w1', connector_key: 'rest', name: 'ERP', config: { baseUrl: 'https://a.io' },
      secret_id: '0b0b0b0b-0000-0000-0000-000000000000', oauth: null, status: null, last_tested_at: null,
    });
    expect(dto).toEqual({
      id: 'c1', workspaceId: 'w1', connectorKey: 'rest', name: 'ERP', config: { baseUrl: 'https://a.io' },
      hasSecret: true, oauth: null, status: 'untested', lastTestedAt: null,
    });
    expect(JSON.stringify(dto)).not.toMatch(/0b0b0b0b|secret_id|secretId/);
    const withOauth = toConnectionDTO({
      id: 'c', workspace_id: 'w', connector_key: 'webhook', name: 'S', config: {}, secret_id: null,
      oauth: { connected: true, expiresAt: '2030-01-01T00:00:00Z', accessToken: 'leak' }, status: 'ok', last_tested_at: new Date('2026-01-01T00:00:00Z'),
    });
    expect(withOauth.oauth).toEqual({ connected: true, expiresAt: '2030-01-01T00:00:00Z' });
    expect(withOauth.lastTestedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(withOauth.hasSecret).toBe(false);
  });

  test('scrubTestResult removes the secret (and its encodings) from the message', () => {
    const r = scrubTestResult({ ok: false, status: 401, message: 'bad key k-123456 / k-123456', sampleCount: null, durationMs: 3 }, 'k-123456', undefined);
    expect(r.message).not.toContain('k-123456');
    expect(r.status).toBe(401);
  });
});
