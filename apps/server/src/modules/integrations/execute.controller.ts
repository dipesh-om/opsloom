import { Body, Controller, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { type ExecuteRequest, ExecuteRequestSchema, type ExecuteResult, ExecuteResultSchema } from '@wb/types';
import type { Request } from 'express';
import { Contract } from '../../common/contract';
import { PlatformError } from '../../common/errors';
import { isJsonContentType } from '../../common/http/render';
import { getRequestContext, type TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { assertPermission } from '../tables/permission';
import { RATE_LIMIT_CONFIG, type RateLimitConfig, RateLimitService } from '../ratelimit/ratelimit.service';
import { assertMembership, assertSecondFactor, readMembershipIn, requireUserActor, TenantService } from '../tenant/tenant.service';
import { IntegrationsService } from './integrations.service';

/** Track O Task 16: the browser-facing executor. The workspace comes from the body, so the tenant is resolved here, not by TenantGuard. */
@Controller('v1/integrations')
export class ExecuteController {
  constructor(
    private readonly integrations: IntegrationsService,
    private readonly tenant: TenantService,
    private readonly db: DbService,
    private readonly limits: RateLimitService,
    @Inject(RATE_LIMIT_CONFIG) private readonly api: RateLimitConfig,
  ) {}

  /**
   * POST /v1/integrations/execute: 415 unless `application/json` (the global parser leaves other types unparsed, so the
   * check is ours), 400 unless the body is an `ExecuteRequest`, then JWT identity (401, by JwtGuard), workspace from
   * `workspace_id` (not a member or unknown → 404, suspended → 403), `test: true` needs `manage_integrations`.
   * Once executed the answer is always 200 (`ok: false` carries an upstream failure).
   */
  @Contract({ body: ExecuteRequestSchema, response: ExecuteResultSchema })
  @Post('execute')
  @HttpCode(200)
  async execute(@Req() req: Request, @Body() raw: unknown): Promise<ExecuteResult> {
    if (!isJsonContentType(req.headers['content-type'] ?? null)) throw new PlatformError('unsupported_media_type', 'Content-Type must be application/json');
    const parsed = ExecuteRequestSchema.safeParse(raw);
    if (!parsed.success) {
      // paths and messages only: an unknown key's name is all zod would echo, never a value, but keep it minimal anyway
      throw new PlatformError('bad_request', 'Invalid request', { issues: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })) });
    }
    const body: ExecuteRequest = parsed.data;
    const ctx = await this.bindWorkspace(body.workspace_id);

    if (body.test === true) await this.db.withTenant(ctx, (tx) => assertPermission(tx, ctx.workspaceId, 'manage_integrations'));
    const context = body.test === true ? 'test' : (body.context ?? 'form_action');
    return this.integrations.execute(ctx, {
      operation: body.operation,
      inputs: body.inputs,
      context,
      // an `options` call fills a dropdown: it must never run a write operation
      requireReadOnly: context === 'options',
      rowRef: body.row_ref ? { tableId: body.row_ref.table_id, rowId: body.row_ref.row_id } : undefined,
      runId: body.run_id,
      test: body.test,
    });
  }

  /** What TenantGuard does for a `:ws` route, for a workspace named in the body: resolve, check membership, fill the request context. */
  private async bindWorkspace(segment: string): Promise<TenantContext> {
    const actor = requireUserActor();
    const rc = getRequestContext();
    const ws = await this.tenant.resolveWorkspace(segment); // no membership → 404
    // the guard's own query and checks (TenantGuard): suspended member 403, deleting or unreadable 404, suspended workspace 403
    const m = await this.db.withUser(actor, rc.requestId, (tx) => readMembershipIn(tx, ws, actor.userId));
    assertMembership(m, ws, false);
    actor.roles = [m.role, ...(m.role_keys ?? [])];
    await assertSecondFactor(this.db, actor, m, ws); // SP1-01c: the workspace's second-factor policy, as TenantGuard applies it
    actor.attributes = m.attributes ?? {};
    rc.workspaceId = ws;
    // RateLimitGuard ran before the workspace was known, so it skipped this route: take the global `api` bucket here, exactly as it does
    const r = await this.limits.take(ws, 'api', this.api);
    if (!r.allowed) {
      throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: r.retryAfterSeconds });
    }
    return { workspaceId: ws, actor, requestId: rc.requestId };
  }
}
