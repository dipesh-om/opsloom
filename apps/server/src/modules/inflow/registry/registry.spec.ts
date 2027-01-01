import type { InflowConnectorManifest, StreamManifest } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import type { InflowConnectorImpl } from './connector';
import { BUILTIN_MANIFESTS } from './manifests';
import { InflowRegistry, validateManifest } from './registry';

const errorOf = (fn: () => unknown): PlatformError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof PlatformError) return e;
    throw new Error(`not a PlatformError: ${String(e)}`);
  }
  throw new Error('did not throw');
};
const codeOf = (fn: () => unknown): string => errorOf(fn).code;

const rest = BUILTIN_MANIFESTS.find((m) => m.key === 'rest') as InflowConnectorManifest;
const withPagination = (pagination: StreamManifest['pagination']): InflowConnectorManifest => ({
  ...rest,
  streams: [{ ...rest.streams[0], pagination }],
});
const impl = (manifest: InflowConnectorManifest): InflowConnectorImpl => ({
  manifest,
  fetchPage: async () => ({ records: [], next: null }),
  test: async () => ({ ok: true, status: 200, message: 'ok', sampleCount: 0, durationMs: 0 }),
});

describe('[inflow] manifest validation', () => {
  const registry = new InflowRegistry();

  test('accepts the three built-in manifests', () => {
    expect(BUILTIN_MANIFESTS.map((m) => m.key).sort()).toEqual(['csv', 'google_sheets', 'rest', 'webhook']);
    for (const m of BUILTIN_MANIFESTS) expect(validateManifest(m).key).toBe(m.key);
  });

  test('the built-in manifests have the auth kinds, streams and pagination of the plan', () => {
    expect(rest.auth).toEqual(['none', 'api_key', 'bearer', 'basic', 'oauth2_client_credentials']);
    expect(rest.streams.map((s) => s.key)).toEqual(['endpoint']);
    const webhook = registry.get('webhook').manifest;
    expect(webhook.auth).toEqual([]);
    expect(webhook.streams.map((s) => [s.key, s.pagination.kind])).toEqual([['payload', 'none']]);
    const csv = registry.get('csv').manifest;
    expect(csv.auth).toEqual([]);
    expect(csv.streams.map((s) => [s.key, s.pagination.kind])).toEqual([['file', 'none']]);
  });

  test('rejects an unknown pagination kind', () => {
    const e = errorOf(() => validateManifest({ ...rest, streams: [{ ...rest.streams[0], pagination: { kind: 'token' } }] }));
    expect(e.code).toBe('invalid_config');
    expect((e.details as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
  });

  test('rejects cursor pagination without cursorPath', () => {
    expect(codeOf(() => validateManifest(withPagination({ kind: 'cursor', param: 'cursor' })))).toBe('invalid_config');
    expect(codeOf(() => validateManifest(withPagination({ kind: 'cursor', cursorPath: '$.next' })))).toBe('invalid_config');
    expect(validateManifest(withPagination({ kind: 'cursor', param: 'cursor', cursorPath: '$.meta.next' })).key).toBe('rest');
  });

  test('rejects page/offset pagination without param', () => {
    expect(codeOf(() => validateManifest(withPagination({ kind: 'page' })))).toBe('invalid_config');
    expect(codeOf(() => validateManifest(withPagination({ kind: 'offset', sizeParam: 'limit' })))).toBe('invalid_config');
  });

  test('rejects duplicate stream keys and non-positive rateLimit', () => {
    const dup = errorOf(() => validateManifest({ ...rest, streams: [rest.streams[0], rest.streams[0]] }));
    expect(dup.code).toBe('invalid_config');
    expect(JSON.stringify(dup.details)).toContain('streams');
    expect(codeOf(() => validateManifest({ ...rest, rateLimit: { requestsPerMinute: 0 } }))).toBe('invalid_config');
    expect(codeOf(() => validateManifest({ ...rest, rateLimit: { requestsPerMinute: -5 } }))).toBe('invalid_config');
  });

  test('rejects unsupported record paths and a secretPattern that is not a regex', () => {
    expect(codeOf(() => validateManifest({ ...rest, streams: [{ ...rest.streams[0], recordPath: 'data[*]' }] }))).toBe('invalid_config');
    expect(codeOf(() => validateManifest({ ...rest, secretPattern: '^(sk_' }))).toBe('invalid_config');
  });

  test('registry.get of an unknown key throws not_found', () => {
    expect(codeOf(() => registry.get('mysql'))).toBe('not_found');
  });

  test('register validates the manifest, refuses a second connector for a key, and may replace a built-in placeholder', () => {
    const r = new InflowRegistry();
    expect(codeOf(() => r.register(impl({ ...rest, rateLimit: { requestsPerMinute: 0 } })))).toBe('invalid_config');
    const real = impl(rest);
    r.register(real); // replaces the manifest-only `rest` placeholder (Task 10's RestConnector does this)
    expect(r.get('rest')).toBe(real);
    expect(codeOf(() => r.register(impl(rest)))).toBe('conflict');
    const sheets = impl({ ...rest, key: 'google_sheets', name: 'Google Sheets', auth: ['oauth2_authorization_code'], secretPattern: '^(key|tok)_[a-z0-9]+$' });
    r.register(sheets);
    expect(r.manifests().map((m) => m.key)).toEqual(['csv', 'google_sheets', 'rest', 'webhook']);
    expect(codeOf(() => r.register(impl({ ...rest, key: 'stripe' as never })))).toBe('invalid_config'); // the key enum is closed
  });

  test('the manifest-only placeholders refuse to fetch', async () => {
    await expect(registry.get('webhook').fetchPage({} as never)).rejects.toMatchObject({ code: 'invalid_config' });
  });
});
