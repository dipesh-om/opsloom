import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { guardOptionsFromEnv } from '../common/http/ssrf';
import { DEFAULT_JOBS_CONFIG } from '../modules/jobs/jobs.config';
import { DEV_LOCAL_KEK_HEX } from '../common/secrets/local-key';
import { DEV_OAUTH_STATE_SECRET, DEV_STORAGE_TOKEN_SECRET, parseEnv } from './env';

const valid: Record<string, string | undefined> = {
  NODE_ENV: 'development', // explicit: an unset NODE_ENV without SECRETS_KEK is refused (see the SECRETS_KEK describe)
  PORT: '3003',
  DATABASE_URL: 'postgresql://wb_service.pooler-dev:wb_service_local@127.0.0.1:55329/postgres',
  INTERNAL_TOKEN_SECRET: 'x'.repeat(32),
  OAUTH_STATE_SECRET: 'o'.repeat(32),
  BUILDER_URL: 'http://127.0.0.1:3001',
  BETTER_AUTH_SECRET: 's'.repeat(32),
  AUTH_DB_URL: 'postgresql://wb_auth:x@127.0.0.1:55322/postgres',
  OPS_URL: 'http://127.0.0.1:3002',
};

// What production must set: the URLs the server puts into emails, webhook and OAuth callbacks, the CORS list and the trusted origins.
const publicUrls = { BUILDER_URL: 'https://builder.example.com', OPS_URL: 'https://ops.example.com', PLATFORM_PUBLIC_URL: 'https://api.example.com', ADMIN_URL: 'https://admin.example.com' };

