import { Body, Controller, Get, Header, Param, Put } from '@nestjs/common';
import { type PutUserTableStateRequest, PutUserTableStateRequestSchema, type UserTableState, UserTableStateSchema } from '@wb/types';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { UserStateService } from './user-state.service';

/**
 * Nest's Express adapter answers a `null` return with an empty body, but the contract is a JSON `null`. Returning the
 * literal text under a JSON content type (set by `@Header`, which Nest applies on success only) keeps the response on
 * Nest's normal path, so interceptors and filters still run (unlike `@Res()`, which hands the response to the handler).
 */
const JSON_NULL = 'null';

/** 02 §3 TablesModule, B: per-user table state. The user is always the caller (never the body). */
@Controller('v1')
export class UserStateController {
  constructor(private readonly state: UserStateService) {}

  /** GET /v1/tables/:id/user-state: `t:view` → UserTableState | null (stale references stripped) */
  @Get('tables/:id/user-state')
  @Contract({ response: UserTableStateSchema.nullable() })
  @Header('content-type', 'application/json; charset=utf-8')
  @TenantFrom('table', 'id')
  async get(@Param('id') tableId: string): Promise<UserTableState | typeof JSON_NULL> {
    return (await this.state.get(tenantContext(), tableId)) ?? JSON_NULL;
  }

  /** PUT /v1/tables/:id/user-state: `t:view` → UserTableState; `hidden_column`, `unknown_column`, `invalid_filter`, `not_found` (viewId) */
  @Put('tables/:id/user-state')
  @Contract({ body: PutUserTableStateRequestSchema, response: UserTableStateSchema })
  @TenantFrom('table', 'id')
  put(@Param('id') tableId: string, @Body(new ZodValidationPipe(PutUserTableStateRequestSchema)) body: PutUserTableStateRequest): Promise<UserTableState> {
    return this.state.put(tenantContext(), tableId, body);
  }
}
