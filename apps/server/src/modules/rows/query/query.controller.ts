import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { type ListRowsParams, ListRowsParamsSchema, type ListRowsResult, ListRowsResultSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { RateLimit } from '../../../common/rate-limit';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { QueryService } from './query.service';
import type { Response } from 'express';
import { streamCsv } from './export';
import { type FacetParams, FacetParamsSchema, type FacetResult, FacetResultSchema, type GlobalSearchParams, GlobalSearchParamsSchema, type SearchHitDTO, SearchHitDTOSchema } from '@wb/types';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { parseGlobalSearchParams } from './global-search';
import { QUERY_RATE_LIMITS } from './rate-limits';

/**
 * 02 §3 RowsModule (B): the query endpoints. `LIMITS.pageSizeMax` (500) is enforced here (`parseListRowsParams` inside
 * `QueryService.listForRequest`; `QueryService.list` itself trusts its caller so L can pass up to 5000).
 * `@Contract` (N) documents each route in `/v1/openapi.json` (metadata only: it does not validate responses); the CSV
 * export is documented as a string body because `@Contract` has no non-JSON media type. `@RateLimit` covers the
 * expensive reads (`rate-limits.ts`).
 */
/** (Task 15a) The five heavy reads may run on a read replica (`withTenantRead`, read-your-writes via `x-wb-min-lsn`). */
const REPLICA_OK = { read: 'replica-ok' } as const;

@Controller('v1')
export class QueryController {
  constructor(private readonly query: QueryService) {}

  /** GET /v1/tables/:id/rows: `t:view` (`viewAs`: + `manage_access`) → ListRowsResult; `invalid_filter`, `unknown_column`, `hidden_column`, `invalid_cursor`, `unknown_role` */
  @Get('tables/:id/rows')
  @Contract({ query: ListRowsParamsSchema, response: ListRowsResultSchema })
  @TenantFrom('table', 'id')
  list(@Param('id') id: string, @Query(new ZodValidationPipe(ListRowsParamsSchema)) params: ListRowsParams): Promise<ListRowsResult> {
    return this.query.listForRequest(tenantContext(), id, params, REPLICA_OK);
  }

  /** GET /v1/tables/:id/facets/:columnId: cascading facet of one column → FacetResult; `invalid_filter` (not facetable), `hidden_column`, `unknown_role` */
  @Get('tables/:id/facets/:columnId')
  @Contract({ query: FacetParamsSchema, response: FacetResultSchema })
  @RateLimit('query-facets', QUERY_RATE_LIMITS.facets)
  @TenantFrom('table', 'id')
  facets(@Param('id') id: string, @Param('columnId') columnId: string, @Query(new ZodValidationPipe(FacetParamsSchema)) params: FacetParams): Promise<FacetResult> {
    return this.query.facetsForRequest(tenantContext(), id, columnId, params, 'facets', REPLICA_OK);
  }

  /** GET /v1/tables/:id/group-counts/:columnId: like facets but every filter applies and groups are ordered by value */
  @Get('tables/:id/group-counts/:columnId')
  @Contract({ query: FacetParamsSchema, response: FacetResultSchema })
  @RateLimit('query-facets', QUERY_RATE_LIMITS.facets)
  @TenantFrom('table', 'id')
  groupCounts(@Param('id') id: string, @Param('columnId') columnId: string, @Query(new ZodValidationPipe(FacetParamsSchema)) params: FacetParams): Promise<FacetResult> {
    return this.query.facetsForRequest(tenantContext(), id, columnId, params, 'groups', REPLICA_OK);
  }

  /** GET /v1/tables/:id/export: `t:export` (+ `t:view`) → `text/csv` streamed in keyset batches; a failure after the first byte aborts the transfer */
  @Get('tables/:id/export')
  @Contract({ query: ListRowsParamsSchema, response: z.string() }) // text/csv, streamed; documented as a string (no non-JSON media type in @Contract)
  @RateLimit('query-export', QUERY_RATE_LIMITS.export)
  @TenantFrom('table', 'id')
  async exportCsv(@Param('id') id: string, @Query(new ZodValidationPipe(ListRowsParamsSchema)) params: ListRowsParams, @Res() res: Response): Promise<void> {
    const { filename, chunks } = await this.query.exportCsv(tenantContext(), id, params, REPLICA_OK);
    await streamCsv(res, filename, chunks);
  }

  // The same four reads as POST, parameters in the body: a row-id list (`rowIds`, up to 1000 uuids, ~37 KB) does not fit a GET
  // query string (Node answers 431 above ~16 KB of header). Same schemas, same service calls (access scoping is the service's),
  // same rate limits; 200, nothing is created. `LsnInterceptor` reads `x-wb-min-lsn` on these too; break-glass access (GET only) has none.

  /** POST /v1/tables/:id/rows/query: the body of `GET /v1/tables/:id/rows` */
  @Post('tables/:id/rows/query')
  @HttpCode(200)
  @Contract({ body: ListRowsParamsSchema, response: ListRowsResultSchema })
  @TenantFrom('table', 'id')
  listBody(@Param('id') id: string, @Body(new ZodValidationPipe(ListRowsParamsSchema)) params: ListRowsParams): Promise<ListRowsResult> {
    return this.query.listForRequest(tenantContext(), id, params, REPLICA_OK);
  }

  /** POST /v1/tables/:id/facets/:columnId/query: the body of `GET /v1/tables/:id/facets/:columnId` */
  @Post('tables/:id/facets/:columnId/query')
  @HttpCode(200)
  @Contract({ body: FacetParamsSchema, response: FacetResultSchema })
  @RateLimit('query-facets', QUERY_RATE_LIMITS.facets)
  @TenantFrom('table', 'id')
  facetsBody(@Param('id') id: string, @Param('columnId') columnId: string, @Body(new ZodValidationPipe(FacetParamsSchema)) params: FacetParams): Promise<FacetResult> {
    return this.query.facetsForRequest(tenantContext(), id, columnId, params, 'facets', REPLICA_OK);
  }

  /** POST /v1/tables/:id/group-counts/:columnId/query: the body of `GET /v1/tables/:id/group-counts/:columnId` */
  @Post('tables/:id/group-counts/:columnId/query')
  @HttpCode(200)
  @Contract({ body: FacetParamsSchema, response: FacetResultSchema })
  @RateLimit('query-facets', QUERY_RATE_LIMITS.facets)
  @TenantFrom('table', 'id')
  groupCountsBody(@Param('id') id: string, @Param('columnId') columnId: string, @Body(new ZodValidationPipe(FacetParamsSchema)) params: FacetParams): Promise<FacetResult> {
    return this.query.facetsForRequest(tenantContext(), id, columnId, params, 'groups', REPLICA_OK);
  }

  /** POST /v1/tables/:id/export/query: the body of `GET /v1/tables/:id/export` (`text/csv`, streamed) */
  @Post('tables/:id/export/query')
  @HttpCode(200)
  @Contract({ body: ListRowsParamsSchema, response: z.string() })
  @RateLimit('query-export', QUERY_RATE_LIMITS.export)
  @TenantFrom('table', 'id')
  async exportCsvBody(@Param('id') id: string, @Body(new ZodValidationPipe(ListRowsParamsSchema)) params: ListRowsParams, @Res() res: Response): Promise<void> {
    const { filename, chunks } = await this.query.exportCsv(tenantContext(), id, params, REPLICA_OK);
    await streamCsv(res, filename, chunks);
  }

  /** GET /v1/workspaces/:ws/search: member → SearchHitDTO[]; `invalid_filter` (q 3–200), `validation_failed` (limit 1–50), 404 for an unviewable `table` */
  @Get('workspaces/:ws/search')
  @Contract({ query: GlobalSearchParamsSchema, response: z.array(SearchHitDTOSchema) })
  @RateLimit('query-search', QUERY_RATE_LIMITS.search)
  @TenantWorkspace()
  search(@Query(new ZodValidationPipe(GlobalSearchParamsSchema)) params: GlobalSearchParams): Promise<SearchHitDTO[]> {
    const { q, opts } = parseGlobalSearchParams(params);
    return this.query.globalSearch(tenantContext(), q, { ...opts, ...REPLICA_OK });
  }
}
