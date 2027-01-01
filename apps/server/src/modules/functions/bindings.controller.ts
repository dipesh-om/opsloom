import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { executeFunction } from '@wb/functions';
import {
  isUuid,
  type ResolveBindingsRequest,
  ResolveBindingsRequestSchema,
  type ResolvedBindings,
  ResolvedBindingsSchema,
  type RunFunctionRequest,
  RunFunctionRequestSchema,
  type RunFunctionResult,
  RunFunctionResultSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { PlatformError } from '../../common/errors';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { DbService } from '../../db/db.service';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { writeAudit } from './audit';
import type { BindingEnv } from './binding-resolver';
import { BindingResolver } from './binding-resolver';
import { toFunctionVersion } from './dto';
import { requirePermission } from './functions.service';
import { FunctionPool } from './pool';

/** Kinds the HTTP endpoint accepts (02 §3 FunctionsModule, Track L Task 7): `run`/`calls` are for in-process callers only. */
const HTTP_ALLOWED_KINDS = new Set(['row', 'form', 'actor', 'lookup', 'query', 'schema']);

/**
 * `POST /v1/workspaces/:ws/functions/bindings` (02 §3 FunctionsModule, Track L Task 7): member, every binding
 * access-checked as the acting user. Kept out of `functions.controller.ts` (Task 5/6's file) to avoid clashing with
 * concurrent edits there. A workspace route like every other (decision Q5, 2026-09-29): `TenantGuard` resolves
 * `:ws` (id or slug); a `rowRef` whose table is not in that workspace is `404 not_found` (`BindingResolver`).
 */
@Controller('v1/workspaces/:ws/functions')
export class BindingsController {
  constructor(
    private readonly db: DbService,
    private readonly resolver: BindingResolver,
    private readonly pool: FunctionPool,
  ) {}

  @Contract({ body: ResolveBindingsRequestSchema, response: ResolvedBindingsSchema })
  @Post('bindings')
  @HttpCode(200)
  @TenantWorkspace()
  async resolve(
    @Body(new ZodValidationPipe(ResolveBindingsRequestSchema)) body: ResolveBindingsRequest,
  ): Promise<ResolvedBindings> {
    for (const b of body.bindings) {
      if (!HTTP_ALLOWED_KINDS.has(b.kind)) {
        throw new PlatformError('validation_failed', `The bindings endpoint does not accept a "${b.kind}" binding`, { kind: b.kind });
      }
    }

    const ctx = tenantContext();

    // `env.readAs`/`readAsTables` are engine-internal (D sets them from a published transition); the HTTP endpoint
    // never sets them, so every binding here reads as `ctx.actor` (02 §3: "The HTTP endpoint never sets readAs").
    const env: BindingEnv = { form: body.form, row: body.rowRef };
    const values = await this.resolver.resolve(ctx, body.bindings, env);
    return { values };
  }

  /**
   * `POST /v1/workspaces/:ws/functions/run` (02 §3 FunctionsModule, Track L Task 8; moved under `:ws` by Q5,
   * 2026-09-29): member; a draft version or any `fixtures` need `manage_functions`. The version is looked up
   * within `:ws` only (`workspace_id` predicate below): a version of another workspace is `404 not_found`. Unlike `resolve`, every binding kind is accepted directly: a binding named in
   * `fixtures` uses the fixture value; every other binding resolves as the acting user (`row`/`lookup`/`query`/
   * `schema`/`form`/`actor` through `BindingResolver`, same as `resolve`; `run`/`calls` — no live workflow run behind
   * an HTTP call — resolve to `null`). An audit row is written only when no fixtures were used (a fixture run is a
   * preview/test, not a real execution); `rowRef`, when given, must be viewable regardless (`BindingResolver.resolve`
   * checks it unconditionally whenever `env.row` is set, even with an empty binding list).
   *
   * `writeAudit`'s rejection is left uncaught (same conservative choice as `invoke.ts`): an audit write failure
   * fails the whole request (500) rather than silently returning a computed result that was never recorded.
   */
  @Contract({ body: RunFunctionRequestSchema, response: RunFunctionResultSchema })
  @Post('run')
  @HttpCode(200)
  @TenantWorkspace()
  async run(@Body(new ZodValidationPipe(RunFunctionRequestSchema)) body: RunFunctionRequest): Promise<RunFunctionResult> {
    const ctx = tenantContext();
    // `versionId` is `z.string()` in the frozen request; a non-uuid would reach Postgres as a cast error (500).
    if (!isUuid(body.versionId)) throw new PlatformError('not_found', 'Not found');

    const version = await this.db.withTenant(ctx, async (tx) => {
      const row = await tx
        .selectFrom('function_versions')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', body.versionId)
        .executeTakeFirst();
      if (!row) throw new PlatformError('not_found', 'Not found');
      return toFunctionVersion(row);
    });

    const hasFixtures = body.fixtures !== undefined;
    if (version.status === 'draft' || hasFixtures) {
      await this.db.withTenant(ctx, (tx) => requirePermission(tx, ctx, 'manage_functions'));
    }

    const fixtureNames = new Set(Object.keys(body.fixtures ?? {}));
    const toResolve = body.bindings.filter((b) => !fixtureNames.has(b.name) && b.kind !== 'run' && b.kind !== 'calls');
    const env: BindingEnv = { row: body.rowRef };
    const resolved = await this.resolver.resolve(ctx, toResolve, env);

    const bindingValues: Record<string, unknown> = { ...resolved };
    for (const b of body.bindings) {
      if (!fixtureNames.has(b.name) && (b.kind === 'run' || b.kind === 'calls')) bindingValues[b.name] = null;
    }
    Object.assign(bindingValues, body.fixtures ?? {});

    const baseInput = typeof body.input === 'object' && body.input !== null && !Array.isArray(body.input) ? (body.input as Record<string, unknown>) : {};
    const input = { ...baseInput, ...bindingValues };
    const now = new Date().toISOString();
    const result = await executeFunction(
      { functionKey: version.functionId, code: version.code, input, inputSchema: version.inputSchema, outputSchema: version.outputSchema, now },
      this.pool,
    );

    if (!hasFixtures) {
      await writeAudit(this.db, ctx, {
        functionVersionId: version.id,
        input,
        output: result.ok ? result.output : undefined,
        runId: null,
        rowRef: body.rowRef ?? null,
        context: body.context,
      });
    }
    return result;
  }
}
