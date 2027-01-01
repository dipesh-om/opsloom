import { ClientCredentialsCache, TokenResponseError } from './client-credentials';

const P = { tokenUrl: 'http://auth.test/t', clientId: 'cid', secret: 's3cret' };

describe('[integrations] client-credentials token cache', () => {
  test('concurrent callers with the same credentials share one exchange', async () => {
    const cache = new ClientCredentialsCache();
    const exchange = jest.fn(async () => ({ access_token: 'tok-1', expires_in: 3600 }));
    const [a, b] = await Promise.all([cache.token('k', P, exchange), cache.token('k', P, exchange)]);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect([a.token, b.token]).toEqual(['tok-1', 'tok-1']);
  });

  test('a late invalidate for an old token does not drop a newer one', async () => {
    const cache = new ClientCredentialsCache();
    let n = 0;
    const exchange = jest.fn(async () => ({ access_token: `tok-${++n}` }));
    await cache.token('k', P, exchange);
    cache.invalidate('k', 'tok-1');
    await cache.token('k', P, exchange); // tok-2
    cache.invalidate('k', 'tok-1'); // a late 401 for tok-1
    expect((await cache.token('k', P, exchange)).token).toBe('tok-2');
    expect(exchange).toHaveBeenCalledTimes(2);
  });

  test.each([['x'.repeat(8193)], ['has space'], ['semi;colon'], ['line\nbreak']])('an access_token that is not an RFC 6750 token is refused (%#)', async (access_token) => {
    await expect(new ClientCredentialsCache().token('k', P, async () => ({ access_token }))).rejects.toBeInstanceOf(TokenResponseError);
  });

  test('expires_in is capped at a day', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const cache = new ClientCredentialsCache();
      const exchange = jest.fn(async () => ({ access_token: 'tok', expires_in: 10 ** 9 }));
      await cache.token('k', P, exchange);
      now.mockReturnValue(86_400_000);
      await cache.token('k', P, exchange);
      expect(exchange).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });
});
