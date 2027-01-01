import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/**
 * The first lock of every workspace-group helper (roles, attributes, settings): the workspace row, `for no key update` (it conflicts with
 * another such lock and with `for update`, but not with the key-share locks the foreign keys of child rows take, so a role or attribute edit
 * does not stall unrelated inserts). Taken BEFORE anything is read. Global lock order for a composed transaction:
 * workspace row -> roles / attributes rows (by key) -> data_tables -> modules -> workflow_versions -> workflows -> transitions -> reports.
 */
export async function lockWorkspaceRow(tx: Transaction<DB>, workspaceId: string): Promise<void> {
  await sql`select id from public.workspaces where id = ${workspaceId}::uuid for no key update`.execute(tx);
}
