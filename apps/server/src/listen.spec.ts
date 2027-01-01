import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { parseEnv } from './config/env';
import { listen } from './listen';

// The smallest environments that parse: a local stack (NODE_ENV=development) and a production server.
const development: Record<string, string | undefined> = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://wb_service:wb_service_local@127.0.0.1:55322/postgres',
  INTERNAL_TOKEN_SECRET: 'x'.repeat(32),
  OAUTH_STATE_SECRET: 'o'.repeat(32),
  BETTER_AUTH_SECRET: 's'.repeat(32),
  AUTH_DB_URL: 'postgresql://wb_auth:x@127.0.0.1:55322/postgres',
};
const production: Record<string, string | undefined> = {
  ...development,
  NODE_ENV: 'production',
  BUILDER_URL: 'https://builder.example.com',
  OPS_URL: 'https://ops.example.com',
  PLATFORM_PUBLIC_URL: 'https://api.example.com',
  ADMIN_URL: 'https://admin.example.com',
  DATABASE_URL_DDL: 'postgresql://wb_service:x@db.example.com:5432/postgres',
  STORAGE_LOCAL_DIR: '/var/lib/wb',
  STORAGE_TOKEN_SECRET: 't'.repeat(32),
  SECRETS_KEK: 'gcp-kms://projects/p/locations/example-region-1/keyRings/wb/cryptoKeys/secrets-kek',
};

/** This machine's address on the network (what another device would dial), when it has one. */
const networkAddress = Object.values(networkInterfaces())
  .flat()
  .find((a) => a !== undefined && !a.internal && a.family === 'IPv4')?.address;

const answers = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(3_000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });

describe('[security] the address the server listens on (LISTEN_HOST)', () => {
  let app: INestApplication;
  /** Starts an empty Nest app the way `main.ts` does, on a free port, with the listen address this environment parses to. */
  const start = async (raw: Record<string, string | undefined>): Promise<AddressInfo> => {
    app = (await Test.createTestingModule({}).compile()).createNestApplication();
    await listen(app, { LISTEN_HOST: parseEnv(raw).LISTEN_HOST, PORT: 0 });
    return app.getHttpServer().address() as AddressInfo;
  };
  afterEach(() => app?.close());

  test('a development server is bound to 127.0.0.1: it answers there and refuses the network address', async () => {
    const bound = await start(development);
    expect(bound.address).toBe('127.0.0.1');
    expect(await answers('127.0.0.1', bound.port)).toBe(true);
    if (networkAddress) expect(await answers(networkAddress, bound.port)).toBe(false);
  });

  test('a production server is bound to every address, as before the setting existed', async () => {
    const bound = await start(production);
    expect(['::', '0.0.0.0']).toContain(bound.address); // `::` takes IPv4 too; 0.0.0.0 on a machine without IPv6
    expect(await answers('127.0.0.1', bound.port)).toBe(true);
    if (networkAddress) expect(await answers(networkAddress, bound.port)).toBe(true);
  });

  test('LISTEN_HOST wins in both directions: production on loopback, development on every IPv4 address', async () => {
    expect((await start({ ...production, LISTEN_HOST: '127.0.0.1' })).address).toBe('127.0.0.1');
    await app.close();
    expect((await start({ ...development, LISTEN_HOST: '0.0.0.0' })).address).toBe('0.0.0.0');
  });
});
