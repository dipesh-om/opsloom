import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  type LedgerAccountCreatedDTO,
  LedgerAccountCreatedDTOSchema,
  type LedgerAccountCreateRequest,
  LedgerAccountCreateRequestSchema,
  type LedgerBalanceSummaryDTO,
  LedgerBalanceSummaryDTOSchema,
  type LedgerBalanceSummaryQuery,
  LedgerBalanceSummaryQuerySchema,
  type LedgerStatementExportQuery,
  LedgerStatementExportQuerySchema,
  type LedgerAccountListQuery,
  LedgerAccountListQuerySchema,
  type LedgerAccountPage,
  LedgerAccountPageSchema,
  type LedgerStatementPage,
  LedgerStatementPageSchema,
  type LedgerStatementQuery,
  LedgerStatementQuerySchema,
  type LedgerBalanceDTO,
  LedgerBalanceDTOSchema,
  type LedgerBalanceQuery,
  LedgerBalanceQuerySchema,
  type LedgerBucketCreateRequest,
  LedgerBucketCreateRequestSchema,
  type LedgerBucketDTO,
  LedgerBucketDTOSchema,
  type LedgerBucketUpdateRequest,
  LedgerBucketUpdateRequestSchema,
  type LedgerEntryDTO,
  LedgerEntryDTOSchema,
  type LedgerEntryListQuery,
  LedgerEntryListQuerySchema,
  type LedgerEntryPage,
  LedgerEntryPageSchema,
  type LedgerSettingsDTO,
  LedgerSettingsDTOSchema,
  type LedgerSettingsPutRequest,
  LedgerSettingsPutRequestSchema,
  type LedgerManualDecision,
  LedgerManualDecisionSchema,
  type LedgerManualListQuery,
  LedgerManualListQuerySchema,
  type LedgerManualPostRequest,
  LedgerManualPostRequestSchema,
  type LedgerManualRequestDTO,
  LedgerManualRequestDTOSchema,
  type LedgerManualRequestPage,
  LedgerManualRequestPageSchema,
  type LedgerReverseRequest,
  LedgerReverseRequestSchema,
  type LedgerDriftListQuery,
  LedgerDriftListQuerySchema,
  type LedgerDriftPage,
  LedgerDriftPageSchema,
  type LedgerDriftReviewDTO,
  LedgerDriftReviewDTOSchema,
  type LedgerDriftReviewRequest,
  LedgerDriftReviewRequestSchema,
  type LedgerCutoverRequest,
  LedgerCutoverRequestSchema,
  type LedgerCutoverResult,
  LedgerCutoverResultSchema,
  type LedgerBalanceVerifyResult,
  LedgerBalanceVerifyResultSchema,
  type LedgerOpeningRecomputeRequest,
  LedgerOpeningRecomputeRequestSchema,
  type LedgerOpeningRecomputeResult,
  LedgerOpeningRecomputeResultSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { LedgerManualService } from './ledger-manual.service';
import { LedgerAdminService } from './ledger-admin.service';
import { LedgerBalanceVerifyService } from './ledger-balance-verify.service';
import { LedgerCutoverService } from './ledger-cutover.service';
import { LedgerOpeningAdminService } from './ledger-opening-admin.service';
import { LedgerReadService } from './ledger-read.service';
import { statementCsvFilename } from './ledger-statement-csv';
import { RateLimit } from '../../common/rate-limit';
import { QUERY_RATE_LIMITS } from '../rows/query/rate-limits';
import { streamCsv } from '../rows/query/export';
import { AuditDenied } from '../workspace/audit-denied.interceptor';

/** CE-L1 ledger reads and the bucket / settings admin routes. Reads need `ledger_read` (everything) or `ledger_read_owned` (entries, accounts, balances and statements of accounts whose owner row the reader can read; buckets; a hidden account is a 404 like an unknown one), writes `ledger_manage_buckets` / `ledger_manage_settings`; user sessions only (no API-key scope). Posting is the poster's, not an HTTP route. */
@Controller('v1/workspaces/:ws/ledger')
export class LedgerController {
  constructor(
    private readonly reads: LedgerReadService,
    private readonly admin: LedgerAdminService,
    private readonly manual: LedgerManualService,
    private readonly openings: LedgerOpeningAdminService,
    private readonly cutover: LedgerCutoverService,
    private readonly balanceVerify: LedgerBalanceVerifyService,
  ) {}

