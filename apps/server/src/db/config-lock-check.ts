import { ConfigModeEnum } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../common/errors';
import type { DB } from './schema.generated';

/** The refusal of a configuration write in a locked workspace. */
export const configLockedError = (): PlatformError => new PlatformError('forbidden', 'This workspace is managed from git: changes go through a reviewed deploy', { reason: 'config_locked' });

type LockRow = { mode: string; open: boolean } | undefined;

const readLock = async (tx: Transaction<DB>, ws: string): Promise<LockRow> =>
  (await sql<{ mode: string; open: boolean }>`select config_mode as mode, (config_unlocked_until is not null and config_unlocked_until > now()) as open from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0];

/**
 * Refuses (`config_locked`) unless configuration may be written now: the workspace is open, or locked with an unlock window running. Fails closed: a missing workspace row
 * or an unknown mode refuses. Takes the workspace's config advisory lock SHARED first, so a write in flight blocks `lock`/`unlock` (which take it exclusively) until it
 * commits, and a write that starts after `lock` committed sees it: the check and the write are one atomic step. Call it inside the write transaction.
 * `read` is for a transaction whose role cannot see `workspaces` (the DDL session): the state is read on another connection AFTER the lock is held, which is as good, since
 * nothing can change the mode while the shared lock is held.
 */
export async function assertConfigWritable(tx: Transaction<DB>, workspaceId: string, read: () => Promise<LockRow> = () => readLock(tx, workspaceId)): Promise<void> {
  await sql`select pg_advisory_xact_lock_shared(hashtext(${`wb.config:${workspaceId}`}))`.execute(tx);
  const row = await read();
  if (!row) throw configLockedError();
  const mode = ConfigModeEnum.safeParse(row.mode);
  if (!mode.success) throw configLockedError();
  if (mode.data === 'locked' && !row.open) throw configLockedError();
}

export { readLock as readConfigLock };
