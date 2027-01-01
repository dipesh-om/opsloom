// Pure rules of the bulk transition action (CE-O1; no React, no network), pinned by unit tests.
import { PlatformHttpError, type BulkTransitionRequest, type BulkTransitionResult, type ErrorCode, type RowDetailDTO } from "@wb/types";
import { chunkIds } from "./bulk.ts";

/** One thing the bulk bar can fire: a transition of one workflow, offered by the first selected row. */
export interface BulkTransitionOption {
  workflowId: string;
  workflowName: string;
  key: string;
  name: string;
  /** The form to fill once for every row; null for a transition without one. */
  formVersionId: string | null;
}

/**
 * The transitions the first selected row may fire, per workflow. A transition with a form is offered only when the builder marked
 * it bulk-capable (its form has no per-row field): the dialog then shows the form once and the values go to every row. Every other
 * row is still checked by the server, which reports the rows that cannot take it.
 */
export function bulkTransitionOptions(detail: Pick<RowDetailDTO, "statuses">): BulkTransitionOption[] {
  return detail.statuses.flatMap((s) =>
    s.available
      .filter((t) => t.formVersionId === null || t.bulkCapable)
      .map((t) => ({ workflowId: s.workflowId, workflowName: s.run?.workflowName ?? s.workflowId, key: t.key, name: t.name, formVersionId: t.formVersionId })),
  );
}

/** How many of the selected rows the dialog reads to offer transitions (a row the caller cannot act on offers none). */
export const BULK_TRANSITION_PROBE = 5;

/** The transitions open to any of the probed rows, once each. */
export function bulkTransitionOptionsOf(details: readonly Pick<RowDetailDTO, "statuses">[]): BulkTransitionOption[] {
  const seen = new Set<string>();
  return details.flatMap(bulkTransitionOptions).filter((o) => {
    const k = `${o.workflowId}:${o.key}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function mergeBulkTransition(results: readonly BulkTransitionResult[]): BulkTransitionResult {
  return { fired: results.flatMap((r) => r.fired), failed: results.flatMap((r) => r.failed) };
}

/** A whole request that failed (no per-row answer): each of its rows counts as failed with the request's message. */
export function failedTransitionChunk(ids: readonly string[], err: unknown): BulkTransitionResult {
  const code: ErrorCode = err instanceof PlatformHttpError ? err.code : "internal";
  const message = err instanceof Error && err.message ? err.message : "The request failed";
  return { fired: [], failed: ids.map((rowId) => ({ rowId, runId: null, code, message })) };
}

/** Sends `ids` in requests of at most `LIMITS.bulkMax`, one after the other, and merges the per-row answers. */
export async function runBulkTransition(ids: readonly string[], send: (chunk: string[]) => Promise<BulkTransitionResult>): Promise<BulkTransitionResult> {
  const results: BulkTransitionResult[] = [];
  for (const chunk of chunkIds(ids)) {
    try {
      results.push(await send(chunk));
    } catch (err) {
      results.push(failedTransitionChunk(chunk, err));
    }
  }
  return mergeBulkTransition(results);
}

/**
 * The `invalid_form` of a request the server refused as a whole (the shared form is checked once, before any row moves), or null
 * for any other failure. Nothing fired, so the dialog shows its field errors on the form and stays open.
 */
export function wholeBatchFormError(err: unknown): PlatformHttpError | null {
  return err instanceof PlatformHttpError && err.code === "invalid_form" ? err : null;
}

export const bulkTransitionSummary = (r: BulkTransitionResult, name: string): string => `${name}: ${r.fired.length} done, ${r.failed.length} not done`;

/** One line per row that was not fired: "<row label>: <message>". */
export function transitionFailureLines(r: BulkTransitionResult, labelOf: (rowId: string) => string | undefined): { rowId: string; text: string }[] {
  return r.failed.map((f) => ({ rowId: f.rowId, text: `${labelOf(f.rowId) ?? f.rowId}: ${f.message}` }));
}

/**
 * "Retry failed rows": re-sends only the rows `prev` reported failed (the caller reuses the first request's key and body, so a
 * row whose answer was lost replays its stored result instead of firing twice) and merges: what fired before stays fired.
 */
export async function retryFailedTransitions(prev: BulkTransitionResult, send: (chunk: string[]) => Promise<BulkTransitionResult>): Promise<BulkTransitionResult> {
  const again = await runBulkTransition(prev.failed.map((f) => f.rowId), send);
  return mergeBulkTransition([{ fired: prev.fired, failed: [] }, again]);
}

export type BulkTransitionSend = (chunk: string[]) => Promise<BulkTransitionResult>;

/** What the first Apply fixed: the transition, the shared reason, the row versions the caller saw, and the batch key. */
export interface BulkTransitionPlan {
  tableId: string;
  transition: string;
  workflowId: string;
  reason: string;
  /** The shared form's values (omitted for a transition without a form). */
  input?: Record<string, unknown>;
  versions: ReadonlyMap<string, number>;
  batchKey: string;
}

/**
 * The request sender for one dialog: every call (first Apply, each chunk, "Retry failed rows") posts the plan's fixed body
 * fields under the plan's one `Idempotency-Key`, so a retry re-sends only the rows it lists and the server replays the ones
 * that already committed.
 */
export function bulkTransitionSender(
  post: (path: string, body: BulkTransitionRequest, opts: { idempotencyKey: string }) => Promise<BulkTransitionResult>,
  plan: BulkTransitionPlan,
): BulkTransitionSend {
  return (chunk) => {
    const expectedVersions: Record<string, number> = {};
    for (const id of chunk) {
      const v = plan.versions.get(id);
      if (v !== undefined) expectedVersions[id] = v;
    }
    const body: BulkTransitionRequest = {
      workflowId: plan.workflowId,
      rowIds: chunk,
      ...(Object.keys(expectedVersions).length > 0 ? { expectedVersions } : {}),
      ...(plan.input ? { input: plan.input } : {}),
      ...(plan.reason ? { reason: plan.reason } : {}),
    };
    return post(`/v1/tables/${plan.tableId}/transitions/${plan.transition}/bulk`, body, { idempotencyKey: plan.batchKey });
  };
}

/** One run at a time: a second call while one is in flight (a double click, a press during the async form check) does nothing. */
export function singleFlight() {
  let busy = false;
  return async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (busy) return undefined;
    busy = true;
    try {
      return await fn();
    } finally {
      busy = false;
    }
  };
}

/**
 * The Idempotency-Key for an Apply: an identical body (same transition, reason, values, versions) keeps the key, so a replay
 * answers from what already committed; a changed body gets a fresh key, so it is never mistaken for the old request.
 * "Retry failed rows" does not call this: it reuses the stored key.
 */
export function nextBatchKey(prev: { key: string; body: string } | null, body: unknown, mint: () => string): { key: string; body: string } {
  const text = JSON.stringify(body);
  return prev && prev.body === text ? prev : { key: mint(), body: text };
}