  /** GET entries: ledger_read, or ledger_read_owned (entries with a visible line, other lines collapsed); newest first by seq, `before` cursor, filters account / bucket / kind → Page<LedgerEntryDTO> */
  @Contract({ query: LedgerEntryListQuerySchema, response: LedgerEntryPageSchema })
  @Get('entries')
  @TenantWorkspace()
  listEntries(@Query(new ZodValidationPipe(LedgerEntryListQuerySchema)) q: LedgerEntryListQuery): Promise<LedgerEntryPage> {
    return this.reads.listEntries(tenantContext(), q);
  }

  /** GET entries/:id → LedgerEntryDTO (404 unknown) */
  @Contract({ response: LedgerEntryDTOSchema })
  @Get('entries/:id')
  @TenantWorkspace()
  getEntry(@Param('id') id: string): Promise<LedgerEntryDTO> {
    return this.reads.getEntry(tenantContext(), id);
  }

  /** GET balances?account=<key>[&bucket=<key>] → the cached balances of one account */
  @Contract({ query: LedgerBalanceQuerySchema, response: z.array(LedgerBalanceDTOSchema) })
  @Get('balances')
  @TenantWorkspace()
  balances(@Query(new ZodValidationPipe(LedgerBalanceQuerySchema)) q: LedgerBalanceQuery): Promise<LedgerBalanceDTO[]> {
    return this.reads.balances(tenantContext(), q);
  }

  /** GET accounts: ledger_read, or ledger_read_owned (visible accounts only); by key, `after` cursor, `limit`, `balances=true` adds the cached balance per bucket → Page<LedgerAccountDTO> */
  @Contract({ query: LedgerAccountListQuerySchema, response: LedgerAccountPageSchema })
  @Get('accounts')
  @TenantWorkspace()
  listAccounts(@Query(new ZodValidationPipe(LedgerAccountListQuerySchema)) q: LedgerAccountListQuery): Promise<LedgerAccountPage> {
    return this.reads.listAccounts(tenantContext(), q);
  }

  /** POST accounts: ledger_manage_settings → 201 {key,label,system:false}; 422 for an @ key (engine only), 409 ledger_account_exists. Audit ledger.account.create */
  @Contract({ body: LedgerAccountCreateRequestSchema, response: LedgerAccountCreatedDTOSchema, status: 201 })
  @AuditDenied('ledger.account.create')
  @Post('accounts')
  @TenantWorkspace()
  createAccount(@Body(new ZodValidationPipe(LedgerAccountCreateRequestSchema)) body: LedgerAccountCreateRequest): Promise<LedgerAccountCreatedDTO> {
    return this.admin.createAccount(tenantContext(), body);
  }

  /** GET balances/summary: ledger_read, or ledger_read_owned (visible accounts only, `scope: 'owned'`); cached balances summed per bucket over the non-system accounts (or `accounts` / `prefix` / `includeSystem`) */
  @Contract({ query: LedgerBalanceSummaryQuerySchema, response: z.array(LedgerBalanceSummaryDTOSchema) })
  @Get('balances/summary')
  @TenantWorkspace()
  balanceSummary(@Query(new ZodValidationPipe(LedgerBalanceSummaryQuerySchema)) q: LedgerBalanceSummaryQuery): Promise<LedgerBalanceSummaryDTO[]> {
    return this.reads.balanceSummary(tenantContext(), q);
  }

  /** GET accounts/:key/statement/export: ledger_read or ledger_read_owned → text/csv of the statement (bucket, from, to), batches of 500 that each re-check the permission; audit counts only */
  @Contract({ query: LedgerStatementExportQuerySchema, response: z.string() })
  @AuditDenied('ledger.statement.export')
  @Get('accounts/:key/statement/export')
  @RateLimit('query-export', QUERY_RATE_LIMITS.export)
  @TenantWorkspace()
  async exportStatement(@Param('key') key: string, @Query(new ZodValidationPipe(LedgerStatementExportQuerySchema)) q: LedgerStatementExportQuery, @Res() res: Response): Promise<void> {
    const chunks = this.reads.statementCsvChunks(tenantContext(), key, q);
    const first = await chunks.next(); // a refusal (403 / 404 / 422) is a normal error response
    async function* all(): AsyncGenerator<string, void, void> {
      try {
        if (!first.done) yield first.value;
        yield* chunks;
      } finally {
        await chunks.return();
      }
    }
    await streamCsv(res, statementCsvFilename(new Date()), all());
  }

