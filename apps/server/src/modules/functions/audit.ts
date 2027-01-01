// Track L Task 8 (docs/reference/features/functions.md; 02 §3 FunctionsModule; R25):
// the `function_results` audit log. Append-only (0002_forms_functions.sql grants `select, insert` only — no update,
// no delete), one row per `invoke()` call that isn't opted out (`audit: false`) or, for `POST /v1/workspaces/:ws/functions/run`,
// run with fixtures. Written in its own transaction: never the transaction bindings were resolved in, and never
// wrapped around the sandbox call in between (Rev 7 H1 spirit — see `invoke.ts`).
import type { FunctionContext } from '@wb/types';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../common/canonical-json';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';

export interface AuditEntry {
  functionVersionId: string;
  /** The merged `{...input, ...bindingValues}` the function actually ran with. */
  input: unknown;
  /** `undefined` (not `null`) means "no output to record" (a function failure) -> a `null` column, not a JSON `null`. */
  output: unknown;
  runId?: string | null;
  rowRef?: { tableId: string; rowId: string } | null;
  context: FunctionContext;
}

/** `inputs_hash` (02 §3 `invoke`): sha256 hex of the canonical (sorted-keys) JSON of the function's actual input. Append-only audit value, never compared. */
export const inputsHash = (input: unknown): string => createHash('sha256').update(canonicalJson(input)).digest('hex');

/**
 * One `function_results` row. `actor_id` is `null` for a non-user actor (`workflow`/`inflow`/`system`; 02 §4:
 * `Actor.kind !== 'user'` always has `userId: null`).
 */
export async function writeAudit(db: DbService, ctx: TenantContext, entry: AuditEntry): Promise<void> {
  await db.withTenant(ctx, (tx) =>
    tx
      .insertInto('function_results')
      .values({
        workspace_id: ctx.workspaceId,
        function_version_id: entry.functionVersionId,
        inputs_hash: inputsHash(entry.input),
        output: entry.output === undefined ? null : JSON.stringify(entry.output),
        actor_id: ctx.actor.kind === 'user' ? ctx.actor.userId : null,
        run_id: entry.runId ?? null,
        row_ref: entry.rowRef ? JSON.stringify(entry.rowRef) : null,
        context: entry.context,
      })
      .execute(),
  );
}
