import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import {
  type CreateFormRequest,
  CreateFormRequestSchema,
  type FormCheckReport,
  FormCheckReportSchema,
  type FormDTO,
  FormDTOSchema,
  type FormSummaryDTO,
  FormSummaryDTOSchema,
  FormVersionDTOSchema,
  type FormVersionDTO,
  SaveFormVersionRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { FormsService, type SaveFormRequest, SaveFormRequestSchema } from './forms.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** FormsModule library endpoints (02 §3, Track O Task 7). Checks and publish: Task 8. */
@Controller('v1')
export class FormsController {
  constructor(private readonly forms: FormsService) {}

  /** GET /v1/workspaces/:ws/forms: member → FormSummaryDTO[] */
  @Contract({ response: z.array(FormSummaryDTOSchema) })
  @Get('workspaces/:ws/forms')
  @TenantWorkspace()
  list(): Promise<FormSummaryDTO[]> {
    return this.forms.list(tenantContext());
  }

  /** POST /v1/workspaces/:ws/forms: manage_forms, CreateFormRequest → 201 FormDTO; 409 duplicate_key */
  @Contract({ body: CreateFormRequestSchema, response: FormDTOSchema, status: 201 })
  @Post('workspaces/:ws/forms')
  @ConfigWrite()
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(CreateFormRequestSchema)) body: CreateFormRequest): Promise<FormDTO> {
    return this.forms.create(tenantContext(), body);
  }

  /** GET /v1/forms/:id: member → FormDTO */
  @Contract({ response: FormDTOSchema })
  @Get('forms/:id')
  @TenantFrom('form', 'id')
  get(@Param('id') id: string): Promise<FormDTO> {
    return this.forms.get(tenantContext(), id);
  }

  /** POST /v1/forms/:id/draft: manage_forms → 200 FormVersionDTO (the existing draft or a new one) */
  @Contract({ response: FormVersionDTOSchema })
  @Post('forms/:id/draft')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('form', 'id')
  draft(@Param('id') id: string): Promise<FormVersionDTO> {
    return this.forms.draft(tenantContext(), id);
  }

  /** POST /v1/forms/:id/archive: manage_forms → 200 FormDTO */
  @Contract({ response: FormDTOSchema })
  @Post('forms/:id/archive')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('form', 'id')
  archive(@Param('id') id: string): Promise<FormDTO> {
    return this.forms.archive(tenantContext(), id);
  }

  /** GET /v1/form-versions/:id: member → FormVersionDTO */
  @Contract({ response: FormVersionDTOSchema })
  @Get('form-versions/:id')
  @TenantFrom('form_version', 'id')
  getVersion(@Param('id') id: string): Promise<FormVersionDTO> {
    return this.forms.getVersion(tenantContext(), id);
  }

  /**
   * PUT /v1/form-versions/:id: manage_forms, SaveFormVersionRequest → FormVersionDTO; 409 not_draft. The body is
   * parsed with `@wb/forms`' `formDefinitionSchema` (documented as the frozen `SaveFormVersionRequestSchema`).
   */
  @Contract({ body: SaveFormVersionRequestSchema, response: FormVersionDTOSchema })
  @Put('form-versions/:id')
  @ConfigWrite()
  @TenantFrom('form_version', 'id')
  save(@Param('id') id: string, @Body(new ZodValidationPipe(SaveFormRequestSchema)) body: SaveFormRequest): Promise<FormVersionDTO> {
    return this.forms.save(tenantContext(), id, body);
  }

  /** POST /v1/form-versions/:id/check: manage_forms → FormCheckReport (nothing is changed) */
  @Contract({ response: FormCheckReportSchema })
  @Post('form-versions/:id/check')
  @HttpCode(200)
  @TenantFrom('form_version', 'id')
  check(@Param('id') id: string): Promise<FormCheckReport> {
    return this.forms.check(tenantContext(), id);
  }

  /** POST /v1/form-versions/:id/publish: manage_forms → FormVersionDTO; 422 invalid_definition {problems}, 409 not_draft */
  @Contract({ response: FormVersionDTOSchema })
  @Post('form-versions/:id/publish')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('form_version', 'id')
  publish(@Param('id') id: string): Promise<FormVersionDTO> {
    return this.forms.publish(tenantContext(), id);
  }
}
