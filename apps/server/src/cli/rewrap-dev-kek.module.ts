import { Inject, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { kekProviderFromEnv } from '../common/secrets/secrets.module';
import { KEK_PROVIDER } from '../common/secrets/kek-provider';
import { KEY_STORE } from '../common/secrets/key-store';
import { PgKeyStore } from '../common/secrets/pg-key-store';
import { ENV, EnvModule, type Env } from '../config/env';
import { DbService, PG_POOL } from '../db/db.service';
import { DdlPool } from '../db/ddl-pool';

@Injectable()
class PoolCloser implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * The CLI's own tiny module graph. It deliberately does NOT import AppModule, DbModule, SecretsModule, HealthModule or the
 * jobs modules: those start queue workers (BullmqRunner), the OutboxRelay, SystemSchedulers, the replica router, the
 * metadata LISTEN connection and SecretsRewrapConsumer against the restored database. `DbService` is built from one
 * small pool; `withWorker` never touches the DDL pool, so a placeholder stands in for it (any use throws). Nothing here
 * has a bootstrap hook that connects or schedules anything.
 */
@Module({
  imports: [EnvModule],
  providers: [
    { provide: PG_POOL, inject: [ENV], useFactory: (env: Env): Pool => new Pool({ connectionString: env.DATABASE_URL, application_name: 'wb-rewrap-dev-kek', max: 2, connectionTimeoutMillis: 10_000 }) },
    { provide: DdlPool, useValue: {} as DdlPool },
    DbService,
    { provide: KEK_PROVIDER, inject: [ENV], useFactory: kekProviderFromEnv },
    { provide: KEY_STORE, useClass: PgKeyStore },
    PoolCloser,
  ],
})
export class RewrapCliModule {}
