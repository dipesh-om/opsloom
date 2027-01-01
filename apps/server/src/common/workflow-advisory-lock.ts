import { sql, type Transaction } from 'kysely';
import type { DB } from '../db/schema.generated';

/**
 * The per-workflow transaction advisory lock, FIRST in the workflow tier of the global lock order (before any `workflow_versions` or `workflows` row of
 * that workflow; LIM-UNPUBLISH spec §6.1, docs/reference/features/access.md). The key is `hashtextextended('wf:' || workflow id, 0)`: the `wf:` prefix keeps it apart
 * from the per-table DDL key (the bare table id), `ddl_swap:<ws>` and `report:<id>`. Objects are taken in ascending id; calling it again for ids already
 * held is a no-op (re-entrant in one transaction), but taking a NEW id while holding others of a higher id breaks the order: a caller that learns more
 * workflows later must restart or refuse. `mode`: `write` (default) is `pg_advisory_xact_lock`, exclusive: every lifecycle writer. `share` is
 * `pg_advisory_xact_lock_shared` for a read-only dry run (rename dry run, unpublish preview): two shared holders do not block each other, while a shared
 * holder and an exclusive one exclude each other either way, so a dry run still waits for a writer in flight and a writer waits for the dry run. A shared
 * holder never asks for the exclusive lock of the same key in its transaction (that would be an upgrade, which can deadlock two sharers). Cheap and uncontended unless two lifecycle writers touch the same workflow, which is when it must serialise them.
 * A leaf module (no engine import) so the access and engine modules can both take it without an import cycle.
 */
export async function lockWorkflowAdvisory(tx: Transaction<DB>, workflowIds: string[], mode: 'write' | 'share' = 'write'): Promise<void> {
  for (const id of [...new Set(workflowIds.map((i) => i.toLowerCase()))].sort()) {
    const key = 'wf:' + id;
    if (mode === 'share') await sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`.execute(tx);
    else await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);
  }
}
