import { createHash } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import type {
  BulkTransitionRequest,
  BulkTransitionResult,
  RunSummaryDTO,
  TransitionRequest,
  TransitionResult,
} from "@wb/types";
import { TransitionResultSchema } from "@wb/types";
import { PlatformError } from "../../common/errors";
import {
  getRequestContext,
  runWithRequestContext,
  type RequestContext,
  type TenantContext,
} from "../../common/request-context";
import { DbService } from "../../db/db.service";
import { EngineService } from "../engine/engine.service";
import {
  IdempotencyService,
  IdempotentReplay,
  idempotencyInProgress,
  idempotencyMismatch,
  setIdempotencyState,
  type StoredRequest,
} from "../idempotency/idempotency.service";
import { requestHash } from "../idempotency/request-hash";
import { RUN_SUMMARY, type RunSummaryPort } from "../rows/ports";
import { AuditService } from "../workspace/audit.service";

/** The shared fields of one row's fire (everything but the run it addresses). */
type RowBody = Pick<
  TransitionRequest,
  "input" | "confirmWarnings" | "expectedVersion"
>;

/**
 * CE-O1 bulk transitions: `POST /v1/tables/:tableId/transitions/:key/bulk`.
 *
 * The batch is NOT one transaction: every row is one ordinary `EngineService.fire` (the single-run pipeline, so stage 1
 * access, four-eyes, row scope, checks, the commit's `seen` comparison and the run lock all apply per row, exactly as for
 * `POST /v1/runs/:runId/transitions/:key`). A failing row is reported and nothing else is undone, and a row that committed
 * stays committed whatever the rest do (no partial-failure data loss).
 *
 * Idempotency: the caller's `Idempotency-Key` (required) derives one key per run, bound in that row's commit transaction by
 * the engine, with the row's own request hash. A retry of the whole batch therefore replays the rows that committed (their
 * stored result, nothing fires twice) and runs only the rest; the same key with another body or transition is a per-row
 * `idempotency_mismatch`.
 *
 * Authorization: only runs `RUN_SUMMARY` returns are addressed, and it lists only runs the caller may read; a row without a
 * readable run is `not_found`, indistinguishable from a missing row (no existence oracle).
 *
 * One shared form: `input` is the form's values, entered once. They are checked once against the form before any row moves (a
 * form that is not valid is `422 invalid_form` for the whole batch, nothing fired, nothing stored); a transition with a form that
 * is not bulk-capable refuses its row alone. Each row is then fired with the same values as that row's form submission, so the
 * per-row checks run again with the row in scope and each row's history entry carries the shared values.
 *
 * Audit: besides the per-row history/audit the pipeline writes, one `transition.bulk` entry records the actor, workflow,
 * transition, shared reason and the per-row outcome ids.
 */
/** Bulk batches one actor may have running at once (each is up to 500 sequential fires); more is `rate_limited`. */
export const BULK_TRANSITION_CONCURRENCY = 2;

@Injectable()
export class BulkTransitionsService {
  /** in-flight batches per workspace and actor, in this process */
  readonly #inflight = new Map<string, number>();
  readonly #logger = new Logger("BulkTransitionsService");

  constructor(
    private readonly engine: EngineService,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    private readonly db: DbService,
    @Inject(RUN_SUMMARY) private readonly runs: RunSummaryPort,
  ) {}

