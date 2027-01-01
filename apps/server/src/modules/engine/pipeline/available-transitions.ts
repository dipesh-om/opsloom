import { Injectable, Logger } from '@nestjs/common';
import type { AvailableTransitionDTO } from '@wb/types';
import type { TenantContext } from '../../../common/request-context';
import { PipelineService } from './pipeline.service';

/**
 * (Task 18b) D's `AVAILABLE_TRANSITIONS` (A's `RowDetailService` status panels): per run, what the caller may fire from the run's
 * state, from `PipelineService.available` (the code behind `GET /v1/runs/:id/available-transitions`). The run ids come from
 * `RUN_SUMMARY`, which only returns runs the caller may read, so the readability check is skipped; a run that fails to load
 * contributes nothing instead of failing the row.
 */
@Injectable()
export class AvailableTransitionsImpl {
  readonly #log = new Logger(AvailableTransitionsImpl.name);

  constructor(private readonly pipeline: PipelineService) {}

  readonly provide = async (ctx: TenantContext, runIds: string[]): Promise<Record<string, AvailableTransitionDTO[]>> => {
    const out: Record<string, AvailableTransitionDTO[]> = {};
    for (const id of runIds) {
      try {
        out[id] = await this.pipeline.available(ctx, id, { knownReadable: true });
      } catch (err) {
        this.#log.warn(`no available transitions for run ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  };
}
