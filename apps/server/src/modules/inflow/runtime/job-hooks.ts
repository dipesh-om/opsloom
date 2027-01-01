import { Injectable } from '@nestjs/common';

/** What a worker tells `InflowJobHooks.afterPerform`: the message whose `perform` just returned. */
export interface InflowPerformInfo {
  kind: 'inflow.page' | 'inflow.csv_chunk';
  runId: string;
  pageNo: number;
}

/**
 * Track E Task 8b: test-only seams of the Inflow workers (never set in production code; `undefined` does nothing).
 * `afterPerform` runs after `perform` returned its fetched page and before `finish`: a throw is a failed attempt of the
 * delivery (N retries the message with backoff and the page is fetched again by its stored cursor). A worker that dies
 * between `perform` and `finish` with no attempt recorded is `JobsRunner.testHooks.beforeFinish`. Task 12's CSV chunk worker calls it too.
 */
@Injectable()
export class InflowJobHooks {
  afterPerform?: (info: InflowPerformInfo) => Promise<void> | void;
}
