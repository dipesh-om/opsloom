// Track L Task 8 (docs/reference/features/functions.md; 02 §3 FunctionsModule; R24,
// R25): `FunctionsService.invoke` for D's pipeline stages (3/4b/6), O's form functions and E's Inflow mapping
// transforms — there is no separate `runPinned` — plus `unwrapResult`. `POST /v1/workspaces/:ws/functions/run`
// (`bindings.controller.ts`) shares the version-load/execute/audit pieces but not `invoke` itself: the endpoint's
// fixtures logic (bindings named in `fixtures` use the fixture value instead of being resolved) has no equivalent in
// `InvokeOptions` (02 §5 `functions.ts` freezes no `fixtures` field there).
import { executeFunction } from '@wb/functions';
import type { FunctionContext, FunctionRef, RunFunctionResult } from '@wb/types';
import { notFound, PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { writeAudit } from './audit';
import { functionAuditSuppressed } from './audit-scope';
import type { BindingEnv, BindingResolver } from './binding-resolver';
import { toFunctionVersion } from './dto';
import { pinFunctionRef } from './pinning';
import type { FunctionPool } from './pool';

/** 02 §3 FunctionsModule "In-process (L)". */
export interface InvokeOptions {
  context: FunctionContext;
  input?: Record<string, unknown>;
  env: BindingEnv;
  runId?: string;
  rowRef?: { tableId: string; rowId: string };
  /** Default `true`: writes one `function_results` row. */
  audit?: boolean;
}

/**
 * `FunctionsService.invoke(ctx, ref, opts)` (02 §3). Sequenced per Rev 7 H1 ("no wrapper may be held open across an
 * external call"): the version is loaded and `ref.bindings` are resolved as the acting user first (each its own
 * short transaction — `BindingResolver.resolve` already reads this way, see `binding-resolver.ts`), *then* the
 * sandboxed function itself runs with no transaction open (the pool call is exactly the kind of external call H1
 * means, even though it's a worker thread and not a network call), and only then — success or failure — is the
 * `function_results` audit row written, in its own, separate transaction.
 *
 * **Audit write failure (decided, conservative).** `writeAudit`'s rejection is not caught here: it propagates and
 * `invoke` rejects even though the function itself already ran (successfully or not). R25 requires every non-opted-out
 * invocation to leave an audit row, so silently discarding a failed write and returning the computed result anyway
 * would let an execution go unrecorded with no signal to the caller. Losing an otherwise-good result to an audit
 * failure is the safer failure mode than a silent gap in the audit log. `POST /v1/workspaces/:ws/functions/run`
 * (`bindings.controller.ts`) makes the identical choice for the same reason.
 */
export async function invoke(
  db: DbService,
  pool: FunctionPool,
  resolver: BindingResolver,
  ctx: TenantContext,
  ref: FunctionRef,
  opts: InvokeOptions,
): Promise<RunFunctionResult> {
  const version = await db.withTenant(ctx, async (tx) => {
    // `ref.versionId` pins to a specific version (draft, published or later archived) forever; only a `null`
    // versionId means "whatever the function currently has published" (`pinFunctionRef`'s job — it also produces
    // the "none" PlatformError, `invalid_definition`, when there's nothing published or the function is archived).
    // Confirmed and intentional: an explicit `ref.versionId` skips `pinFunctionRef` entirely, so it still runs even
    // if the owning `functions` row is later archived (`fn.archived_at`) -- only fresh, re-resolving (`versionId:
    // null`) consumers are refused a function whose archival makes it unfit for new bindings; a consumer already
    // pinned to one of its versions keeps working, same as any other "pinned forever" reference in this file.
    const versionId = ref.versionId ?? (await pinFunctionRef(tx, ref, ctx.workspaceId)).versionId;
    if (!versionId) throw notFound();
    const row = await tx
      .selectFrom('function_versions')
      .selectAll()
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', versionId)
      .executeTakeFirst();
    if (!row) throw notFound();
    return toFunctionVersion(row);
  });

  // Binding errors (binding_limit, hidden_column, not_found, …) propagate as thrown PlatformErrors (02 §3).
  const bindingValues = await resolver.resolve(ctx, ref.bindings, opts.env);

  const input = { ...(opts.input ?? {}), ...bindingValues };
  const now = new Date().toISOString();
  // A function failure (thrown error, timeout, schema mismatch) comes back as {ok: false, error} -- never thrown.
  const result = await executeFunction(
    { functionKey: version.functionId, code: version.code, input, inputSchema: version.inputSchema, outputSchema: version.outputSchema, now },
    pool,
  );

  if ((opts.audit ?? true) && !functionAuditSuppressed()) {
    await writeAudit(db, ctx, {
      functionVersionId: version.id,
      input,
      output: result.ok ? result.output : undefined,
      runId: opts.runId ?? null,
      rowRef: opts.rowRef ?? null,
      context: opts.context,
    });
  }
  return result;
}

/** `unwrapResult(r)` (02 §3, consumed by D and O): the output, or the function's own error as a `PlatformError`. */
export function unwrapResult(r: RunFunctionResult): unknown {
  if (r.ok) return r.output;
  const error = r.error as NonNullable<RunFunctionResult['error']>;
  throw new PlatformError(error.code, error.message);
}
