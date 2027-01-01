import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import {
  type RuleCreateRequest,
  RuleCreateRequestSchema,
  type RuleDetailDTO,
  RuleDetailDTOSchema,
  type RuleDraftSaveDTO,
  RuleDraftSaveDTOSchema,
  type RuleDraftSaveRequest,
  RuleDraftSaveRequestSchema,
  type RuleDTO,
  RuleDTOSchema,
  type RuleDiffDTO,
  RuleDiffDTOSchema,
  type RuleImpactDTO,
  RuleImpactDTOSchema,
  type RuleImpactRequest,
  RuleImpactRequestSchema,
  RuleKindEnum,
  type RulePublishRequest,
  RulePublishRequestSchema,
  type RuleTestsRunDTO,
  RuleTestsRunDTOSchema,
  type RuleTryDTO,
  RuleTryDTOSchema,
  type RuleTryRequest,
  RuleTryRequestSchema,
  type RuleUsageDTO,
  RuleUsageDTOSchema,
  type RuleVersionDTO,
  RuleVersionDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { PlatformError } from '../../common/errors';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from '../workspace/audit-denied.interceptor';
import { RequirePermission } from '../workspace/require-permission';
import { DRAFT_MAX_JSON_DEPTH, nestsDeeperThan } from './dto';
import { RuleImpactService } from './rule-impact.service';
import { RulesService } from './rules.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

const ListRulesQuerySchema = z.strictObject({ kind: RuleKindEnum.optional(), q: z.string().max(100).optional() });
type ListRulesQuery = z.infer<typeof ListRulesQuerySchema>;

/** The draft schema, after a depth check: a hostile, very deep body is a 422, never a stack overflow (500). */
class DraftSavePipe extends ZodValidationPipe<typeof RuleDraftSaveRequestSchema> {
  constructor() {
    super(RuleDraftSaveRequestSchema);
  }
  override transform(value: unknown): RuleDraftSaveRequest {
    if (nestsDeeperThan(value, DRAFT_MAX_JSON_DEPTH)) {
      throw new PlatformError('validation_failed', 'Invalid request', {
        issues: [{ code: 'too_deep', path: [], message: `JSON nests deeper than ${DRAFT_MAX_JSON_DEPTH} levels` }],
      });
    }
    return super.transform(value);
  }
}

/**
 * Per-caller buckets of the routes that run rule code on the server (the global `api` bucket applies on top). A code rule
 * runs in the shared Functions worker pool and a test run or a publish runs up to 200 tests, so one member cannot hold
 * the pool: Try is typed interactively (a burst of 60, then one a second); test runs and publishes are clicks.
 */
export const RULE_RATE_LIMITS = {
  try: { capacity: 60, refillPerMinute: 60, perCaller: true },
  tests: { capacity: 20, refillPerMinute: 20, perCaller: true },
  publish: { capacity: 60, refillPerMinute: 60, perCaller: true },
  /** A dry run reads up to 10,000 rows and runs the rule twice on each. */
  impact: { capacity: 6, refillPerMinute: 6, perCaller: true },
  /** Explain runs one rule on one row (a click in a grid). */
  explain: { capacity: 60, refillPerMinute: 60, perCaller: true },
  /** A comparison scans the whole table in a job; a click, a few an hour. */
  compare: { capacity: 3, refillPerMinute: 3, perCaller: true },
  /** The table's rules route walks the callees of every calculated column and check (up to 50 versions each); a grid loads it once per open. */
  tableRules: { capacity: 60, refillPerMinute: 60, perCaller: true },
  /** A note rewrites the report's differences. */
  compareNotes: { capacity: 120, refillPerMinute: 120, perCaller: true },
} as const;

/**
 * Rules (spec §9, Track R Task 22). Every route is `workspaces/:ws/...`; `:ruleId` is loaded with
 * `where workspace_id = :ws`, so a rule of another workspace is a 404. Refusals of the write routes are audited as
 * `denied.rule.*`.
 */
@Controller('v1')
export class RulesController {
  constructor(
    private readonly rules: RulesService,
    private readonly impactSvc: RuleImpactService,
  ) {}

  /** GET /v1/workspaces/:ws/rules?kind=&q=: member → RuleDTO[] */
  @Contract({ query: ListRulesQuerySchema, response: z.array(RuleDTOSchema) })
  @Get('workspaces/:ws/rules')
  @TenantWorkspace()
  list(@Query(new ZodValidationPipe(ListRulesQuerySchema)) q: ListRulesQuery): Promise<RuleDTO[]> {
    return this.rules.list(tenantContext(), q);
  }

  /** POST /v1/workspaces/:ws/rules: manage_rules, RuleCreateRequest → 201 RuleDetailDTO; 409 duplicate_key, 422 invalid_key */
  @Contract({ body: RuleCreateRequestSchema, response: RuleDetailDTOSchema, status: 201 })
  @Post('workspaces/:ws/rules')
  @ConfigWrite()
  @TenantWorkspace()
  @AuditDenied('rule.create')
  @RequirePermission('manage_rules')
  create(@Body(new ZodValidationPipe(RuleCreateRequestSchema)) body: RuleCreateRequest): Promise<RuleDetailDTO> {
    return this.rules.create(tenantContext(), body);
  }

  /** GET /v1/workspaces/:ws/rules/:ruleId: member → RuleDetailDTO */
  @Contract({ response: RuleDetailDTOSchema })
  @Get('workspaces/:ws/rules/:ruleId')
  @TenantWorkspace()
  get(@Param('ruleId') ruleId: string): Promise<RuleDetailDTO> {
    return this.rules.get(tenantContext(), ruleId);
  }

  /** PUT /v1/workspaces/:ws/rules/:ruleId/draft: manage_rules, RuleDraftSaveRequest → RuleDraftSaveDTO (autosave) */
  @Contract({ body: RuleDraftSaveRequestSchema, response: RuleDraftSaveDTOSchema })
  @Put('workspaces/:ws/rules/:ruleId/draft')
  @ConfigWrite()
  @TenantWorkspace()
  @AuditDenied('rule.save_draft')
  @RequirePermission('manage_rules')
  saveDraft(
    @Param('ruleId') ruleId: string,
    @Body(new DraftSavePipe()) body: RuleDraftSaveRequest,
  ): Promise<RuleDraftSaveDTO> {
    return this.rules.saveDraft(tenantContext(), ruleId, body);
  }

  /** POST /v1/workspaces/:ws/rules/:ruleId/archive: manage_rules → RuleDTO; 409 conflict while the rule has usages */
  @Contract({ response: RuleDTOSchema })
  @Post('workspaces/:ws/rules/:ruleId/archive')
  @ConfigWrite()
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('rule.archive')
  @RequirePermission('manage_rules')
  archive(@Param('ruleId') ruleId: string): Promise<RuleDTO> {
    return this.rules.archive(tenantContext(), ruleId);
  }

  /** POST /v1/workspaces/:ws/rules/:ruleId/draft/try: manage_rules, RuleTryRequest → RuleTryDTO (the draft is not changed); 409 no draft */
  @Contract({ body: RuleTryRequestSchema, response: RuleTryDTOSchema })
  @Post('workspaces/:ws/rules/:ruleId/draft/try')
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('rule.try')
  @RequirePermission('manage_rules')
  @RateLimit('rules-try', RULE_RATE_LIMITS.try)
  tryDraft(@Param('ruleId') ruleId: string, @Body(new ZodValidationPipe(RuleTryRequestSchema)) body: RuleTryRequest): Promise<RuleTryDTO> {
    return this.rules.tryDraft(tenantContext(), ruleId, body);
  }

  /** POST /v1/workspaces/:ws/rules/:ruleId/draft/tests/run: manage_rules → RuleTestsRunDTO */
  @Contract({ response: RuleTestsRunDTOSchema })
  @Post('workspaces/:ws/rules/:ruleId/draft/tests/run')
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('rule.run_tests')
  @RequirePermission('manage_rules')
  @RateLimit('rules-tests', RULE_RATE_LIMITS.tests)
  runDraftTests(@Param('ruleId') ruleId: string): Promise<RuleTestsRunDTO> {
    return this.rules.runDraftTests(tenantContext(), ruleId);
  }

  /** POST /v1/workspaces/:ws/rules/:ruleId/draft/impact: manage_rules, RuleImpactRequest → RuleImpactDTO (writes nothing); 409 no draft */
  @Contract({ body: RuleImpactRequestSchema, response: RuleImpactDTOSchema })
  @Post('workspaces/:ws/rules/:ruleId/draft/impact')
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('rule.impact')
  @RequirePermission('manage_rules')
  @RateLimit('rules-impact', RULE_RATE_LIMITS.impact)
  impact(@Param('ruleId') ruleId: string, @Body(new ZodValidationPipe(RuleImpactRequestSchema)) body: RuleImpactRequest): Promise<RuleImpactDTO> {
    return this.impactSvc.impact(tenantContext(), ruleId, body);
  }

  /** GET /v1/workspaces/:ws/rules/:ruleId/usages: member → RuleUsageDTO[] */
  @Contract({ response: z.array(RuleUsageDTOSchema) })
  @Get('workspaces/:ws/rules/:ruleId/usages')
  @TenantWorkspace()
  usages(@Param('ruleId') ruleId: string): Promise<RuleUsageDTO[]> {
    return this.rules.listUsages(tenantContext(), ruleId);
  }

  /** GET /v1/workspaces/:ws/rules/:ruleId/versions/:a/diff/:b: member → RuleDiffDTO (`:a`, `:b`: a version number or `draft`) */
  @Contract({ response: RuleDiffDTOSchema })
  @Get('workspaces/:ws/rules/:ruleId/versions/:a/diff/:b')
  @TenantWorkspace()
  diff(@Param('ruleId') ruleId: string, @Param('a') a: string, @Param('b') b: string): Promise<RuleDiffDTO> {
    return this.rules.diff(tenantContext(), ruleId, a, b);
  }

  /**
   * POST /v1/workspaces/:ws/rules/:ruleId/publish: publish_rules, RulePublishRequest → 201 RuleVersionDTO. In order:
   * 403 four_eyes, 422 invalid_definition, 422 tests_failed, 422 invalid_effective_date, 422 rule_callers_break; 409 without a draft.
   */
  @Contract({ body: RulePublishRequestSchema, response: RuleVersionDTOSchema, status: 201 })
  @Post('workspaces/:ws/rules/:ruleId/publish')
  @ConfigWrite()
  @TenantWorkspace()
  @AuditDenied('rule.publish')
  @RequirePermission('publish_rules')
  @RateLimit('rules-publish', RULE_RATE_LIMITS.publish)
  publish(@Param('ruleId') ruleId: string, @Body(new ZodValidationPipe(RulePublishRequestSchema)) body: RulePublishRequest): Promise<RuleVersionDTO> {
    return this.rules.publish(tenantContext(), ruleId, body);
  }

  /** POST /v1/workspaces/:ws/rules/:ruleId/versions/:no/retire: publish_rules → RuleVersionDTO; 409 when in force, past or pinned */
  @Contract({ response: RuleVersionDTOSchema })
  @Post('workspaces/:ws/rules/:ruleId/versions/:no/retire')
  @ConfigWrite()
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('rule.retire')
  @RequirePermission('publish_rules')
  retire(@Param('ruleId') ruleId: string, @Param('no') no: string): Promise<RuleVersionDTO> {
    return this.rules.retire(tenantContext(), ruleId, no);
  }
}