describe('[platform] env', () => {
  test('(MIG1-T8) WB_DEPLOYMENT_ROLE is dev when unset or empty, one of dev, staging, production otherwise, and anything else is refused', () => {
    expect(parseEnv({ ...valid }).WB_DEPLOYMENT_ROLE).toBe('dev');
    expect(parseEnv({ ...valid, WB_DEPLOYMENT_ROLE: '' }).WB_DEPLOYMENT_ROLE).toBe('dev');
    for (const r of ['dev', 'staging', 'production'] as const) expect(parseEnv({ ...valid, WB_DEPLOYMENT_ROLE: r }).WB_DEPLOYMENT_ROLE).toBe(r);
    for (const bad of ['prod', 'Staging', 'STAGING', ' staging']) expect(() => parseEnv({ ...valid, WB_DEPLOYMENT_ROLE: bad })).toThrow(/WB_DEPLOYMENT_ROLE/);
  });
  test('(PROD-URL) production refuses a BUILDER_URL, OPS_URL, PLATFORM_PUBLIC_URL, ADMIN_URL or STORAGE_PUBLIC_URL that is unset or points at this machine', () => {
    const prod = { ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: 'postgresql://wb_service:x@db.example.com:5432/postgres', STORAGE_LOCAL_DIR: '/var/lib/wb', STORAGE_TOKEN_SECRET: 'prod-secret-prod-secret-prod-secret-0123', SECRETS_KEK: 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek' };
    expect(parseEnv(prod).PLATFORM_PUBLIC_URL).toBe('https://api.example.com');
    for (const k of ['BUILDER_URL', 'OPS_URL', 'PLATFORM_PUBLIC_URL', 'ADMIN_URL']) {
      expect(() => parseEnv({ ...prod, [k]: undefined })).toThrow(new RegExp(`${k} must be set`));
      expect(() => parseEnv({ ...prod, [k]: 'http://localhost:3003' })).toThrow(new RegExp(`${k} must be set`));
    }
    expect(() => parseEnv({ ...prod, STORAGE_PUBLIC_URL: 'http://127.0.0.1:3003' })).toThrow(/STORAGE_PUBLIC_URL must be set/);
    expect(() => parseEnv({ ...prod, ADMIN_URL: 'http://admin.localhost.:3005' })).toThrow(/ADMIN_URL must be set/);
    expect(() => parseEnv({ ...prod, BUILDER_URL: 'nonsense' })).toThrow(/BUILDER_URL/);
    expect(() => parseEnv({ ...prod, OPS_URL: 'http://[::1]:3002' })).toThrow(/OPS_URL must be set/);
    expect(parseEnv({ ...valid, PLATFORM_PUBLIC_URL: undefined }).PLATFORM_PUBLIC_URL).toBe('http://127.0.0.1:3003');
  });
  test('rejects a missing DATABASE_URL and a short INTERNAL_TOKEN_SECRET', () => {
    expect(() => parseEnv({ ...valid, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/);
    expect(() => parseEnv({ ...valid, INTERNAL_TOKEN_SECRET: 'short' })).toThrow(/INTERNAL_TOKEN_SECRET/);
  });
  test('PORT defaults to 3003', () => expect(parseEnv({ ...valid, PORT: undefined }).PORT).toBe(3003));
  test('(Rev 7b F8) MAX_JOB_AGE defaults to 24 h and parses seconds, 30m, 24h, 2d', () => {
    expect(parseEnv(valid).MAX_JOB_AGE).toBe(86_400);
    expect(parseEnv({ ...valid, MAX_JOB_AGE: '90' }).MAX_JOB_AGE).toBe(90);
    expect(parseEnv({ ...valid, MAX_JOB_AGE: '30m' }).MAX_JOB_AGE).toBe(1_800);
    expect(parseEnv({ ...valid, MAX_JOB_AGE: '24h' }).MAX_JOB_AGE).toBe(86_400);
    expect(parseEnv({ ...valid, MAX_JOB_AGE: '2d' }).MAX_JOB_AGE).toBe(172_800);
    expect(parseEnv({ ...valid, MAX_JOB_AGE: '45s' }).MAX_JOB_AGE).toBe(45);
    for (const bad of ['0', '-1h', '1w', 'soon', '1.5h']) expect(() => parseEnv({ ...valid, MAX_JOB_AGE: bad })).toThrow(/MAX_JOB_AGE/);
  });
  test('(Rev 7 H8) QUEUE_DEPTH_PAUSE defaults to 100000 and must be a positive integer', () => {
    expect(parseEnv(valid).QUEUE_DEPTH_PAUSE).toBe(100_000);
    expect(parseEnv({ ...valid, QUEUE_DEPTH_PAUSE: '5' }).QUEUE_DEPTH_PAUSE).toBe(5);
    for (const bad of ['0', '-3', '1.5', 'lots']) expect(() => parseEnv({ ...valid, QUEUE_DEPTH_PAUSE: bad })).toThrow(/QUEUE_DEPTH_PAUSE/);
  });
});

describe('[platform] CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS env', () => {
  test('is unset by default and, when set, an integer of ms from 1000 to 300000', () => {
    expect(parseEnv(valid).CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS).toBeUndefined();
    expect(parseEnv({ ...valid, CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS: '60000' }).CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS).toBe('60000');
    for (const bad of ['999', '300001', '10s', '1.5']) expect(() => parseEnv({ ...valid, CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS: bad })).toThrow(/CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS/);
  });
});

describe('[platform] DB_POOL_MAX and INTEGRATIONS_ALLOW_PRIVATE env (Track N review)', () => {
  test('DB_POOL_MAX defaults to 2 x maxInFlight + 10 (30) and must be a positive integer', () => {
    expect(parseEnv(valid).DB_POOL_MAX).toBe(2 * DEFAULT_JOBS_CONFIG.maxInFlight + 10);
    expect(parseEnv(valid).DB_POOL_MAX).toBe(30);
    expect(parseEnv({ ...valid, DB_POOL_MAX: '50' }).DB_POOL_MAX).toBe(50);
    for (const bad of ['0', '-3', '1.5', 'lots']) expect(() => parseEnv({ ...valid, DB_POOL_MAX: bad })).toThrow(/DB_POOL_MAX/);
  });
  test('INTEGRATIONS_ALLOW_PRIVATE is a boolean (default false; only "true" is true) and agrees with guardOptionsFromEnv', () => {
    expect(parseEnv(valid).INTEGRATIONS_ALLOW_PRIVATE).toBe(false);
    expect(parseEnv({ ...valid, INTEGRATIONS_ALLOW_PRIVATE: 'true' }).INTEGRATIONS_ALLOW_PRIVATE).toBe(true);
    for (const v of ['false', '1', 'TRUE', 'yes']) expect(parseEnv({ ...valid, INTEGRATIONS_ALLOW_PRIVATE: v }).INTEGRATIONS_ALLOW_PRIVATE).toBe(false);
    for (const v of [undefined, 'true', 'false', '1']) {
      const env = parseEnv({ ...valid, INTEGRATIONS_ALLOW_PRIVATE: v });
      expect(guardOptionsFromEnv(env)).toEqual(guardOptionsFromEnv({ INTEGRATIONS_ALLOW_PRIVATE: v }));
    }
  });
});

describe('[platform] storage env', () => {
  const ddl = 'postgresql://wb_service:x@127.0.0.1:5432/postgres';
  const prod = { ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: ddl, SECRETS_KEK: 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek' };
  test('backend=gcs in production requires both bucket names (no dev default)', () => {
    const gcs = { ...prod, STORAGE_BACKEND: 'gcs' };
    expect(() => parseEnv(gcs)).toThrow(/GCS_BUCKET_TABLE_FILES/);
    expect(() => parseEnv({ ...gcs, GCS_BUCKET_TABLE_FILES: 'tf-bucket' })).toThrow(/GCS_BUCKET_INFLOW_IMPORTS/);
    expect(() => parseEnv({ ...gcs, GCS_BUCKET_INFLOW_IMPORTS: 'ii-bucket' })).toThrow(/GCS_BUCKET_TABLE_FILES/);
    const ok = parseEnv({ ...gcs, GCS_BUCKET_TABLE_FILES: 'tf-bucket', GCS_BUCKET_INFLOW_IMPORTS: 'ii-bucket' });
    expect(ok.GCS_BUCKET_TABLE_FILES).toBe('tf-bucket');
  });
  test('development and test keep the dev bucket defaults', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(parseEnv({ ...valid, NODE_ENV }).GCS_BUCKET_TABLE_FILES).toBe('wb-dev-table-files');
      expect(parseEnv({ ...valid, NODE_ENV }).GCS_BUCKET_INFLOW_IMPORTS).toBe('wb-dev-inflow-imports');
    }
  });
  test('production refuses to boot when STORAGE_EMULATOR_HOST is present in any form, empty included', () => {
    const base = { ...prod, STORAGE_BACKEND: 'gcs', GCS_BUCKET_TABLE_FILES: 'tf-bucket', GCS_BUCKET_INFLOW_IMPORTS: 'ii-bucket' };
    for (const v of ['', 'http://127.0.0.1:56843', 'junk']) {
      expect(() => parseEnv({ ...base, STORAGE_EMULATOR_HOST: v })).toThrow(/STORAGE_EMULATOR_HOST/);
    }
    expect(() => parseEnv(base)).not.toThrow();
    expect(parseEnv({ ...valid, STORAGE_EMULATOR_HOST: 'http://127.0.0.1:56843' }).STORAGE_EMULATOR_HOST).toBe('http://127.0.0.1:56843');
  });
});

describe('[platform] local storage env', () => {
  const ddl = 'postgresql://wb_service:x@127.0.0.1:5432/postgres';
  const secret = 'prod-secret-prod-secret-prod-secret-0123';
  const prod = { ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: ddl, SECRETS_KEK: 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek' };
  test('the backend defaults to local; gcs buckets are then not required in production', () => {
    expect(parseEnv({ ...valid }).STORAGE_BACKEND).toBe('local');
    expect(parseEnv({ ...prod, STORAGE_LOCAL_DIR: '/var/lib/wb', STORAGE_TOKEN_SECRET: secret }).STORAGE_BACKEND).toBe('local');
    expect(() => parseEnv({ ...valid, STORAGE_BACKEND: 's3' })).toThrow(/STORAGE_BACKEND/);
  });
  test('production needs an absolute STORAGE_LOCAL_DIR and a STORAGE_TOKEN_SECRET', () => {
    expect(() => parseEnv({ ...prod, STORAGE_TOKEN_SECRET: secret })).toThrow(/STORAGE_LOCAL_DIR/);
    expect(() => parseEnv({ ...prod, STORAGE_LOCAL_DIR: 'data/storage', STORAGE_TOKEN_SECRET: secret })).toThrow(/absolute/);
    expect(() => parseEnv({ ...prod, STORAGE_LOCAL_DIR: '/var/lib/wb' })).toThrow(/STORAGE_TOKEN_SECRET/);
    expect(() => parseEnv({ ...prod, STORAGE_LOCAL_DIR: '/var/lib/wb', STORAGE_TOKEN_SECRET: 'short' })).toThrow(/32 characters/);
  });
  test('the checked-in dev secret is test-only; development gets a per-process random one; other envs require it', () => {
    const dev = parseEnv({ ...valid, NODE_ENV: 'test' }).STORAGE_TOKEN_SECRET as string;
    expect(dev.length).toBeGreaterThanOrEqual(32);
    expect(() => parseEnv({ ...prod, STORAGE_LOCAL_DIR: '/var/lib/wb', STORAGE_TOKEN_SECRET: dev })).toThrow(/development secret/);
    expect(() => parseEnv({ ...valid, NODE_ENV: 'development', STORAGE_TOKEN_SECRET: dev })).toThrow(/development secret/);
    const a = parseEnv({ ...valid, NODE_ENV: 'development' }).STORAGE_TOKEN_SECRET as string;
    const b = parseEnv({ ...valid, NODE_ENV: 'development' }).STORAGE_TOKEN_SECRET as string;
    expect(a.length).toBeGreaterThanOrEqual(32);
    expect(a).not.toBe(dev);
    expect(a).not.toBe(b);
    expect(() => parseEnv({ ...prod, STORAGE_LOCAL_DIR: '/var/lib/wb' })).toThrow(/STORAGE_TOKEN_SECRET/);
  });
  test('dev and test default the directory to .data/storage under the cwd (absolute)', () => {
    expect(parseEnv({ ...valid }).STORAGE_LOCAL_DIR).toBe(resolve('.data/storage'));
    expect(parseEnv({ ...valid, STORAGE_LOCAL_DIR: '/tmp/x' }).STORAGE_LOCAL_DIR).toBe('/tmp/x');
  });
  test('STORAGE_PUBLIC_URL defaults to PLATFORM_PUBLIC_URL (no trailing slash)', () => {
    expect(parseEnv({ ...valid, PLATFORM_PUBLIC_URL: 'https://api.example.com/' }).STORAGE_PUBLIC_URL).toBe('https://api.example.com');
    expect(parseEnv({ ...valid, STORAGE_PUBLIC_URL: 'https://files.example.com' }).STORAGE_PUBLIC_URL).toBe('https://files.example.com');
  });
});

describe('[platform] DATABASE_URL_DDL env (Rev 7b F3)', () => {
  const direct = 'postgresql://postgres:postgres@127.0.0.1:55322/postgres';
  test('non-test environments refuse to start without it', () => {
    expect(() => parseEnv({ ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: undefined })).toThrow('DATABASE_URL_DDL is required');
    // production never falls back to the direct (superuser) URL
    expect(() => parseEnv({ ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: undefined, DATABASE_URL_DIRECT: direct })).toThrow(
      'DATABASE_URL_DDL is required',
    );
  });
  test('development and test fall back to DATABASE_URL_DIRECT', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(parseEnv({ ...valid, NODE_ENV, DATABASE_URL_DDL: undefined, DATABASE_URL_DIRECT: direct }).DATABASE_URL_DDL).toBe(direct);
    }
  });
  test('an explicit value wins over the fallback', () => {
    const ddl = 'postgresql://wb_service:x@127.0.0.1:5432/postgres';
    expect(parseEnv({ ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: ddl, STORAGE_LOCAL_DIR: '/var/lib/wb', SECRETS_KEK: 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek', STORAGE_TOKEN_SECRET: 'prod-secret-prod-secret-prod-secret-0123' }).DATABASE_URL_DDL).toBe(ddl);
    expect(parseEnv({ ...valid, DATABASE_URL_DDL: ddl, DATABASE_URL_DIRECT: direct }).DATABASE_URL_DDL).toBe(ddl);
  });
  test('(Track H) payment settings: pinned provider bases, live off by default, only the literal "true" enables it', () => {
    const env = parseEnv(valid);
    expect(env.PAYMENTS_ALLOW_LIVE).toBe(false);
    expect(env.RAZORPAY_API_BASE).toBe('https://api.razorpay.com/v1');
    expect(env.CASHFREE_API_BASE).toBe('https://api.cashfree.com/pg');
    expect(env.CASHFREE_SANDBOX_API_BASE).toBe('https://sandbox.cashfree.com/pg');
    expect(env.PAYMENTS_WEBHOOK_MAX_AGE_SECONDS).toBe(86_400);
    expect(parseEnv({ ...valid, PAYMENTS_ALLOW_LIVE: 'true' }).PAYMENTS_ALLOW_LIVE).toBe(true);
    for (const other of ['TRUE', '1', 'yes', '']) expect(parseEnv({ ...valid, PAYMENTS_ALLOW_LIVE: other }).PAYMENTS_ALLOW_LIVE).toBe(false);
  });
  test('REDIS_URL is required when WORKER_MODE is api or worker (the socket.io adapter carries worker emits)', () => {
    for (const WORKER_MODE of ['api', 'worker']) {
      expect(() => parseEnv({ ...valid, WORKER_MODE })).toThrow(/REDIS_URL is required/);
      expect(parseEnv({ ...valid, WORKER_MODE, REDIS_URL: 'redis://127.0.0.1:56179' }).WORKER_MODE).toBe(WORKER_MODE);
    }
    expect(parseEnv({ ...valid, WORKER_MODE: 'all' }).REDIS_URL).toBeUndefined();
  });
  test('(Q0) REDIS_URL is optional and must be a redis:// or rediss:// URL', () => {
    const env = parseEnv(valid);
    expect(env.REDIS_URL).toBeUndefined();
    expect(env.REDIS_PASSWORD).toBeUndefined();
    expect(env.REDIS_TLS_CA).toBeUndefined();
    expect(parseEnv({ ...valid, REDIS_URL: 'redis://127.0.0.1:56179' }).REDIS_URL).toBe('redis://127.0.0.1:56179');
    expect(parseEnv({ ...valid, REDIS_URL: 'rediss://:s3cret@10.0.0.3:6378' }).REDIS_URL).toMatch(/^rediss:/);
    expect(parseEnv({ ...valid, REDIS_URL: '' }).REDIS_URL).toBeUndefined();
    for (const bad of ['http://127.0.0.1:6379', '127.0.0.1:6379', 'redis://']) {
      expect(() => parseEnv({ ...valid, REDIS_URL: bad })).toThrow(/REDIS_URL/);
    }
  });
  test('(Q0) REDIS_URL path must be empty or a db index', () => {
    for (const ok of ['redis://h:6379', 'redis://h:6379/', 'redis://h:6379/0', 'redis://h:6379/15']) expect(parseEnv({ ...valid, REDIS_URL: ok }).REDIS_URL).toBe(ok);
    for (const bad of ['redis://h:6379/abc', 'redis://h:6379/1/2', 'redis://h:6379/123']) {
      expect(() => parseEnv({ ...valid, REDIS_URL: bad })).toThrow(/REDIS_URL/);
    }
  });
  test('(Q0) a bad CA or malformed % password fails at boot', () => {
    expect(() => parseEnv({ ...valid, REDIS_URL: 'redis://h:6379', REDIS_TLS_CA: 'not a cert' })).toThrow(/REDIS_TLS_CA/);
    expect(() => parseEnv({ ...valid, REDIS_URL: 'redis://:100%zz@h:6379' })).toThrow(/REDIS_URL/);
  });
  test('(Q0) REDIS_PASSWORD or REDIS_TLS_CA without REDIS_URL is an error', () => {
    expect(() => parseEnv({ ...valid, REDIS_PASSWORD: 'pw' })).toThrow(/REDIS_PASSWORD/);
    expect(() => parseEnv({ ...valid, REDIS_TLS_CA: 'x' })).toThrow(/REDIS_TLS_CA/);
    expect(parseEnv({ ...valid, REDIS_URL: 'redis://h:6379', REDIS_PASSWORD: 'pw' }).REDIS_PASSWORD).toBe('pw');
  });
});

describe('[security] SECRETS_KEK env (spec 12.4)', () => {
  const ddl = 'postgresql://wb_service:x@127.0.0.1:5432/postgres';
  const kms = 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek';
  const prod = { ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: ddl, STORAGE_LOCAL_DIR: '/var/lib/wb', STORAGE_TOKEN_SECRET: 'prod-secret-prod-secret-prod-secret-0123' };
  test('development and test default to local with the public dev key', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const env = parseEnv({ ...valid, NODE_ENV });
      expect(env.SECRETS_KEK).toBe('local');
      expect(env.SECRETS_LOCAL_KEK).toBe(DEV_LOCAL_KEK_HEX);
    }
  });
  test('NODE_ENV unset and SECRETS_KEK unset fails startup; explicit development or test, or an explicit SECRETS_KEK, is fine', () => {
    const { NODE_ENV: _ignored, ...bare } = valid;
    expect(() => parseEnv({ ...bare })).toThrow(/SECRETS_KEK.*NODE_ENV=development or NODE_ENV=test/);
    expect(() => parseEnv({ ...bare, NODE_ENV: '' })).toThrow(/NODE_ENV=development or NODE_ENV=test/);
    expect(parseEnv({ ...bare, NODE_ENV: 'development' }).SECRETS_LOCAL_KEK).toBe(DEV_LOCAL_KEK_HEX);
    expect(parseEnv({ ...bare, NODE_ENV: 'test' }).SECRETS_KEK).toBe('local');
    expect(parseEnv({ ...bare, SECRETS_KEK: kms }).SECRETS_KEK).toBe(kms);
  });
  test('outside development and test SECRETS_KEK must be set explicitly (no silent public dev key)', () => {
    expect(() => parseEnv({ ...prod })).toThrow(/SECRETS_KEK must be a gcp-kms/);
    expect(() => parseEnv({ ...prod, SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: DEV_LOCAL_KEK_HEX })).toThrow(/SECRETS_KEK must be a gcp-kms/);
    expect(() => parseEnv({ ...prod, SECRETS_LOCAL_KEK: DEV_LOCAL_KEK_HEX, SECRETS_KEK: undefined })).toThrow(/SECRETS_KEK must be a gcp-kms/);
    expect(() => parseEnv({ ...prod, NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
    expect(parseEnv({ ...prod, SECRETS_KEK: kms }).SECRETS_LOCAL_KEK).toBeUndefined();
  });
  test('local accepts 64 hex or 32-byte base64, nothing else', () => {
    const key = Buffer.alloc(32, 7);
    expect(parseEnv({ ...valid, SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: key.toString('hex') }).SECRETS_LOCAL_KEK).toBe(key.toString('hex'));
    expect(parseEnv({ ...valid, SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: key.toString('base64') }).SECRETS_LOCAL_KEK).toBe(key.toString('base64'));
    for (const bad of ['short', 'ab'.repeat(31), 'zz'.repeat(32), Buffer.alloc(16).toString('hex')]) {
      expect(() => parseEnv({ ...valid, SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: bad })).toThrow(/SECRETS_LOCAL_KEK must be 32 bytes/);
    }
  });
  test('an invalid error never echoes the key value', () => {
    expect(() => parseEnv({ ...valid, SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: 'my-very-secret-value' })).not.toThrow(/my-very-secret-value/);
  });
  test('SECRETS_KEK must be local or a full gcp-kms:// crypto key', () => {
    for (const bad of ['gcp-kms://projects/p', 'aws-kms://x', 'kms', 'gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1']) {
      expect(() => parseEnv({ ...valid, SECRETS_KEK: bad })).toThrow(/SECRETS_KEK/);
    }
    expect(parseEnv({ ...valid, SECRETS_KEK: kms }).SECRETS_KEK).toBe(kms);
  });
  test('production requires gcp-kms and refuses local, the unset default and a local key', () => {
    expect(() => parseEnv(prod)).toThrow(/SECRETS_KEK must be a gcp-kms/);
    expect(() => parseEnv({ ...prod, SECRETS_KEK: 'local' })).toThrow(/SECRETS_KEK must be a gcp-kms/);
    expect(() => parseEnv({ ...prod, SECRETS_KEK: 'local', SECRETS_LOCAL_KEK: 'ab'.repeat(32) })).toThrow(/SECRETS_KEK must be a gcp-kms/);
    expect(() => parseEnv({ ...prod, SECRETS_KEK: kms, SECRETS_LOCAL_KEK: 'ab'.repeat(32) })).toThrow(/SECRETS_LOCAL_KEK must not be set/);
    expect(parseEnv({ ...prod, SECRETS_KEK: kms }).SECRETS_KEK).toBe(kms);
  });
});

describe('[security] SECRETS_LOCAL_KEK_ALLOW_PRODUCTION (D16)', () => {
  const ddl = 'postgresql://wb_service:x@127.0.0.1:5432/postgres';
  const prod = { ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: ddl, STORAGE_LOCAL_DIR: '/var/lib/wb', STORAGE_TOKEN_SECRET: 'prod-secret-prod-secret-prod-secret-0123', SECRETS_KEK: 'local' };
  const good = 'ab'.repeat(32);
  const optIn = { ...prod, SECRETS_LOCAL_KEK_ALLOW_PRODUCTION: 'true' };
  test('without the opt-in production still refuses a local KEK (any value but the literal true)', () => {
    expect(() => parseEnv({ ...prod, SECRETS_LOCAL_KEK: good })).toThrow(/SECRETS_KEK must be a gcp-kms/);
    expect(() => parseEnv({ ...prod, SECRETS_LOCAL_KEK: good, SECRETS_LOCAL_KEK_ALLOW_PRODUCTION: '1' })).toThrow(/SECRETS_KEK must be a gcp-kms/);
    expect(() => parseEnv({ ...prod, SECRETS_LOCAL_KEK: good, SECRETS_LOCAL_KEK_ALLOW_PRODUCTION: 'TRUE' })).toThrow(/SECRETS_KEK must be a gcp-kms/);
  });
  test('opt-in without a key refuses', () => {
    expect(() => parseEnv(optIn)).toThrow(/SECRETS_LOCAL_KEK is required/);
  });
  test('opt-in with an unparseable key refuses, without echoing it', () => {
    expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK: 'not-a-key-value' })).toThrow(/must be 32 bytes/);
    expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK: 'not-a-key-value' })).not.toThrow(/not-a-key-value/);
  });
  test('opt-in with the public dev key refuses (hex or base64 form)', () => {
    expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK: DEV_LOCAL_KEK_HEX })).toThrow(/development key/);
    expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK: Buffer.from(DEV_LOCAL_KEK_HEX, 'hex').toString('base64') })).toThrow(/development key/);
  });
  test('opt-in with a good key boots', () => {
    const env = parseEnv({ ...optIn, SECRETS_LOCAL_KEK: good });
    expect(env.SECRETS_KEK).toBe('local');
    expect(env.SECRETS_LOCAL_KEK).toBe(good);
    expect(env.SECRETS_LOCAL_KEK_ALLOW_PRODUCTION).toBe(true);
  });
  test('SECRETS_LOCAL_KEK_FILE: read from a 0400 file; loose mode, relative path, missing file and both-set refuse', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kek-'));
    try {
      const f = join(dir, 'kek');
      writeFileSync(f, `${good}\n`, { mode: 0o400 });
      expect(parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f }).SECRETS_LOCAL_KEK).toBe(good);
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f, SECRETS_LOCAL_KEK: good })).toThrow(/not both/);
      const link = join(dir, 'link');
      symlinkSync(f, link);
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: link })).toThrow(/symlink/);
      chmodSync(f, 0o644);
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f })).toThrow(/group or others/);
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: 'kek' })).toThrow(/absolute/);
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: join(dir, 'nope') })).toThrow(/cannot be read/);
      expect(() => parseEnv({ ...prod, SECRETS_LOCAL_KEK_FILE: f })).toThrow(/SECRETS_KEK must be a gcp-kms/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('key file edge cases: directory, size cap, modes, bad content never echoed, owner mismatch, gcp-kms never reads it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kek-'));
    try {
      const f = join(dir, 'kek');
      writeFileSync(f, good, { mode: 0o600 });
      expect(parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f }).SECRETS_LOCAL_KEK).toBe(good); // 0600 accepted
      chmodSync(f, 0o640);
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f })).toThrow(/group or others/);
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: dir })).toThrow(/regular file/);
      writeFileSync(f, 'a'.repeat(2000), { mode: 0o400 });
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f })).toThrow(/too large/);
      chmodSync(f, 0o600);
      writeFileSync(f, DEV_LOCAL_KEK_HEX, { mode: 0o400 });
      expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f })).toThrow(/development key/);
      chmodSync(f, 0o600);
      writeFileSync(f, 'garbage-secret-content', { mode: 0o400 });
      const run = () => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f });
      expect(run).toThrow(/must be 32 bytes/);
      expect(run).not.toThrow(/garbage-secret-content/);
      chmodSync(f, 0o600);
      writeFileSync(f, good, { mode: 0o400 });
      const uid = process.getuid!();
      const spy = jest.spyOn(process, 'getuid').mockReturnValue(uid + 1);
      try {
        expect(() => parseEnv({ ...optIn, SECRETS_LOCAL_KEK_FILE: f })).toThrow(/owned by the server user/);
      } finally {
        spy.mockRestore();
      }
      const gcp = { ...optIn, SECRETS_KEK: 'gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k' };
      expect(() => parseEnv({ ...gcp, SECRETS_LOCAL_KEK_FILE: f })).toThrow(/only valid with SECRETS_KEK=local/);
      expect(() => parseEnv({ ...gcp, SECRETS_LOCAL_KEK_FILE: join(dir, 'missing') })).toThrow(/only valid with SECRETS_KEK=local/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('gcp-kms in production refuses a local key or key file even with the opt-in', () => {
    const gcp = { ...prod, SECRETS_KEK: 'gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k', SECRETS_LOCAL_KEK_ALLOW_PRODUCTION: 'true' };
    expect(() => parseEnv({ ...gcp, SECRETS_LOCAL_KEK: good })).toThrow(/must not be set/);
  });
  test('gcp-kms in production still refuses a local key even with the opt-in absent', () => {
    expect(() => parseEnv({ ...prod, SECRETS_KEK: 'gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k', SECRETS_LOCAL_KEK: good })).toThrow(/must not be set/);
  });
});

