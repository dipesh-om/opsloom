import { Pool, type PoolClient } from 'pg';
import { DdlPool, type PoolClientLike, type PoolLike } from '../../src/db/ddl-pool';

/** Test seams over N's `DdlPool` sessions (A's `ddl_online` suite); all optional, `{}` = none. */
export interface DdlHooks {
  /** After the session settings (`set role`, `lock_timeout`, `statement_timeout`, idle timeout), before the role assertion (a test can `reset role` here). */
  afterCheckout?(client: PoolClient): Promise<void>;
  /** After the role assertion passed, immediately before a statement runs (every non-control, non-setting statement of the session). */
  beforeStatement?(stmt: string, client: PoolClient): Promise<void>;
  /** After `reset all; reset role`, before the client goes back to the pool (a test asserts nothing leaked). */
  afterRelease?(client: PoolClient): Promise<void>;
}

const SETTING_RE = /^\s*(set |reset |rollback|begin|commit|start transaction|savepoint|release)/i;
const ROLE_ASSERT_RE = /^select current_user = 'wb_ddl'/;

/**
 * N's real `DdlPool` on a real session-mode `pg.Pool` (`DATABASE_URL_DDL`), with hooks around each checkout, for
 * `createTestApp({ providers: [{ provide: DdlPool, useValue: hooked.pool }] })`. Same statements as production; the
 * wrapper only observes the order (settings → assertion → statement → reset).
 */
export class HookedDdlPool {
  hooks: DdlHooks = {};
  readonly pool: DdlPool;

  constructor() {
    const real = new Pool({
      connectionString: process.env.DATABASE_URL_DDL,
      max: 4,
      application_name: 'wb-server-ddl',
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
    });
    real.on('error', () => undefined);
    const like: PoolLike = {
      connect: async () => this.#wrap(await real.connect()),
      end: () => real.end(),
    };
    this.pool = new DdlPool({ DATABASE_URL_DDL: process.env.DATABASE_URL_DDL }, { pool: like });
  }

  #wrap(client: PoolClient): PoolClientLike {
    let settings = 0;
    return {
      release: (destroy) => client.release(destroy),
      query: async (text, params) => {
        if (/^set role /i.test(text)) settings = 0;
        if (!SETTING_RE.test(text) && !ROLE_ASSERT_RE.test(text) && !/^select current_user = 'wb_ddl' or/.test(text)) {
          await this.hooks.beforeStatement?.(text, client);
        }
        const res = await client.query(text, params);
        if (/^set /i.test(text) && ++settings === 4) await this.hooks.afterCheckout?.(client);
        if (/^reset role/i.test(text)) await this.hooks.afterRelease?.(client);
        return res as never;
      },
    };
  }
}
