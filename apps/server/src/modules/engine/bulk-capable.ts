import { formDefinitionSchema, perRowFields } from '@wb/forms/logic';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { invalidDefinition } from './graph-check';

/**
 * A bulk-capable transition fills its form once for many rows, so the form may not hold a per-row field (`perRowFields`).
 * `versionId` is the form version that applies: the one a publish pins, else (a draft being edited) the form's newest.
 * Throws 422 `invalid_definition` at `bulkCapable` naming the fields; a form with no readable definition is left to the
 * rest of the graph check.
 */
export async function assertBulkCapableForm(tx: Transaction<DB>, ws: string, transitionKey: string, formId: string, versionId: string | null): Promise<void> {
  const q = tx.selectFrom('form_versions').select('definition').where('workspace_id', '=', ws);
  const row = await (versionId ? q.where('id', '=', versionId) : q.where('form_id', '=', formId).orderBy('version', 'desc').limit(1)).executeTakeFirst();
  const parsed = formDefinitionSchema.safeParse(row?.definition);
  if (!parsed.success) return;
  const fields = perRowFields(parsed.data);
  if (fields.length === 0) return;
  throw invalidDefinition([
    {
      level: 'error',
      code: 'bulk_capable_per_row_field',
      message: `Transition '${transitionKey}' cannot be bulk-capable: its form has per-row fields (${fields.join(', ')})`,
      path: 'bulkCapable',
    },
  ]);
}
