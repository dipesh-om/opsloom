// Pure rules of the toolbar search and of bulk actions (no React, no network), pinned by unit tests.
import { LIMITS, PlatformHttpError, type BulkResult, type ErrorCode } from "@wb/types";

/** Search terms are at least this long (Track B); a shorter one shows the hint and is not sent. */
export const SEARCH_MIN_CHARS = 3;
/** The search box applies what was typed this long after the last keystroke. */
export const SEARCH_DELAY_MS = 300;
/** The server accepts search terms up to this long. */
export const SEARCH_MAX_CHARS = 200;
export const SEARCH_HINT = "Type at least 3 characters";

export type SearchIntent =
  /** Nothing typed: no search. */
  | { kind: "clear" }
  /** 1-2 characters: no search is applied and the hint shows. */
  | { kind: "hint" }
  | { kind: "apply"; value: string };

/** What the text in the search box means for the view state (surrounding blanks do not count). */
export function searchIntent(text: string): SearchIntent {
  const t = text.trim();
  if (t.length === 0) return { kind: "clear" };
  if (t.length < SEARCH_MIN_CHARS) return { kind: "hint" };
  return { kind: "apply", value: t.slice(0, SEARCH_MAX_CHARS) };
}

/** Ids in requests of at most `size` (the server refuses more than `LIMITS.bulkMax` ids), order kept. */
export function chunkIds(ids: readonly string[], size: number = LIMITS.bulkMax): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/** The outcomes of several requests as one. */
export function mergeBulk(results: readonly BulkResult[]): BulkResult {
  return { updated: results.flatMap((r) => r.updated), failed: results.flatMap((r) => r.failed) };
}

/** A whole request that failed (no per-row answer): every row of it counts as failed with the request's message. */
export function failedChunk(ids: readonly string[], err: unknown): BulkResult {
  const code: ErrorCode = err instanceof PlatformHttpError ? err.code : "internal";
  const message = err instanceof Error && err.message ? err.message : "The request failed";
  return { updated: [], failed: ids.map((rowId) => ({ rowId, code, message })) };
}

/** Sends `ids` in requests of at most `LIMITS.bulkMax`, one after the other, and merges the answers. A request that fails as a whole fails only its rows. */
export async function runBulk(ids: readonly string[], send: (chunk: string[]) => Promise<BulkResult>): Promise<BulkResult> {
  const results: BulkResult[] = [];
  for (const chunk of chunkIds(ids)) {
    try {
      results.push(await send(chunk));
    } catch (err) {
      results.push(failedChunk(chunk, err));
    }
  }
  return mergeBulk(results);
}

/** "Updated 3, failed 0" (`verb` is "Updated" or "Archived"). */
export function bulkSummary(result: BulkResult, verb: "Updated" | "Archived" = "Updated"): string {
  return `${verb} ${result.updated.length}, failed ${result.failed.length}`;
}

/** One line per failed row: "<row label>: <message>" (the row id when its label is unknown). */
export function failureLines(result: BulkResult, labelOf: (rowId: string) => string | undefined): { rowId: string; text: string }[] {
  return result.failed.map((f) => ({ rowId: f.rowId, text: `${labelOf(f.rowId) ?? f.rowId}: ${f.message}` }));
}
