import { Injectable, Logger } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { afterCommit } from '../../../db/after-commit';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { RealtimeService } from '../../realtime/realtime.service';

/**
 * Tells the workspace's Inflow channel that a run changed (`inflow_run_changed`, id only; clients refetch), AFTER the
 * transaction that changed it committed (Track N's `afterCommit`): a rolled-back page or cancel sends nothing. One push
 * per (transaction, run) however often the run is announced in that transaction (a page that starts, pauses and ends a
 * run, or several handlers of one job), so the job never holds its slot for more than one broadcast per run.
 *
 * Best-effort like every afterCommit callback: a crash between commit and push loses it and a failed broadcast is only
 * logged (`RealtimeService` swallows it; anything else is logged here without the error text, which could echo data),
 * never failing or retrying the committed work. The commit LSN is `db.lastCommitLsn()` read when the callback runs (Rev 7
 * H3): a request transaction (`cancel`) has it, a job's `withWorker` transaction tracks none, so it is `null` there.
 */
@Injectable()
export class InflowRunNotifier {
  readonly #logger = new Logger('InflowRunNotify');
  // per transaction object (entries die with it): the runs whose push is already registered
  readonly #registered = new WeakMap<object, Set<string>>();

  constructor(
    private readonly realtime: RealtimeService,
    private readonly db: DbService,
  ) {}

  /** Registers the push for `runId` on `tx` unless this transaction already did. Synchronous: nothing is sent yet. */
  notifyRun(tx: Transaction<DB>, ws: string, runId: string): void {
    const key = `${ws}:${runId}`;
    const done = this.#registered.get(tx) ?? new Set<string>();
    if (done.has(key)) return;
    const ok = afterCommit(tx, async () => {
      try {
        await this.realtime.notifyInflowRun(ws, runId, this.db.lastCommitLsn());
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        this.#logger.warn({ workspace_id: ws, run_id: runId, code: typeof code === 'string' ? code : undefined }, 'inflow_run_changed push failed');
      }
    });
    if (!ok) {
      // not a DbService transaction: no commit hook to hang the push on, so it is skipped (never sent early)
      this.#logger.warn({ workspace_id: ws, run_id: runId }, 'inflow_run_changed push skipped: transaction has no afterCommit hook');
      return;
    }
    done.add(key);
    this.#registered.set(tx, done);
  }
}
