import { QUEUE_PREFIX, redisConnectionOptions } from './redis.config';

const CA_PEM = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n';

describe('[platform] redis.config', () => {
  test('the queue prefix is the {wb} hash tag', () => {
    expect(QUEUE_PREFIX).toBe('{wb}');
  });

  test('no REDIS_URL: no options (nothing connects)', () => {
    expect(redisConnectionOptions({})).toBeUndefined();
  });

  test('BullMQ-safe defaults: maxRetriesPerRequest null, ready check on, no TLS for redis://', () => {
    const o = redisConnectionOptions({ REDIS_URL: 'redis://127.0.0.1:56179' })!;
    expect(o).toMatchObject({ host: '127.0.0.1', port: 56179, maxRetriesPerRequest: null, enableReadyCheck: true });
    expect(o.tls).toBeUndefined();
    expect(o.password).toBeUndefined();
    expect(o.db).toBe(0);
  });

  test('URL parts: default port, username, password, db index (percent-decoded)', () => {
    const o = redisConnectionOptions({ REDIS_URL: 'redis://app:p%40ss@cache.internal/3' })!;
    expect(o).toMatchObject({ host: 'cache.internal', port: 6379, username: 'app', password: 'p@ss', db: 3 });
  });

  test('rediss:// turns TLS on', () => {
    const o = redisConnectionOptions({ REDIS_URL: 'rediss://:pw@10.0.0.3:6378' })!;
    expect(o.tls).toEqual({});
    expect(o.port).toBe(6378);
  });

  test('servername is set only for a DNS host, not an IP', () => {
    expect(redisConnectionOptions({ REDIS_URL: 'rediss://10.0.0.3:6378' })!.tls).toEqual({});
    expect(redisConnectionOptions({ REDIS_URL: 'rediss://[::1]:6378' })!.tls).toEqual({});
    expect(redisConnectionOptions({ REDIS_URL: 'rediss://cache.internal:6378' })!.tls).toEqual({ servername: 'cache.internal' });
  });

  test('a PEM with literal \\n sequences gets real newlines', () => {
    const flat = '-----BEGIN CERTIFICATE-----\\nMIIBfake\\n-----END CERTIFICATE-----\\n';
    expect(redisConnectionOptions({ REDIS_URL: 'rediss://h:6379', REDIS_TLS_CA: flat })!.tls).toMatchObject({ ca: CA_PEM });
  });

  test('REDIS_TLS_CA (PEM or base64 PEM) implies TLS and sets the CA', () => {
    const pem = redisConnectionOptions({ REDIS_URL: 'redis://h:6379', REDIS_TLS_CA: CA_PEM })!;
    expect(pem.tls).toMatchObject({ ca: CA_PEM });
    const b64 = redisConnectionOptions({ REDIS_URL: 'rediss://h:6379', REDIS_TLS_CA: Buffer.from(CA_PEM).toString('base64') })!;
    expect(b64.tls).toMatchObject({ ca: CA_PEM });
  });

  test('REDIS_PASSWORD applies only when the URL has none', () => {
    expect(redisConnectionOptions({ REDIS_URL: 'redis://h:6379', REDIS_PASSWORD: 'env-pw' })!.password).toBe('env-pw');
    expect(redisConnectionOptions({ REDIS_URL: 'redis://:url-pw@h:6379', REDIS_PASSWORD: 'env-pw' })!.password).toBe('url-pw');
  });

  test('a CA that is neither PEM nor base64 PEM is refused', () => {
    expect(() => redisConnectionOptions({ REDIS_URL: 'redis://h:6379', REDIS_TLS_CA: 'not a cert' })).toThrow(/REDIS_TLS_CA/);
  });
});
