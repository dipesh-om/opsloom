import { Body, Controller, Param, Put } from '@nestjs/common';
import { type AssigneeDTO, AssigneeDTOSchema, type SetAssigneesRequest, SetAssigneesRequestSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { AssigneesService } from './assignees.service';

/** 02-interfaces.md §3 CollabModule: assignees of a row. */
@Controller('v1')
export class AssigneesController {
  constructor(private readonly assignees: AssigneesService) {}

  /** PUT /v1/tables/:id/rows/:rowId/assignees: `t:assign` → the list of that scope; `not_active_member` */
  @Put('tables/:id/rows/:rowId/assignees')
  @Contract({ body: SetAssigneesRequestSchema, response: z.array(AssigneeDTOSchema) })
  @TenantFrom('table', 'id')
  put(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Body(new ZodValidationPipe(SetAssigneesRequestSchema)) body: SetAssigneesRequest,
  ): Promise<AssigneeDTO[]> {
    requireUserActor();
    return this.assignees.put(tenantContext(), tableId, rowId.toLowerCase(), body);
  }
}
