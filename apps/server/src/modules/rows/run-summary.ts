import { Injectable } from '@nestjs/common';
import type { RunSummaryDTO } from '@wb/types';
import type { TenantContext } from '../../common/request-context';
import type { RunStepHistoryPage, RunSummaryPort } from './ports';

/**
 * Default `RUN_SUMMARY` (Rev 7 H10, decision A owns until D's `EngineModule` rebinds it): no runs anywhere, every
 * chain depth 0 with no root run. `modules/rows/**` never reads the engine's run table (pinned by `no-run-reads.spec.ts`);
 * this is the one place A stands in for D's real run data until Wave 2.
 */
@Injectable()
export class NullRunSummary implements RunSummaryPort {
  async latestByRows(_ctx: TenantContext, _tableId: string, _rowIds: string[]): Promise<Record<string, Record<string, RunSummaryDTO[]>>> {
    return {};
  }

  async chain(_ctx: TenantContext, _runId: string): Promise<{ depth: number; rootRunId: string | null }> {
    return { depth: 0, rootRunId: null };
  }

  async history(_ctx: TenantContext, _tableId: string, _rowId: string, _statusColumnId: string, _page: { cursor?: string; limit: number }): Promise<RunStepHistoryPage> {
    return { items: [], nextCursor: null };
  }
}
