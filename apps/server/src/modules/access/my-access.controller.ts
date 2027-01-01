import { Controller, Get, Param } from '@nestjs/common';
import { MyAccessDTOSchema, type MyAccessDTO } from '@wb/types';
import { Contract } from '../../common/contract';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AccessService, toMyAccessDTO } from './access.service';

/** `GET /v1/tables/:id/my-access` (02 §3 AccessModule; Task 10). */
@Controller('v1/tables')
export class MyAccessController {
  constructor(private readonly access: AccessService) {}

  @Get(':id/my-access')
  @Contract({ response: MyAccessDTOSchema })
  @TenantFrom('table', 'id')
  async myAccess(@Param('id') id: string): Promise<MyAccessDTO> {
    const resolved = await this.access.effectiveAccess(tenantContext(), id);
    return toMyAccessDTO(resolved);
  }
}
