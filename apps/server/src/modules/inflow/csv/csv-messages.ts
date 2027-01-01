import { z } from 'zod';

/**
 * The page cursor of a CSV run, stored in `inflow_run_pages.cursor` (one row per chunk, so a redelivered message reads
 * the same offset and the chunk commits once). `path` and `hasHeader` are fixed at the import request and travel with
 * every chunk; `delimiter` is null until page 0 detects it from the first line; `headers` are null until the first chunk
 * normalises them; `offset` is the byte the chunk starts at (`Range: bytes=<offset>-`); `line` the lines before it.
 */
export const CsvCursorSchema = z.object({
  path: z.string().min(1),
  hasHeader: z.boolean(),
  delimiter: z.enum([',', ';', '\t', '|']).nullable(),
  headers: z.array(z.string()).nullable(),
  offset: z.number().int().min(0),
  line: z.number().int().min(0),
  /** (CE-M6) The object's storage generation and size when the import (or dry run) was started: a later read refuses a replaced file. Absent on a cursor from before the pin; `generation` null on a store with none (size alone is compared). */
  generation: z.string().nullable().optional(),
  size: z.number().int().min(0).optional(),
});
export type CsvCursor = z.infer<typeof CsvCursorSchema>;

/** Whether the stored object is still the one the cursor pinned (always true for a cursor with no pin). */
export function csvPinMatches(pin: Pick<CsvCursor, 'generation' | 'size'>, info: { size: number; generation: string | null }): boolean {
  if (pin.size !== undefined && pin.size !== info.size) return false;
  if (pin.generation !== undefined && pin.generation !== null && pin.generation !== info.generation) return false;
  return true;
}

/** The message of chunk `pageNo` of a CSV run (E-internal payload; no `jobs` row, so `jobId` is '' and the page ledger fences re-runs). */
export const csvChunkMessage = (workspaceId: string, syncId: string, runId: string, pageNo: number, priorFailures = 0) => ({
  workspaceId,
  kind: 'inflow.csv_chunk' as const,
  jobId: '',
  idempotencyKey: `${runId}:csv:${pageNo}`,
  depth: 0,
  rootRunId: null,
  payload: priorFailures > 0 ? { syncId, runId, pageNo, priorFailures } : { syncId, runId, pageNo },
});
