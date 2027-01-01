// Track L Task 6 (R24, R26): pinning helpers consumed in-process by D, O and E (02 §3 FunctionsModule).
import { FUNCTION_LIMITS, isAssignable, type FunctionContext, type FunctionRef, type Problem, type TypeSchema } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { bindingsSchema, type BindingsSchemaOpts } from './bindings-schema';

/** `bindingsSchema`'s options (02 §3, Task 9); canonical home `./bindings-schema.ts`, re-exported here since this
 * file's `checkFunctionRef`/`FunctionsService.checkRef` named the type in their own signature before Task 9 landed. */
export type { BindingsSchemaOpts };

/** The output contract every `context: 'check'` function must satisfy (Task 6). */
export const CHECK_OUTPUT_SCHEMA: TypeSchema = Object.freeze({
  type: 'object',
  'x-wb-type': 'object',
  properties: {
    ok: { type: 'boolean', 'x-wb-type': 'boolean' },
    message: { type: ['string', 'null'], 'x-wb-type': 'text' },
    severity: { type: 'string', 'x-wb-type': 'select', 'x-wb-options': ['block', 'warn'] },
  },
  required: ['ok'],
}) as TypeSchema;

interface FunctionRow {
  id: string;
  workspace_id: string;
  published_version_id: string | null;
  archived_at: Date | null;
}

interface VersionRow {
  id: string;
  input_schema: unknown;
  output_schema: unknown;
}

/** Scoped to `workspaceId`: a ref to another workspace's function reads as missing even without RLS. */
async function loadFunction(tx: Transaction<DB>, functionId: string, workspaceId: string): Promise<FunctionRow | undefined> {
  return tx.selectFrom('functions').select(['id', 'workspace_id', 'published_version_id', 'archived_at']).where('id', '=', functionId).where('workspace_id', '=', workspaceId).executeTakeFirst();
}

/**
 * `FunctionsService.pin(tx, ref)` (02 §3): returns `ref` with `versionId` set to the function's current
 * `published_version_id`. No published version, or an archived function → `invalid_definition` (details
 * `{problems: [{path: 'function', message}]}`).
 */
export async function pinFunctionRef(tx: Transaction<DB>, ref: FunctionRef, workspaceId: string): Promise<FunctionRef> {
  const fn = await loadFunction(tx, ref.functionId, workspaceId);
  const message =
    !fn ? 'The function no longer exists' : fn.archived_at !== null ? 'The function is archived' : !fn.published_version_id ? 'The function has no published version' : null;
  if (message) throw new PlatformError('invalid_definition', message, { problems: [{ level: 'error', code: 'invalid_definition', path: 'function', message }] });
  return { ...ref, versionId: fn!.published_version_id };
}

/**
 * `FunctionsService.checkRef(tx, ref, use)` (02 §3): design-time problems for a `FunctionRef` used at `use.where`
 * (a path into the caller's own definition, echoed on every `Problem`). `binding_type` (Task 9): `ref.bindings`'s
 * `bindingsSchema` (against `use.bindingsSource ?? {}`) not assignable to the version's `inputSchema`. Table keys in
 * the bindings resolve in the FUNCTION's workspace (`functions.workspace_id`, Q6, 2026-09-29: `checkRef` keeps its
 * frozen `(tx, ref, use)` signature and the function row already names the workspace); when a bound table can't be
 * resolved (e.g. a stale/placeholder table key), `bindingsSchema` throws and that is itself reported as a
 * `binding_type` problem (conservative: a binding set this function cannot check is
 * treated as a design-time defect, not silently passed -- see `03-interface-resolutions.md` Track L notes).
 */
export async function checkFunctionRef(
  tx: Transaction<DB>,
  ref: FunctionRef,
  use: { context: FunctionContext; where: string; bindingsSource?: BindingsSchemaOpts; workspaceId: string },
): Promise<Problem[]> {
  const problems: Problem[] = [];
  const fn = await loadFunction(tx, ref.functionId, use.workspaceId);
  if (!fn) {
    problems.push({ level: 'error', code: 'function_unpublished', message: `${use.where}: the function no longer exists`, path: use.where });
    return problems;
  }
  if (fn.archived_at !== null) {
    problems.push({ level: 'error', code: 'function_archived', message: `${use.where}: the function is archived`, path: use.where });
  }
  if (!fn.published_version_id) {
    problems.push({ level: 'error', code: 'function_unpublished', message: `${use.where}: the function has never been published`, path: use.where });
  } else if (ref.versionId && ref.versionId !== fn.published_version_id) {
    problems.push({ level: 'warning', code: 'function_outdated', message: `${use.where}: pinned to a version older than the one published`, path: use.where });
  }

  const bindingCount = ref.bindings.filter((b) => b.kind === 'lookup' || b.kind === 'query').length;
  if (bindingCount > FUNCTION_LIMITS.maxQueryBindings) {
    problems.push({
      level: 'error',
      code: 'binding_limit',
      message: `${use.where}: more than ${FUNCTION_LIMITS.maxQueryBindings} lookup/query bindings`,
      path: use.where,
    });
  }

  const versionId = ref.versionId ?? fn.published_version_id;
  const version: VersionRow | undefined = versionId
    ? await tx.selectFrom('function_versions').select(['id', 'input_schema', 'output_schema']).where('id', '=', versionId).executeTakeFirst()
    : undefined;

  if (version) {
    try {
      const declared = await bindingsSchema(tx, fn.workspace_id, ref.bindings, use.bindingsSource ?? {});
      const { ok } = isAssignable(declared, version.input_schema as TypeSchema);
      if (!ok) {
        problems.push({
          level: 'error',
          code: 'binding_type',
          message: `${use.where}: the bindings are not assignable to the function's input schema`,
          path: use.where,
        });
      }
    } catch (err) {
      // A bound table couldn't be resolved (the key doesn't exist in the workspace) -- conservative: report
      // it as a binding_type problem rather than silently passing (see this function's doc comment).
      const detail = err instanceof Error ? err.message : String(err);
      problems.push({
        level: 'error',
        code: 'binding_type',
        message: `${use.where}: the bindings could not be checked against the function's input schema (${detail})`,
        path: use.where,
      });
    }

    if (use.context === 'check') {
      const outputSchema = version.output_schema as TypeSchema;
      const { ok } = isAssignable(outputSchema, CHECK_OUTPUT_SCHEMA);
      if (!ok) {
        problems.push({
          level: 'error',
          code: 'output_contract',
          message: `${use.where}: output is not assignable to {ok, message?, severity?}`,
          path: use.where,
        });
      }
    }
  }

  return problems;
}
