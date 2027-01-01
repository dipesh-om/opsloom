import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { PG_POOL } from '../../db/db.service';
import type { CommitLsnPort } from './commit-lsn.port';

/**
 * Fallback `COMMIT_LSN` until N's `DbService.lastCommitLsn()` is usable from jobs (see commit-lsn.port.ts): a
 * read-only `select pg_current_wal_lsn()` in a separate statement AFTER the caller's transaction committed, so it is
 * at or past that commit's LSN (conservative: a busy primary may have moved on, which only delays the replay check).
 */
@Injectable()
export class PrimaryCommitLsn implements CommitLsnPort {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async lastCommitLsn(): Promise<string | null> {
    const { rows } = await this.pool.query<{ lsn: string }>('select pg_current_wal_lsn()::text lsn');
    return rows[0]?.lsn ?? null;
  }
}