  /** GET accounts/:key/statement: ledger_read or ledger_read_owned; one account's lines oldest first with the running balance per bucket, opening and closing for the period; 404 unknown account or bucket */
  @Contract({ query: LedgerStatementQuerySchema, response: LedgerStatementPageSchema })
  @Get('accounts/:key/statement')
  @TenantWorkspace()
  statement(@Param('key') key: string, @Query(new ZodValidationPipe(LedgerStatementQuerySchema)) q: LedgerStatementQuery): Promise<LedgerStatementPage> {
    return this.reads.statement(tenantContext(), key, q);
  }

  /** GET buckets → LedgerBucketDTO[] */
  @Contract({ response: z.array(LedgerBucketDTOSchema) })
  @Get('buckets')
  @TenantWorkspace()
  buckets(): Promise<LedgerBucketDTO[]> {
    return this.reads.listBuckets(tenantContext());
  }

  /** POST buckets: ledger_manage_buckets → 201 LedgerBucketDTO; 409 ledger_bucket_key_taken */
  @Contract({ body: LedgerBucketCreateRequestSchema, response: LedgerBucketDTOSchema, status: 201 })
  @Post('buckets')
  @TenantWorkspace()
  createBucket(@Body(new ZodValidationPipe(LedgerBucketCreateRequestSchema)) body: LedgerBucketCreateRequest): Promise<LedgerBucketDTO> {
    return this.admin.createBucket(tenantContext(), body);
  }

  /** PATCH buckets/:id: ledger_manage_buckets (label / allowNegative / archived); 409 ledger_bucket_in_settings, ledger_negative_balances */
  @Contract({ body: LedgerBucketUpdateRequestSchema, response: LedgerBucketDTOSchema })
  @Patch('buckets/:id')
  @TenantWorkspace()
  updateBucket(@Param('id') id: string, @Body(new ZodValidationPipe(LedgerBucketUpdateRequestSchema)) body: LedgerBucketUpdateRequest): Promise<LedgerBucketDTO> {
    return this.admin.updateBucket(tenantContext(), id, body);
  }

  /** GET settings: ledger_read */
  @Contract({ response: LedgerSettingsDTOSchema })
  @Get('settings')
  @TenantWorkspace()
  settings(): Promise<LedgerSettingsDTO> {
    return this.admin.getSettings(tenantContext());
  }

  /** PUT settings: ledger_manage_settings, replaces the row; 409 ledger_settings_bucket_unknown / ledger_settings_keys_invalid */
  @Contract({ body: LedgerSettingsPutRequestSchema, response: LedgerSettingsDTOSchema })
  @Put('settings')
  @TenantWorkspace()
  putSettings(@Body(new ZodValidationPipe(LedgerSettingsPutRequestSchema)) body: LedgerSettingsPutRequest): Promise<LedgerSettingsDTO> {
    return this.admin.putSettings(tenantContext(), body);
  }

  /** POST manual-requests: ledger_request_manual → 201 request (pending); a second user approves. 422 on an unbalanced or invalid entry */
  @Contract({ body: LedgerManualPostRequestSchema, response: LedgerManualRequestDTOSchema, status: 201 })
  @Post('manual-requests')
  @TenantWorkspace()
  requestPost(@Body(new ZodValidationPipe(LedgerManualPostRequestSchema)) body: LedgerManualPostRequest): Promise<LedgerManualRequestDTO> {
    return this.manual.requestPost(tenantContext(), body);
  }

  /** POST entries/:id/reverse: ledger_request_manual → 201 reverse request (always four-eyes; never reverses by itself) */
  @Contract({ body: LedgerReverseRequestSchema, response: LedgerManualRequestDTOSchema, status: 201 })
  @Post('entries/:id/reverse')
  @TenantWorkspace()
  requestReverse(@Param('id') id: string, @Body(new ZodValidationPipe(LedgerReverseRequestSchema)) body: LedgerReverseRequest): Promise<LedgerManualRequestDTO> {
    return this.manual.requestReverse(tenantContext(), id, body);
  }

  /** GET manual-requests: ledger_read; newest first, `state`, `before` (a request id), `limit` */
  @Contract({ query: LedgerManualListQuerySchema, response: LedgerManualRequestPageSchema })
  @Get('manual-requests')
  @TenantWorkspace()
  listManual(@Query(new ZodValidationPipe(LedgerManualListQuerySchema)) q: LedgerManualListQuery): Promise<LedgerManualRequestPage> {
    return this.manual.list(tenantContext(), q);
  }

  /** GET manual-requests/:id: ledger_read */
  @Contract({ response: LedgerManualRequestDTOSchema })
  @Get('manual-requests/:id')
  @TenantWorkspace()
  getManual(@Param('id') id: string): Promise<LedgerManualRequestDTO> {
    return this.manual.get(tenantContext(), id);
  }

