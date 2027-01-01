import { Body, Controller, Get, Post } from '@nestjs/common';
import { type EventTypeDTO, EventTypeDTOSchema, type EventTypeInput, EventTypeInputSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ConfigWrite } from '../../config/lock/config-write.decorator';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { InvokersService } from './invokers.service';

/** Event types (02 §3, Track D Task 14): named payload contracts of `event` emitters and invokers. Read: member. Write: `design_workflows`. */
@Controller('v1')
export class EventTypesController {
  constructor(private readonly invokers: InvokersService) {}

  /** GET /v1/workspaces/:ws/event-types: member → EventTypeDTO[] */
  @Contract({ response: z.array(EventTypeDTOSchema) })
  @Get('workspaces/:ws/event-types')
  @TenantWorkspace()
  list(): Promise<EventTypeDTO[]> {
    return this.invokers.listEventTypes(tenantContext());
  }

  /** POST /v1/workspaces/:ws/event-types: design_workflows → 201 EventTypeDTO; 409 duplicate_key */
  @ConfigWrite()
  @Contract({ body: EventTypeInputSchema, response: EventTypeDTOSchema, status: 201 })
  @Post('workspaces/:ws/event-types')
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(EventTypeInputSchema)) body: EventTypeInput): Promise<EventTypeDTO> {
    return this.invokers.createEventType(tenantContext(), body);
  }
}
