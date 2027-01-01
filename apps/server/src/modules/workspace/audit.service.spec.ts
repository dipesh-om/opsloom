import type { TenantContext } from '../../common/request-context';
import { scrubAuditData, writeAuditEntry } from './audit.service';

describe('[tenancy] audit data scrubbing', () => {
  test('keys named secret, token, token_hash, secret_id, password are removed from data', () =>
    expect(scrubAuditData({ email: 'a@x', token: 't', nested: { secret_id: 's', ok: 1 } })).toEqual({ email: 'a@x', nested: { ok: 1 } }));

  test('matching is case-insensitive and covers vault ids and substrings (token_hash, clientSecret, Password)', () =>
    expect(
      scrubAuditData({ token_hash: 'h', clientSecret: 's', Password: 'p', vault_id: 'v', VaultKey: 'k', secret: 's', name: 'n' }),
    ).toEqual({ name: 'n' }));

  test('scrubs at any depth, including objects inside arrays; scalars and nulls are kept', () =>
    expect(
      scrubAuditData({
        list: [{ token: 't', keep: 1 }, 'plain', 2, null, [{ secret_id: 'x', deep: { password: 'p', y: true } }]],
        a: { b: { c: { vault: 'v', d: null } } },
      }),
    ).toEqual({ list: [{ keep: 1 }, 'plain', 2, null, [{ deep: { y: true } }]], a: { b: { c: { d: null } } } }));

  test('does not mutate its input', () => {
    const input = { token: 't', nested: { secret: 's' } };
    scrubAuditData(input);
    expect(input).toEqual({ token: 't', nested: { secret: 's' } });
  });

  test('undefined data is an empty object', () => expect(scrubAuditData(undefined)).toEqual({}));
});

describe('[tenancy] audit entries under an API key (CE-I6)', () => {
  const written = async (actor: TenantContext['actor']): Promise<Record<string, unknown>> => {
    let values: Record<string, unknown> = {};
    const tx = { insertInto: () => ({ values: (v: Record<string, unknown>) => ((values = v), { execute: async () => undefined }) }) };
    await writeAuditEntry(tx as never, { workspaceId: 'w', actor, requestId: 'r' }, { action: 'x.y', targetType: 't', targetId: 'i', data: { n: 1 } });
    return JSON.parse(values.data as string) as Record<string, unknown>;
  };
  const base = { kind: 'system' as const, userId: null, roles: [], attributes: {} };

  test('names the key and, when sent, the person behind the call', async () => {
    expect(await written({ ...base, apiKeyId: 'k1', onBehalfOf: 'asha@example.test' })).toEqual({ n: 1, apiKeyId: 'k1', onBehalfOf: 'asha@example.test' });
    expect(await written({ ...base, apiKeyId: 'k1' })).toEqual({ n: 1, apiKeyId: 'k1' });
  });

  test('a caller name without a key is never stamped (it cannot be set by a user request)', async () => {
    expect(await written({ ...base, onBehalfOf: 'asha@example.test' })).toEqual({ n: 1 });
  });
});