describe('[platform] env: identity (Better Auth, required)', () => {
  const secret = 's'.repeat(32);
  const full = { ...valid, BETTER_AUTH_SECRET: secret, AUTH_DB_URL: 'postgresql://wb_auth:x@127.0.0.1:55322/postgres', SMTP_URL: 'smtp://127.0.0.1:1025', MAIL_FROM: 'no-reply@acme.example.com' };
  test('AUTH_JWT_ISSUER defaults to PLATFORM_PUBLIC_URL/v1/auth and can be overridden', () => {
    expect(parseEnv({ ...valid, PLATFORM_PUBLIC_URL: 'https://api.example.com/' }).AUTH_JWT_ISSUER).toBe('https://api.example.com/v1/auth');
    expect(parseEnv({ ...valid, AUTH_JWT_ISSUER: 'https://iss.example.com' }).AUTH_JWT_ISSUER).toBe('https://iss.example.com');
  });
  test('Better Auth requires the secret and the database URL; SMTP and the sender are optional (no mail)', () => {
    expect(() => parseEnv(full)).not.toThrow();
    for (const k of ['BETTER_AUTH_SECRET', 'AUTH_DB_URL']) {
      expect(() => parseEnv({ ...full, [k]: undefined })).toThrow(new RegExp(k));
    }
    expect(() => parseEnv({ ...full, SMTP_URL: undefined, MAIL_FROM: undefined })).not.toThrow();
  });
  test('MAIL_RESERVED_BRAND_TOKENS parses a comma list, trimmed and lowercased', () => {
    expect(parseEnv(valid).MAIL_RESERVED_BRAND_TOKENS).toEqual([]);
    expect(parseEnv({ ...valid, MAIL_RESERVED_BRAND_TOKENS: ' Acme , globex,, ' }).MAIL_RESERVED_BRAND_TOKENS).toEqual(['acme', 'globex']);
  });
  test('IDENTITY_KEY_INIT=true is accepted with the identity variables', () => {
    expect(parseEnv({ ...valid, IDENTITY_KEY_INIT: 'true' }).IDENTITY_KEY_INIT).toBe(true);
  });
  test('a short secret and a non-smtp SMTP_URL are rejected', () => {
    expect(() => parseEnv({ ...valid, BETTER_AUTH_SECRET: 'short' })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => parseEnv({ ...valid, SMTP_URL: 'http://x' })).toThrow(/SMTP_URL/);
  });

});

