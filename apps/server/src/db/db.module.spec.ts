import { parseEnv } from '../config/env';
import { mainPoolConfig } from './db.module';

const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://wb_service.pooler-dev:wb_service_local@127.0.0.1:55329/postgres',
  INTERNAL_TOKEN_SECRET: 'x'.repeat(32),
  BETTER_AUTH_SECRET: 's'.repeat(32),
  AUTH_DB_URL: 'postgresql://wb_auth:x@h/postgres',
};

describe('[platform] DbModule main pool (Track N review)', () => {
  test("the pool is built with DB_POOL_MAX (default 30, not pg's 10)", () => {
    expect(mainPoolConfig(parseEnv(base)).max).toBe(30);
    expect(mainPoolConfig(parseEnv({ ...base, DB_POOL_MAX: '42' })).max).toBe(42);
  });
  test('keeps the connection string, application name and timeouts', () => {
    expect(mainPoolConfig(parseEnv(base))).toMatchObject({
      connectionString: base.DATABASE_URL,
      application_name: 'wb-server',
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
    });
  });
});
