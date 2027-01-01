import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/setup';
import { applyEnvOverrides } from './app';

/**
 * The Better Auth server `tokenFor` signs in against (spec 9.10 / A5): one real API instance listening on a free
 * loopback port, started on first use in a test file and shared by that file's calls. Jest gives each file its own
 * module registry and globals, so every file that calls `tokenFor` starts its own; the socket is unref'd so it never
 * keeps the jest process alive, and a test file may call `closeAuthServer()` in `afterAll` to release it early.
 *
 * It needs the identity settings in the test env (`apps/server/.env.test.local`): `BETTER_AUTH_SECRET`, `AUTH_DB_URL` (SMTP is
 * optional: without it the server runs with no mail) (so every app under test verifies Better Auth tokens against the
 * same JWKS). The signing key is made here when the table is empty, as provisioning (`IDENTITY_KEY_INIT`) does.
 */
const KEY = Symbol.for('wb.test.authServer');
type Holder = { [KEY]?: Promise<{ url: string; app: INestApplication }> };

export function authServerUrl(): Promise<string> {
  const g = globalThis as Holder;
  g[KEY] ??= start().catch((e) => {
    g[KEY] = undefined; // a failed start is not cached
    throw e;
  });
  return g[KEY].then((s) => s.url);
}

async function start(): Promise<{ url: string; app: INestApplication }> {
  const missing = ['BETTER_AUTH_SECRET', 'AUTH_DB_URL'].filter((n) => !process.env[n]);
  if (missing.length) {
    throw new Error(`tokenFor starts a Better Auth server and needs ${missing.join(', ')} in apps/server/.env.test.local (see .env.example, Identity), or set TEST_AUTH_URL to a running API`);
  }
  const platform = (process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003').replace(/\/+$/, '');
  // not createTestApp: that rebinds the shared supertest agent and job/replica handles to the new app, which would
  // send the calling spec's own requests here instead of to its app (and its spies)
  process.env.LOG_LEVEL ??= 'silent';
  const restoreEnv = applyEnvOverrides({
    MAIL_FROM: process.env.MAIL_FROM ?? 'no-reply@acme.example.com',
    SMTP_ALLOW_PLAINTEXT: 'true',
    AUTH_JWT_ISSUER: process.env.AUTH_JWT_ISSUER ?? `${platform}/v1/auth`,
    WORKER_MODE: 'api',
  });
  let moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>;
  try {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  } finally {
    restoreEnv();
  }
  const app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  configureApp(app);
  try {
    await app.init();
    await initIdentityKey(app.get(IdentityService).config!);
    await app.listen(0, '127.0.0.1');
  } catch (e) {
    await app.close().catch(() => undefined);
    throw e;
  }
  app.getHttpServer().unref();
  const url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  return { url, app };
}

export async function closeAuthServer(): Promise<void> {
  const g = globalThis as Holder;
  const s = g[KEY];
  g[KEY] = undefined;
  if (s) await (await s).app.close();
}
