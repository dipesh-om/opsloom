// `POST /v1/tables/:id/explain` (02-interfaces.md §3 AccessModule; track-k-access-workspace.md Task 13). Read-only:
// deliberately not `@AuditDenied` / audited (it never changes access, only explains it).
import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import {
  type ExplainRequest,
  ExplainRequestSchema,
  type ExplainResult,
  ExplainResultSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { RequirePermission } from '../workspace/require-permission';
import { AccessService } from './access.service';

@Controller('v1/tables')
export class ExplainController {
  constructor(private readonly access: AccessService) {}

  @Post(':id/explain')
  @Contract({ body: ExplainRequestSchema, response: ExplainResultSchema })
  @HttpCode(200)
  @TenantFrom('table', 'id')
  @RequirePermission('manage_access')
  explain(@Param('id') id: string, @Body(new ZodValidationPipe(ExplainRequestSchema)) body: ExplainRequest): Promise<ExplainResult> {
    return this.access.explain(id, body.rowId ?? null, body.as);
  }
}
