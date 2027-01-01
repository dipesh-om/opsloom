import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { lockWorkflowAdvisory } from '../../common/workflow-advisory-lock';
import type { DB } from '../../db/schema.generated';

type Tx = Transaction<DB>;

/** How often the helper starts over when a draft appeared while it waited for the `workflows` rows. */
const MAX_ATTEMPTS = 3;

/**
 * The single lock order for the rows of a workflow (LIM-UNPUBLISH spec §6.1), for every writer that locks more than one of them:
 *
 *  0. the workflow's advisory lock (`lockWorkflowAdvisory`, common/workflow-advisory-lock.ts), taken before any row of the workflow tier (see below);
 *  1. the draft version row, if the workflow has one;
 *  2. the other version rows, ascending id;
 *  3. the `workflows` row.
 *
 * With several workflows: ascending workflow id, each in that order, all version rows first, then all `workflows` rows. One statement does
 * the versions (`order by workflow_id, draft first, id`; a locking select takes its locks in the order it returns the rows), a second the
 * `workflows` rows by id.
 *
 * Modes: `write` is the exclusive advisory lock, `for no key update` on the versions and `for update` on the `workflows` rows; `share` (a rename
 * dry run, an unpublish preview) is the SHARED advisory lock (`pg_advisory_xact_lock_shared`: two dry runs do not block each other, a writer and a dry
 * run still exclude each other) and `for share` on both. A version row is never locked `for update`: it would conflict with the `key share` a run insert takes on its version through the
 * foreign key, and a start would then wait on a lock held by a writer that waits for the `workflows` row the start holds. Publish keeps `for
 * update` on the draft (a draft has no run) and does not use this helper.
 *
 * Why the draft is first: publish holds the draft, then the `workflows` row, then wants the previous version. A locker that takes versions by
 * id alone can hold that previous version (low id) and wait for the draft: a deadlock. With the draft first the second of two writers blocks
 * on the draft while it holds nothing the first needs.
 *
 * The advisory lock (step 0) closes the no-draft window: with only a published P, a helper H holds P and waits for the `workflows` row held by a
 * createDraft C; C commits a draft D; the publish of D takes D and then the `workflows` row before H wakes, and wants P: a cycle with H. Every
 * lifecycle writer (createDraft, rollbackTo, config-apply draft, publish, this helper, and the access helpers that take a version before the
 * `workflows` row) takes `pg_advisory_xact_lock(hashtextextended('wf:' || workflow id, 0))` first, so two of them never interleave their row
 * locks of one workflow; the row order below then only has to hold within one holder. Several workflows: ascending id.
 *
 * No draft yet: when none exists the first tier is empty, and a `createDraft` that commits while this waits for the `workflows` row leaves a
 * draft it never locked. So the drafts are read again after the `workflows` lock; if one appeared that is not held, the attempt is rolled back
 * to a savepoint (which releases the locks taken since) and repeated from tier 1. After {@link MAX_ATTEMPTS} attempts: `409 conflict`, reason
 * `lock_contention`, a retryable refusal that has written nothing. Returns the number of attempts used (0 when there was nothing to lock).
 */
export async function lockWorkflowVersions(tx: Tx, ws: string, workflowIds: string[], mode: 'write' | 'share'): Promise<{ attempts: number }> {
  const ids = [...new Set(workflowIds)].sort();
  if (ids.length === 0) return { attempts: 0 };
  await lockWorkflowAdvisory(tx, ids, mode);
  const versionLock = sql.raw(mode === 'write' ? 'for no key update' : 'for share');
  const workflowLock = sql.raw(mode === 'write' ? 'for update' : 'for share');
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await sql`savepoint wb_version_locks`.execute(tx);
    const versions = (
      await sql<{ id: string; draft: boolean }>`
        select id, (status = 'draft') as draft from public.workflow_versions
        where workspace_id = ${ws}::uuid and workflow_id = any(${sql.val(ids)}::uuid[])
        order by workflow_id, (status = 'draft') desc, id ${versionLock}`.execute(tx)
    ).rows;
    await sql`select id from public.workflows where workspace_id = ${ws}::uuid and id = any(${sql.val(ids)}::uuid[]) order by id ${workflowLock}`.execute(tx);
    // a createDraft or rollbackTo needs the `workflows` row, which is held now: no draft can appear after this read
    const held = new Set(versions.filter((v) => v.draft).map((v) => v.id));
    const drafts = (
      await sql<{ id: string }>`select id from public.workflow_versions where workspace_id = ${ws}::uuid and workflow_id = any(${sql.val(ids)}::uuid[]) and status = 'draft'`.execute(tx)
    ).rows;
    const missed = drafts.some((d) => !held.has(d.id));
    if (!missed) {
      await sql`release savepoint wb_version_locks`.execute(tx);
      return { attempts: attempt };
    }
    await sql`rollback to savepoint wb_version_locks`.execute(tx);
    await sql`release savepoint wb_version_locks`.execute(tx);
  }
  throw new PlatformError('conflict', 'The workflow changed while it was being locked; try again', { reason: 'lock_contention' });
}
