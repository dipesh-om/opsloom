import { Global, Inject, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { Pool, type PoolConfig } from 'pg';
import { ENV, type Env } from '../config/env';
import { ReportPool } from '../modules/reports/report-pool';
import { DbService, PG_POOL } from './db.service';
import { DdlPool } from './ddl-pool';
import { metadataCache } from './metadata-cache';
import { MetadataListener } from './metadata-listener';
import { parseReplicaUrls, ReplicaRouter } from './replica-router';

/** An idle client dropped by the pooler/database (restart, reset) must not crash the process (shared by every pool). */
function attachPoolErrorLogging(pool: Pool, name: string): void {
  const logger = new Logger(name);
  pool.on('error', (err) => logger.warn(`idle client error: ${err.message}`));
  // pg-pool listens for errors only on idle clients. A checked-out client whose backend is killed between statements
  // (e.g. idle_in_transaction_session_timeout, Rev 7) emits 'error' with no listener, which would crash the process;
  // log it instead — the next query fails and the broken client is dropped on release.
  pool.on('connect', (client) => client.on('error', (err) => logger.warn(`client error: ${err.message}`)));
}

/** The main pool's options (exported for unit tests): sized by `DB_POOL_MAX` so job handlers cannot starve HTTP. */
export function mainPoolConfig(env: Pick<Env, 'DATABASE_URL' | 'DB_POOL_MAX'>): PoolConfig {
  return {
    connectionString: env.DATABASE_URL,
    application_name: 'wb-server',
    max: env.DB_POOL_MAX,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  };
}

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [ENV],
      useFactory: (env: Env): Pool => {
        const pool = new Pool(mainPoolConfig(env));
        attachPoolErrorLogging(pool, 'PgPool');
        return pool;
      },
    },
    // (Rev 7b F3) session-mode DDL pool on DATABASE_URL_DDL; refuses a missing or transaction-pooler URL at startup
    { provide: DdlPool, inject: [ENV], useFactory: (env: Env): DdlPool => new DdlPool(env) },
    // (Track AN Task 22) the 2-connection session-mode pool for report populate/refresh; same URL rules as DdlPool
    { provide: ReportPool, inject: [ENV], useFactory: (env: Env): ReportPool => new ReportPool(env) },
    // (Rev 6, decision X6, Task 12a) one pg.Pool per DATABASE_URL_READ entry; unset/empty = none configured (§8).
    // ReplicaRouter owns these pools' lifecycle (start() on bootstrap, close() on shutdown below).
    {
      provide: ReplicaRouter,
      inject: [ENV, PG_POOL],
      useFactory: (env: Env, primaryPool: Pool): ReplicaRouter<Pool> => {
        const replicas = parseReplicaUrls(env.DATABASE_URL_READ).map((url, i) => {
          const pool = new Pool({ connectionString: url, application_name: 'wb-server-replica', connectionTimeoutMillis: 5_000, idleTimeoutMillis: 30_000 });
          attachPoolErrorLogging(pool, 'PgPool.replica');
          return { id: `r${i}`, pool };
        });
        return new ReplicaRouter<Pool>({ replicas, primaryPool });
      },
    },
    {
      provide: MetadataListener,
      inject: [ENV],
      useFactory: (env: Env): MetadataListener => {
        // no session-mode URL = no way to LISTEN for other processes' commits: the cache stays off (fail closed)
        metadataCache.configure({ ttlMs: env.DATABASE_URL_DDL ? env.METADATA_CACHE_TTL_MS : 0 });
        return new MetadataListener(env.DATABASE_URL_DDL);
      },
    },
    DbService,
  ],
  exports: [DbService, PG_POOL, DdlPool, ReportPool, ReplicaRouter],
})
export class DbModule implements OnApplicationBootstrap, OnApplicationShutdown {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(DdlPool) private readonly ddl: DdlPool,
    private readonly replicaRouter: ReplicaRouter<Pool>,
    @Inject(ReportPool) private readonly reportPool: ReportPool,
    private readonly metadataListener: MetadataListener,
  ) {}

  onApplicationBootstrap(): void {
    this.replicaRouter.start();
    this.metadataListener.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.metadataListener.stop();
    await Promise.all([this.pool.end(), this.ddl.end(), this.reportPool.end(), this.replicaRouter.close()]);
  }
}
