import type { PipelineContext } from './pipeline-context';

/**
 * Test seams of the pipeline (Task 12). Nothing in the application module provides this token: `PipelineService` looks it
 * up lazily (`ModuleRef.get(..., {strict: false})`) and a test app provides it through `createTestApp({providers})`, so a
 * production process never has a hook.
 */
export interface PipelineHooks {
  /**
   * Runs after stages 1-4b of every attempt and before the commit stage takes its locks: a test edits the row (or cancels
   * the run) here to prove the commit's `seen` comparison, the one retry and `row_changed`.
   */
  afterPreCommit?: (p: PipelineContext) => Promise<void>;
  /**
   * Runs inside the commit transaction between the read-only plan of the effects' targets and the locks (Rev 7 H10): a test
   * makes a change the row `version` cannot see (a raw write that leaves it alone) to prove effect conditions and values
   * are evaluated over the LOCKED data, not what was read before the locks.
   */
  afterPlan?: (p: PipelineContext) => Promise<void>;
  /**
   * Runs inside the commit transaction right after `RowWriter.lockRows` and the run locks, before any condition is evaluated,
   * any value rendered or any write made: a test proves the locks come first (Task 12c).
   */
  afterLock?: (p: PipelineContext) => Promise<void>;
  /** Lowers the pipeline deadline (`PIPELINE_DEADLINE_MS`, 20 s) for a test that cannot wait that long (Task 12c). */
  deadlineMs?: number;
}

export const PIPELINE_HOOKS = Symbol('PIPELINE_HOOKS');