describe('[platform] env: OCR (CE-I4)', () => {
  test('OCR_API_BASE must be an http(s) URL and is optional', () => {
    expect(parseEnv(valid).OCR_API_BASE).toBeUndefined();
    expect(parseEnv({ ...valid, OCR_API_BASE: 'https://ocr.example.com' }).OCR_API_BASE).toBe('https://ocr.example.com');
    expect(() => parseEnv({ ...valid, OCR_API_BASE: 'ftp://x' })).toThrow(/OCR_API_BASE/);
    expect(() => parseEnv({ ...valid, OCR_API_BASE: 'not a url' })).toThrow(/OCR_API_BASE/);
    expect(() => parseEnv({ ...valid, OCR_API_BASE: 'https://u:p@ocr.example.com' })).toThrow(/OCR_API_BASE/);
  });
});

describe('[platform] env: Nest (CE-I3)', () => {
  test('NEST_API_BASE must be an http(s) URL; NEST_API_KEY is any non-empty string; both optional', () => {
    expect(() => parseEnv(valid)).not.toThrow();
    expect(parseEnv({ ...valid, NEST_API_BASE: 'https://nest.example.com', NEST_API_KEY: 'k' }).NEST_API_BASE).toBe('https://nest.example.com');
    expect(() => parseEnv({ ...valid, NEST_API_BASE: 'ftp://x' })).toThrow(/NEST_API_BASE/);
    expect(parseEnv({ ...valid, NEST_EMAIL: 'true' }).NEST_EMAIL).toBe(true);
    expect(parseEnv({ ...valid, NEST_EMAIL: 'yes' }).NEST_EMAIL).toBe(false);
  });
});