  /** POST manual-requests/:id/approve: ledger_approve_manual, not the requester → the request with its entry; 409 ledger_manual_decided or the poster's refusal */
  @Contract({ response: LedgerManualRequestDTOSchema })
  @Post('manual-requests/:id/approve')
  @HttpCode(200)
  @TenantWorkspace()
  approve(@Param('id') id: string): Promise<LedgerManualRequestDTO> {
    return this.manual.approve(tenantContext(), id);
  }

  /** POST manual-requests/:id/reject: ledger_approve_manual, not the requester, optional note */
  @Contract({ body: LedgerManualDecisionSchema, response: LedgerManualRequestDTOSchema })
  @Post('manual-requests/:id/reject')
  @HttpCode(200)
  @TenantWorkspace()
  reject(@Param('id') id: string, @Body(new ZodValidationPipe(LedgerManualDecisionSchema)) body: LedgerManualDecision): Promise<LedgerManualRequestDTO> {
    return this.manual.reject(tenantContext(), id, body);
  }

  /** POST manual-requests/:id/cancel: ledger_request_manual, the requester only, while pending */
  @Contract({ response: LedgerManualRequestDTOSchema })
  @Post('manual-requests/:id/cancel')
  @HttpCode(200)
  @TenantWorkspace()
  cancel(@Param('id') id: string): Promise<LedgerManualRequestDTO> {
    return this.manual.cancel(tenantContext(), id);
  }

  /** POST openings/recompute: ledger_manage_settings; recomputes one account's opening (design section 9). 409 opening_stale / opening_requires_history / opening_negative_balance / opening_after_cutover */
  @Contract({ body: LedgerOpeningRecomputeRequestSchema, response: LedgerOpeningRecomputeResultSchema })
  @Post('openings/recompute')
  @HttpCode(200)
  @TenantWorkspace()
  recomputeOpening(@Body(new ZodValidationPipe(LedgerOpeningRecomputeRequestSchema)) body: LedgerOpeningRecomputeRequest): Promise<LedgerOpeningRecomputeResult> {
    return this.openings.recompute(tenantContext(), body);
  }

  /** GET opening-drift: ledger_read; live drift lines (or `kind=no_history` openings), newest first, filters account / acknowledged / from / to */
  @Contract({ query: LedgerDriftListQuerySchema, response: LedgerDriftPageSchema })
  @Get('opening-drift')
  @TenantWorkspace()
  listDrift(@Query(new ZodValidationPipe(LedgerDriftListQuerySchema)) q: LedgerDriftListQuery): Promise<LedgerDriftPage> {
    return this.openings.list(tenantContext(), q);
  }

  /** POST opening-drift/:lineId/acknowledge: ledger_manage_settings, note required; once per line (a repeat returns the first review) */
  @Contract({ body: LedgerDriftReviewRequestSchema, response: LedgerDriftReviewDTOSchema })
  @Post('opening-drift/:lineId/acknowledge')
  @HttpCode(200)
  @TenantWorkspace()
  reviewDrift(@Param('lineId') lineId: string, @Body(new ZodValidationPipe(LedgerDriftReviewRequestSchema)) body: LedgerDriftReviewRequest): Promise<LedgerDriftReviewDTO> {
    return this.openings.review(tenantContext(), lineId, body);
  }

  /** POST cutover: ledger_manage_settings; quiesces, re-checks every live opening and sets the (frozen) cut-over date. 409 cutover_opening_stale (lists accounts) / cutover_frozen */
  @Contract({ body: LedgerCutoverRequestSchema, response: LedgerCutoverResultSchema })
  @Post('cutover')
  @HttpCode(200)
  @TenantWorkspace()
  cutOver(@Body(new ZodValidationPipe(LedgerCutoverRequestSchema)) body: LedgerCutoverRequest): Promise<LedgerCutoverResult> {
    return this.cutover.cutOver(tenantContext(), body);
  }

  /** POST balances/verify: ledger_manage_settings; recomputes the balance cache from the lines, repairs it, audits `ledger.balances.rebuilt` only when it had drifted. Postings wait while it runs. */
  @Contract({ response: LedgerBalanceVerifyResultSchema })
  @Post('balances/verify')
  @HttpCode(200)
  @TenantWorkspace()
  verifyBalances(): Promise<LedgerBalanceVerifyResult> {
    return this.balanceVerify.verifyAsAdmin(tenantContext());
  }
}
