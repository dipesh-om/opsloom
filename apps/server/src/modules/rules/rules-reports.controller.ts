import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import {
  type CompareNoteRequest,
  CompareNoteRequestSchema,
  type CompareReportDTO,
  CompareReportDTOSchema,
  type CompareRequest,
  CompareRequestSchema,
  type RuleExplainDTO,
  RuleExplainDTOSchema,
  type RuleExplainRequest,
  RuleExplainRequestSchema,
  type TableRulesDTO,
  TableRulesDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from '../workspace/audit-denied.interceptor';
import { RequirePermission } from '../workspace/require-permission';
import { RULE_RATE_LIMITS } from './rules.controller';
import { RuleCompareService } from './rule-compare.service';
import { RuleExplainService } from './rule-explain.service';

const CompareListQuerySchema = z.strictObject({ tableId: z.string().min(1).max(64) });
type CompareListQuery = z.infer<typeof CompareListQuerySchema>;

/**
 * Explain, comparison reports and a table's rules (Track R Tasks 28 and 29). Registered before `RulesController` in the
 * module, so `workspaces/:ws/rules/compare` is never read as a rule id.
 */
@Controller('v1')
export class RulesReportsController {
  constructor(
    private readonly explainSvc: RuleExplainService,
    private readonly compare: RuleCompareService,
  ) {}

  /** POST /v1/workspaces/:ws/rules/explain: any member who can read the row → RuleExplainDTO; 404 unreadable row, 422 hidden_column */
  @Contract({ body: RuleExplainRequestSchema, response: RuleExplainDTOSchema })
  @Post('workspaces/:ws/rules/explain')
  @HttpCode(200)
  @TenantWorkspace()
  @RateLimit('rules-explain', RULE_RATE_LIMITS.explain)
  explain(@Body(new ZodValidationPipe(RuleExplainRequestSchema)) body: RuleExplainRequest): Promise<RuleExplainDTO> {
    return this.explainSvc.explain(tenantContext(), body);
  }

  /** GET /v1/workspaces/:ws/rules/compare?tableId=: publish_rules → the table's newest reports (without differences) */
  @Contract({ query: CompareListQuerySchema, response: z.array(CompareReportDTOSchema) })
  @Get('workspaces/:ws/rules/compare')
  @TenantWorkspace()
  @AuditDenied('rule.compare_read')
  @RequirePermission('publish_rules')
  list(@Query(new ZodValidationPipe(CompareListQuerySchema)) q: CompareListQuery): Promise<CompareReportDTO[]> {
    return this.compare.list(tenantContext(), q.tableId);
  }

  /** POST /v1/workspaces/:ws/rules/compare: publish_rules, CompareRequest → 202 CompareReportDTO (status building) */
  @Contract({ body: CompareRequestSchema, response: CompareReportDTOSchema, status: 202 })
  @Post('workspaces/:ws/rules/compare')
  @HttpCode(202)
  @TenantWorkspace()
  @AuditDenied('rule.compare')
  @RequirePermission('publish_rules')
  @RateLimit('rules-compare', RULE_RATE_LIMITS.compare)
  start(@Body(new ZodValidationPipe(CompareRequestSchema)) body: CompareRequest): Promise<CompareReportDTO> {
    return this.compare.start(tenantContext(), body);
  }

  /** GET /v1/workspaces/:ws/rules/compare/:reportId: publish_rules → CompareReportDTO */
  @Contract({ response: CompareReportDTOSchema })
  @Get('workspaces/:ws/rules/compare/:reportId')
  @TenantWorkspace()
  @AuditDenied('rule.compare_read')
  @RequirePermission('publish_rules')
  get(@Param('reportId') reportId: string): Promise<CompareReportDTO> {
    return this.compare.get(tenantContext(), reportId);
  }

  /** PUT /v1/workspaces/:ws/rules/compare/:reportId/notes: publish_rules, CompareNoteRequest → CompareReportDTO; 409 invalid_state unless ready */
  @Contract({ body: CompareNoteRequestSchema, response: CompareReportDTOSchema })
  @Put('workspaces/:ws/rules/compare/:reportId/notes')
  @TenantWorkspace()
  @AuditDenied('rule.compare_note')
  @RequirePermission('publish_rules')
  @RateLimit('rules-compare-notes', RULE_RATE_LIMITS.compareNotes)
  note(@Param('reportId') reportId: string, @Body(new ZodValidationPipe(CompareNoteRequestSchema)) body: CompareNoteRequest): Promise<CompareReportDTO> {
    return this.compare.note(tenantContext(), reportId, body);
  }

  /** POST /v1/workspaces/:ws/rules/compare/:reportId/sign-off: publish_rules → CompareReportDTO; 409 invalid_state without a note on every difference */
  @Contract({ response: CompareReportDTOSchema })
  @Post('workspaces/:ws/rules/compare/:reportId/sign-off')
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('compare.sign_off')
  @RequirePermission('publish_rules')
  signOff(@Param('reportId') reportId: string): Promise<CompareReportDTO> {
    return this.compare.signOff(tenantContext(), reportId);
  }

  /** GET /v1/tables/:id/rules: view on the table → TableRulesDTO (calculated columns hidden from the caller are left out) */
  @Contract({ response: TableRulesDTOSchema })
  @Get('tables/:id/rules')
  @TenantFrom('table', 'id')
  @RateLimit('rules-table', RULE_RATE_LIMITS.tableRules)
  tableRules(@Param('id') tableId: string): Promise<TableRulesDTO> {
    return this.explainSvc.tableRules(tenantContext(), tableId);
  }
}