describe('[security] OAUTH_STATE_SECRET (FF4)', () => {
  const ddl = 'postgresql://wb_service.pooler-dev:wb_service_local@127.0.0.1:55329/postgres';
  const prod = { ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: ddl, STORAGE_LOCAL_DIR: '/var/lib/wb', STORAGE_TOKEN_SECRET: 'prod-secret-prod-secret-prod-secret-0123', SECRETS_KEK: 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek' };
  test('production refuses a missing or short OAUTH_STATE_SECRET and accepts a 32+ character one', () => {
    expect(() => parseEnv({ ...prod, OAUTH_STATE_SECRET: undefined })).toThrow(/OAUTH_STATE_SECRET is required/);
    expect(() => parseEnv({ ...prod, OAUTH_STATE_SECRET: 'short' })).toThrow(/OAUTH_STATE_SECRET must be at least 32 characters/);
    expect(parseEnv({ ...prod, OAUTH_STATE_SECRET: 'p'.repeat(32) }).OAUTH_STATE_SECRET).toBe('p'.repeat(32));
  });
  test('it must differ from INTERNAL_TOKEN_SECRET in every environment (one key must not serve both)', () => {
    for (const env of ['production', 'development', 'test']) {
      expect(() => parseEnv({ ...prod, NODE_ENV: env, OAUTH_STATE_SECRET: valid.INTERNAL_TOKEN_SECRET })).toThrow(/OAUTH_STATE_SECRET must differ from INTERNAL_TOKEN_SECRET/);
    }
  });
  test('it must differ from BETTER_AUTH_SECRET in every environment', () => {
    for (const env of ['production', 'development', 'test']) {
      expect(() => parseEnv({ ...prod, NODE_ENV: env, OAUTH_STATE_SECRET: valid.BETTER_AUTH_SECRET })).toThrow(/OAUTH_STATE_SECRET must differ from BETTER_AUTH_SECRET/);
    }
  });
  test('it must differ from STORAGE_TOKEN_SECRET in every environment', () => {
    for (const env of ['production', 'development', 'test']) {
      const same = 'q'.repeat(40);
      expect(() => parseEnv({ ...prod, NODE_ENV: env, STORAGE_TOKEN_SECRET: same, OAUTH_STATE_SECRET: same })).toThrow(/OAUTH_STATE_SECRET must differ from STORAGE_TOKEN_SECRET/);
    }
  });
  test('the dev/test defaults of the signing secrets never collide with each other or with an explicit sibling', () => {
    expect(DEV_OAUTH_STATE_SECRET).not.toBe(DEV_STORAGE_TOKEN_SECRET);
    const t = parseEnv({ ...valid, NODE_ENV: 'test', OAUTH_STATE_SECRET: undefined, STORAGE_TOKEN_SECRET: undefined });
    expect(t.OAUTH_STATE_SECRET).not.toBe(t.STORAGE_TOKEN_SECRET);
    expect(t.OAUTH_STATE_SECRET).not.toBe(t.INTERNAL_TOKEN_SECRET);
    expect(t.OAUTH_STATE_SECRET).not.toBe(t.BETTER_AUTH_SECRET);
  });
  test('unset in development it is a per-process random secret; in test the checked-in constant, which production and development refuse', () => {
    const a = parseEnv({ ...valid, OAUTH_STATE_SECRET: undefined }).OAUTH_STATE_SECRET;
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(parseEnv({ ...valid, OAUTH_STATE_SECRET: undefined }).OAUTH_STATE_SECRET).not.toBe(a);
    expect(parseEnv({ ...valid, NODE_ENV: 'test', OAUTH_STATE_SECRET: undefined }).OAUTH_STATE_SECRET).toBe(DEV_OAUTH_STATE_SECRET);
    for (const env of ['production', 'development']) {
      expect(() => parseEnv({ ...prod, NODE_ENV: env, OAUTH_STATE_SECRET: DEV_OAUTH_STATE_SECRET })).toThrow(/must not be the development secret/);
    }
  });
});

describe('[platform] RATE_LIMIT_SEED_EXEMPT', () => {
  const prod = { ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: 'postgresql://wb_service:x@127.0.0.1:5432/postgres', STORAGE_LOCAL_DIR: '/var/data/storage', STORAGE_TOKEN_SECRET: 't'.repeat(32), SECRETS_KEK: 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek' };
  test('RATE_LIMIT_SEED_EXEMPT is refused in production', () => {
    expect(() => parseEnv({ ...prod })).not.toThrow();
    expect(() => parseEnv({ ...prod, RATE_LIMIT_SEED_EXEMPT: '1' })).toThrow(/RATE_LIMIT_SEED_EXEMPT[\s\S]*not allowed in production/);
  });
  test('RATE_LIMIT_SEED_EXEMPT parses in development', () => {
    expect(parseEnv({ ...valid, RATE_LIMIT_SEED_EXEMPT: '1' }).RATE_LIMIT_SEED_EXEMPT).toBe(true);
    expect(parseEnv({ ...valid }).RATE_LIMIT_SEED_EXEMPT).toBe(false);
  });
  test('RATE_LIMIT_SEED_EXEMPT needs an explicit development or test NODE_ENV', () => {
    const { NODE_ENV: _omit, ...unset } = prod;
    expect(() => parseEnv({ ...unset, RATE_LIMIT_SEED_EXEMPT: '1' })).toThrow(/RATE_LIMIT_SEED_EXEMPT/);
    expect(parseEnv({ ...valid, NODE_ENV: 'test', RATE_LIMIT_SEED_EXEMPT: 'true' }).RATE_LIMIT_SEED_EXEMPT).toBe(true);
  });
  test('only 1 and true enable RATE_LIMIT_SEED_EXEMPT', () => {
    for (const v of ['0', 'false', 'TRUE', 'yes', '']) expect(parseEnv({ ...valid, RATE_LIMIT_SEED_EXEMPT: v }).RATE_LIMIT_SEED_EXEMPT).toBe(false);
  });
});

describe('[security] LISTEN_HOST: the address the server binds', () => {
  const prod = { ...valid, ...publicUrls, NODE_ENV: 'production', DATABASE_URL_DDL: 'postgresql://wb_service:x@127.0.0.1:5432/postgres', STORAGE_LOCAL_DIR: '/var/data/storage', STORAGE_TOKEN_SECRET: 't'.repeat(32), SECRETS_KEK: 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek' };
  test('unset in development or test it is 127.0.0.1: a local server answers this machine only', () => {
    expect(parseEnv({ ...valid }).LISTEN_HOST).toBe('127.0.0.1');
    expect(parseEnv({ ...valid, NODE_ENV: 'test' }).LISTEN_HOST).toBe('127.0.0.1');
    expect(parseEnv({ ...valid, LISTEN_HOST: '' }).LISTEN_HOST).toBe('127.0.0.1'); // empty counts as unset
  });
  test('unset in production it stays unset: the server binds every address, as it always has', () => {
    expect(parseEnv({ ...prod }).LISTEN_HOST).toBeUndefined();
  });
  test('a server that never set NODE_ENV keeps every address (the schema calls it development, but it may be a real deployment)', () => {
    const { NODE_ENV: _omit, ...unset } = prod; // parses only because SECRETS_KEK is set
    expect(parseEnv(unset).NODE_ENV).toBe('development');
    expect(parseEnv(unset).LISTEN_HOST).toBeUndefined();
  });
  test('an explicit value wins in every environment', () => {
    expect(parseEnv({ ...valid, LISTEN_HOST: '0.0.0.0' }).LISTEN_HOST).toBe('0.0.0.0');
    expect(parseEnv({ ...valid, LISTEN_HOST: '::' }).LISTEN_HOST).toBe('::');
    expect(parseEnv({ ...prod, LISTEN_HOST: '127.0.0.1' }).LISTEN_HOST).toBe('127.0.0.1');
    expect(parseEnv({ ...prod, LISTEN_HOST: '::1' }).LISTEN_HOST).toBe('::1');
    expect(parseEnv({ ...prod, LISTEN_HOST: '10.0.0.5' }).LISTEN_HOST).toBe('10.0.0.5');
  });
  test('only an IP address is accepted: a name could resolve to another address than the one meant', () => {
    for (const bad of ['localhost', 'all', '*', '127.0.0.1:3003', '256.0.0.1', 'http://127.0.0.1', ' 127.0.0.1', '[::1]']) {
      expect(() => parseEnv({ ...valid, LISTEN_HOST: bad })).toThrow(/LISTEN_HOST/);
      expect(() => parseEnv({ ...prod, LISTEN_HOST: bad })).toThrow(/LISTEN_HOST/);
    }
  });
});

describe('[platform] WORKSPACE_OWNER_DELETE_RETENTION (SP-CB-07)', () => {
  test('unset = no automatic purge; a duration is parsed to seconds', () => {
    expect(parseEnv({ ...valid }).WORKSPACE_OWNER_DELETE_RETENTION).toBeUndefined();
    expect(parseEnv({ ...valid, WORKSPACE_OWNER_DELETE_RETENTION: '30d' }).WORKSPACE_OWNER_DELETE_RETENTION).toBe(30 * 86_400);
  });
  test('zero, garbage and anything over ten years are refused at startup (the SQL interval would overflow)', () => {
    for (const v of ['0', 'soon', '-5', '3651d', '999999999999']) expect(() => parseEnv({ ...valid, WORKSPACE_OWNER_DELETE_RETENTION: v })).toThrow(/WORKSPACE_OWNER_DELETE_RETENTION/);
  });
});