  async fire(
    ctx: TenantContext,
    tableId: string,
    key: string,
    req: BulkTransitionRequest,
    batchKey: string,
  ): Promise<BulkTransitionResult> {
    const slot = `${ctx.workspaceId}:${ctx.actor.userId ?? ctx.actor.kind}`;
    const running = this.#inflight.get(slot) ?? 0;
    if (running >= BULK_TRANSITION_CONCURRENCY)
      throw new PlatformError(
        "rate_limited",
        "Too many bulk transitions are running; wait for one to finish and retry with the same key",
      );
    this.#inflight.set(slot, running + 1);
    try {
      return await this.#fireBatch(ctx, tableId, key, req, batchKey);
    } finally {
      const left = (this.#inflight.get(slot) ?? 1) - 1;
      if (left <= 0) this.#inflight.delete(slot);
      else this.#inflight.set(slot, left);
    }
  }

  async #fireBatch(
    ctx: TenantContext,
    tableId: string,
    key: string,
    req: BulkTransitionRequest,
    batchKey: string,
  ): Promise<BulkTransitionResult> {
    const replayed: string[] = [];
    const rowIds = [...new Set(req.rowIds.map((r) => r.toLowerCase()))];
    const byRow = await this.runs.latestByRows(ctx, tableId, rowIds);
    const versions = new Map(
      Object.entries(req.expectedVersions ?? {}).map(([id, v]) => [
        id.toLowerCase(),
        v,
      ]),
    );
    const result: BulkTransitionResult = { fired: [], failed: [] };

    // one shared form: checked once, before any row moves (a form that is not valid refuses the whole batch)
    const runs = new Map(rowIds.map((rowId) => [rowId, this.#runOf(byRow[rowId], req.workflowId)] as const));
    const refused = await this.engine.checkSharedForm(ctx, [...runs.values()].flatMap((r) => (r ? [r.id] : [])), key, req.input ?? {});

    for (const rowId of rowIds) {
      const run = runs.get(rowId) ?? null;
      if (!run) {
        result.failed.push({
          rowId,
          runId: null,
          code: "not_found",
          message: "Not found",
        });
        continue;
      }
      const noBulk = refused.get(run.id);
      if (noBulk !== undefined) {
        result.failed.push({ rowId, runId: run.id, code: "validation_failed", message: noBulk });
        continue;
      }
      try {
        const expected = versions.get(rowId);
        const body: RowBody = {
          input: req.input ?? {},
          ...(req.confirmWarnings !== undefined
            ? { confirmWarnings: req.confirmWarnings }
            : {}),
          ...(expected !== undefined ? { expectedVersion: expected } : {}),
        };
        const { out, wasReplay } = await this.#fireOne(ctx, run.id, key, body, batchKey, req.reason);
        if (wasReplay) replayed.push(run.id);
        result.fired.push({
          rowId,
          runId: run.id,
          state: out.run.state?.key ?? null,
        });
      } catch (err) {
        const pe = err instanceof PlatformError ? err : null;
        if (!pe)
          this.#logger.warn(
            `bulk fire of run ${run.id} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        result.failed.push({
          rowId,
          runId: run.id,
          code: pe?.code ?? "internal",
          message: pe?.message ?? "Internal error",
        });
      }
    }

    await this.#audit(ctx, tableId, key, req, rowIds.length, result, replayed);
    return result;
  }

  /** The newest run of `workflowId` on the row (a row's runs are listed per status column, newest first). */
  #runOf(
    byColumn: Record<string, RunSummaryDTO[]> | undefined,
    workflowId: string,
  ): RunSummaryDTO | null {
    const mine = Object.values(byColumn ?? {})
      .flat()
      .filter((r) => r.workflowId === workflowId);
    mine.sort((a, b) =>
      a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0,
    );
    return mine[0] ?? null;
  }

  /** `bulk:` + a hash of (batch key, run): valid for the `request_idempotency.key` check whatever the caller's key length. */
  #rowKey(batchKey: string, runId: string): string {
    return `bulk:${createHash("sha256").update(`${batchKey}\n${runId}`).digest("hex").slice(0, 48)}`;
  }

  /**
   * One row in its own request scope: `IdempotencyService.bind` keeps its state per request context, so each row gets a
   * copy of the batch's context with a state of its own (the shared access cache stays shared).
   */
  async #fireOne(
    ctx: TenantContext,
    runId: string,
    key: string,
    body: RowBody,
    batchKey: string,
    reason: string | undefined,
  ): Promise<{ out: TransitionResult; wasReplay: boolean }> {
    const parent = getRequestContext();
    const child: RequestContext = { ...parent };
    const rowKey = this.#rowKey(batchKey, runId);
    const hash = requestHash(
      "POST",
      `/v1/runs/${runId}/transitions/${key}`,
      // the shared reason is part of what the caller asked for: a retry under the same key with another reason is a mismatch
      reason === undefined ? body : { ...body, reason },
    );
    setIdempotencyState(child, {
      route: "transitions.bulk",
      key: rowKey,
      requestHash: hash,
      responseSchema: TransitionResultSchema,
      responseStatus: () => 200,
      bound: false,
    });
    try {
      return await runWithRequestContext(child, async () => {
        const stored = await this.idempotency.lookup(ctx, rowKey);
        if (stored) return { out: this.#replay(stored, hash), wasReplay: true };
        try {
          const out = await this.engine.fire(
            ctx,
            runId,
            key,
            body as TransitionRequest,
            { idempotencyKey: rowKey },
          );
          return { out, wasReplay: false };
        } catch (err) {
          if (err instanceof IdempotentReplay)
            return { out: this.#replay(err.stored, hash), wasReplay: true };
          throw err;
        }
      });
    } finally {
      // the batch answers with the highest commit LSN of its writes (read-your-writes for the client's next read)
      if (child.lastCommitLsn !== undefined)
        parent.lastCommitLsn = child.lastCommitLsn;
      if (child.usedWriteTx) parent.usedWriteTx = true;
    }
  }

  #replay(stored: StoredRequest, hash: string): TransitionResult {
    if (stored.requestHash !== hash) throw idempotencyMismatch();
    if (stored.status !== "done") throw idempotencyInProgress();
    return TransitionResultSchema.parse(stored.response);
  }

  async #audit(
    ctx: TenantContext,
    tableId: string,
    key: string,
    req: BulkTransitionRequest,
    requested: number,
    result: BulkTransitionResult,
    replayed: string[],
  ): Promise<void> {
    // not swallowed: the rows are committed, so a failure answers 5xx and the client's retry replays them and writes the entry
    await this.db.withTenant(ctx, (tx) =>
      this.audit.write(tx, ctx, {
        action: "transition.bulk",
        targetType: "table",
        targetId: tableId,
        data: {
          transition: key,
          workflowId: req.workflowId,
          reason: req.reason ?? null,
          requested,
          firedRunIds: result.fired.map((f) => f.runId),
          // of the fired runs, the ones a retry answered from the stored result (they fired in an earlier request)
          replayedRunIds: replayed,
          failed: result.failed.map((f) => ({ rowId: f.rowId, code: f.code })),
        },
      }),
    );
  }
}
