import { createServer } from 'node:net';
import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Kysely, PostgresDialect } from 'kysely';
import type { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { PG_POOL } from '../../src/db/db.service';
import { configureApp } from '../../src/setup';
import { RATE_LIMIT_CONFIG, type RateLimitConfig, USER_RATE_LIMIT_CONFIG } from '../../src/modules/ratelimit/ratelimit.service';
import { closeAdminSql, DB_KYSELY, warmUpPool } from './db';
import { bindHttp } from './http';
import { bindJobsApp } from './jobs';
import { bindReplicaApp } from './replica';

export type SuperTestAgent = ReturnType<typeof request>;

export interface TestApp {
  app: INestApplication;
  http: SuperTestAgent;
  close(): Promise<void>;
}

export interface CreateTestAppOptions {
  /** Start the queue pollers (JobsModule, N). Default false. */
  workers?: boolean;
  /**
   * Providers overridden in the testing module (e.g. `ROW_ACCESS` → FakeRowAccess, `JOBS_CONFIG`); each is also added to
   * the root testing module, so a token nobody provides yet (e.g. a test `@QueueConsumer` handler) is registered too.
   */
  providers?: { provide: unknown; useValue: unknown }[];
  /**
   * (N, Task 12a) Per-test environment for this app only, e.g. `{ DATABASE_URL_READ: '' }` to force "no replica"
   * regardless of `apps/server/.env.test`. Applied to `process.env` only while the testing module compiles — every
   * eager provider (`ENV`, `PG_POOL`, `ReplicaRouter`, …) reads it then — and restored right after, before `app.init()`.
   */
  env?: Record<string, string | undefined>;
  /** Extra modules booted next to AppModule (e.g. a fixture controller exercising decorators end to end). */
  imports?: (Type | DynamicModule)[];
}

/**
 * Applies `env` to `process.env`, returning a function that restores the previous values. Exported so int-specs that
 * build their own `Test.createTestingModule` (a test-only controller, like `idempotency.int-spec.ts`'s pattern) can
 * force an env var for just that module's compile, the same way `createTestApp({ env })` does.
 */
export function applyEnvOverrides(env: Record<string, string | undefined> | undefined): () => void {
  if (!env) return () => undefined;
  const prev = new Map<string, string | undefined>(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/**
 * A loopback port the OS gave this process, HELD (the probe server stays listening) until `release()`. The local storage backend's
 * signed URLs need the port before the app is built, and building takes seconds: a probe closed at once (pick, close, bind later)
 * lets another job on the shared CI box take the port meanwhile (`listen EADDRINUSE`). Releasing right before the bind leaves
 * milliseconds, and the wb-ci stack range is excluded from ephemeral ports, so no stack can take it.
 */
function reservePort(): Promise<{ port: number; release: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      let released: Promise<void> | undefined;
      resolve({ port, release: () => (released ??= new Promise<void>((done) => srv.close(() => done()))) });
    });
  });
}

/**
 * The general per-user (300 a minute) and per-workspace (600) budgets, raised for specs: a whole file runs as one or two seed users, so on a fast
 * machine it went over them and failed with a 429. The guard still runs, and the API-key, route and feature limits keep their real values. A spec about
 * these two budgets passes its own numbers (`providers`) or builds its own app (rate_limit, platform_limits).
 */
const ROOMY_BUDGET: RateLimitConfig = { capacity: 100_000, refillPerMinute: 100_000 };

/** Boots the full AppModule with the same bootstrap as `main.ts` (body limit, CORS, filter, request id, logger). */
export async function createTestApp(opts: CreateTestAppOptions = {}): Promise<TestApp> {
  process.env.LOG_LEVEL ??= 'silent';
  // (N) JobsModule reads WORKER_MODE; tests start pollers only when asked.
  process.env.WORKER_MODE = opts.workers ? 'all' : 'api';

  const builder = Test.createTestingModule({
    imports: [AppModule, ...(opts.imports ?? [])],
    providers: [
      {
        provide: DB_KYSELY,
        inject: [PG_POOL],
        // Shares DbService's pool; the pool is ended by DbModule on shutdown, so this Kysely is never destroyed.
        useFactory: (pool: Pool) => new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) }),
      },
      ...(opts.providers ?? []).map((p) => ({ provide: p.provide as never, useValue: p.useValue })),
    ],
  });
  // Before the spec's own providers, which win.
  for (const token of [USER_RATE_LIMIT_CONFIG, RATE_LIMIT_CONFIG]) builder.overrideProvider(token).useValue(ROOMY_BUDGET);
  for (const p of opts.providers ?? []) builder.overrideProvider(p.provide as never).useValue(p.useValue);
  // Local storage backend (the default): the app listens on a real loopback port and STORAGE_PUBLIC_URL points at it, so
  // signed upload/download URLs work from the test process and from the server's own fetches (csv-source).
  const localStorage = (opts.env?.STORAGE_BACKEND ?? process.env.STORAGE_BACKEND ?? 'local') !== 'gcs';
  const reservation = localStorage ? await reservePort() : null;
  const port = reservation?.port ?? 0;
  const restoreEnv = applyEnvOverrides({ ...(localStorage ? { STORAGE_PUBLIC_URL: `http://127.0.0.1:${port}` } : {}), ...opts.env });
  let moduleRef: Awaited<ReturnType<typeof builder.compile>>;
  try {
    moduleRef = await builder.compile();
  } catch (err) {
    await reservation?.release();
    throw err;
  } finally {
    restoreEnv();
  }
  const app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  try {
    await warmUpPool(moduleRef.get<Pool>(PG_POOL));
    configureApp(app);
    await app.init();
  } catch (err) {
    await reservation?.release();
    throw err;
  }
  if (reservation) {
    await reservation.release(); // the last moment before the bind
    await app.listen(port, '127.0.0.1');
  }

  const http = request(app.getHttpServer());
  bindHttp(http);
  bindJobsApp(app);
  bindReplicaApp(app);
  return {
    app,
    http,
    async close() {
      bindHttp(null);
      bindJobsApp(null);
      bindReplicaApp(null);
      // (N) JobsRunner stops its pollers and waits for in-flight handlers before the pool ends
      await app.close();
      await closeAdminSql();
    },
  };
}
