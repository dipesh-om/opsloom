import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import {
  type CreateFunctionRequest,
  CreateFunctionRequestSchema,
  type FunctionDefinition,
  FunctionDefinitionSchema,
  type FunctionDetailDTO,
  FunctionDetailDTOSchema,
  type FunctionTestReport,
  FunctionTestReportSchema,
  type FunctionVersion,
  FunctionVersionSchema,
  type SaveFunctionVersionRequest,
  type UpdateFunctionRequest,
  UpdateFunctionRequestSchema,
  SaveFunctionVersionRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { FunctionsService } from './functions.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** FunctionsModule definitions (02 §3, Track L Task 5). Tests, publish, types, run and bindings follow in Tasks 6–9. */
@Controller('v1')
export class FunctionsController {
  constructor(private readonly functions: FunctionsService) {}

  /** GET /v1/workspaces/:ws/functions: member → FunctionDefinition[] */
  @Contract({ response: z.array(FunctionDefinitionSchema) })
  @Get('workspaces/:ws/functions')
  @TenantWorkspace()
  list(): Promise<FunctionDefinition[]> {
    return this.functions.list(tenantContext());
  }

  /** POST /v1/workspaces/:ws/functions: manage_functions, CreateFunctionRequest → 201 FunctionDefinition */
  @Contract({ body: CreateFunctionRequestSchema, response: FunctionDefinitionSchema, status: 201 })
  @Post('workspaces/:ws/functions')
  @ConfigWrite()
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(CreateFunctionRequestSchema)) body: CreateFunctionRequest): Promise<FunctionDefinition> {
    return this.functions.create(tenantContext(), body);
  }

  /** GET /v1/functions/:id: member → FunctionDetailDTO */
  @Contract({ response: FunctionDetailDTOSchema })
  @Get('functions/:id')
  @TenantFrom('function', 'id')
  detail(@Param('id') id: string): Promise<FunctionDetailDTO> {
    return this.functions.detail(tenantContext(), id);
  }

  /** PATCH /v1/functions/:id: manage_functions, UpdateFunctionRequest {description: string | null} → FunctionDefinition; audits `function.update` (key and field names, never the text) */
  @Contract({ body: UpdateFunctionRequestSchema, response: FunctionDefinitionSchema })
  @Patch('functions/:id')
  @ConfigWrite()
  @TenantFrom('function', 'id')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(UpdateFunctionRequestSchema)) body: UpdateFunctionRequest): Promise<FunctionDefinition> {
    return this.functions.update(tenantContext(), id, body);
  }

  /** DELETE /v1/functions/:id: manage_functions → 204; 409 `conflict` {reason: published | in_use | has_results} */
  @Contract({ response: null, status: 204 })
  @Delete('functions/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('function', 'id')
  async remove(@Param('id') id: string): Promise<void> {
    await this.functions.remove(tenantContext(), id);
  }

  /** POST /v1/functions/:id/draft: manage_functions → 200 FunctionVersion (the existing draft or a new one) */
  @Contract({ response: FunctionVersionSchema })
  @Post('functions/:id/draft')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('function', 'id')
  draft(@Param('id') id: string): Promise<FunctionVersion> {
    return this.functions.draft(tenantContext(), id);
  }

  /** PUT /v1/function-versions/:id: manage_functions, SaveFunctionVersionRequest → FunctionVersion; 409 not_draft */
  @Contract({ body: SaveFunctionVersionRequestSchema, response: FunctionVersionSchema })
  @Put('function-versions/:id')
  @ConfigWrite()
  @TenantFrom('function_version', 'id')
  save(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(SaveFunctionVersionRequestSchema)) body: SaveFunctionVersionRequest,
  ): Promise<FunctionVersion> {
    return this.functions.save(tenantContext(), id, body);
  }

  /** POST /v1/function-versions/:id/test: manage_functions → 200 FunctionTestReport (Task 6) */
  @Contract({ response: FunctionTestReportSchema })
  @Post('function-versions/:id/test')
  @HttpCode(200)
  @TenantFrom('function_version', 'id')
  test(@Param('id') id: string): Promise<FunctionTestReport> {
    return this.functions.test(tenantContext(), id);
  }

  /** POST /v1/function-versions/:id/publish: manage_functions → FunctionVersion; 409 not_draft, 422 tests_failed/type_mismatch (Task 6) */
  @Contract({ response: FunctionVersionSchema })
  @Post('function-versions/:id/publish')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('function_version', 'id')
  publish(@Param('id') id: string): Promise<FunctionVersion> {
    return this.functions.publish(tenantContext(), id);
  }

  /** GET /v1/function-versions/:id/types: member → {declarations: string} (Task 9) */
  @Contract({ response: z.object({ declarations: z.string() }) })
  @Get('function-versions/:id/types')
  @TenantFrom('function_version', 'id')
  types(@Param('id') id: string): Promise<{ declarations: string }> {
    return this.functions.types(tenantContext(), id);
  }
}
