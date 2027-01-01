// The dry-run preview of a sync (POST /v1/inflow/syncs/:id/preview): what is sent and how the answer is laid out. Pure.
// UX only: the preview is what the server would map right now; a real run recomputes everything, and nothing here is written.
import type { InflowSyncInput, SyncPreviewDTO, SyncPreviewRequest } from "@wb/types";

export const NOTHING_WRITTEN = "This is a dry run: Nothing was written. No rows were added or changed, no run was recorded and the cursor did not move. A real run recomputes everything.";

/**
 * The request body: nothing for the saved sync; `overrides` to preview edits that are not saved yet (the server maps with them
 * without storing them); `csvPath` for a file that was uploaded. An empty overrides object is left out.
 */
export function previewRequest(o: { overrides?: Partial<InflowSyncInput>; csvPath?: string }): SyncPreviewRequest {
  const req: SyncPreviewRequest = {};
  if (o.overrides && Object.keys(o.overrides).length > 0) req.overrides = o.overrides;
  if (o.csvPath !== undefined) req.csvPath = o.csvPath;
  return req;
}

export type PreviewSummary = { rows: number; skipped: number; withErrors: number; cellErrors: number; ok: number };

export function previewSummary(dto: SyncPreviewDTO): PreviewSummary {
  let skipped = 0;
  let withErrors = 0;
  let cellErrors = 0;
  for (const r of dto.rows) {
    if (r.skipped) {
      skipped++;
      continue;
    }
    const n = Object.keys(r.errors).length;
    if (n > 0) withErrors++;
    cellErrors += n;
  }
  return { rows: dto.rows.length, skipped, withErrors, cellErrors, ok: dto.rows.length - skipped - withErrors };
}

/**
 * The columns to show: those the preview mentions (the server strips columns the caller cannot see), in the table's order,
 * then any other key under its own name.
 */
export function previewColumns(dto: SyncPreviewDTO, columns: { key: string; label: string }[]): { key: string; label: string }[] {
  const seen = new Set<string>();
  for (const r of dto.rows) {
    for (const k of Object.keys(r.values)) seen.add(k);
    for (const k of Object.keys(r.errors)) seen.add(k);
  }
  const known = columns.filter((c) => seen.has(c.key));
  const knownKeys = new Set(columns.map((c) => c.key));
  const other = [...seen].filter((k) => !knownKeys.has(k)).map((k) => ({ key: k, label: k }));
  return [...known.map((c) => ({ key: c.key, label: c.label })), ...other];
}

const CELL_MAX = 120;

/** A value as short text: a dash for nothing, JSON for lists and objects. Rendered as escaped text only. */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return "-";
  const s = typeof v === "string" ? v : typeof v === "object" ? (JSON.stringify(v) ?? "-") : String(v);
  return s.length > CELL_MAX ? `${s.slice(0, CELL_MAX)}…` : s;
}

const SAMPLE_MAX_RECORDS = 20;

/** The sample records a webhook sync is previewed with: one JSON object or a list of up to 20. */
export function parseSample(text: string): { ok: true; sample: unknown[] } | { ok: false; error: string } {
  if (text.trim() === "") return { ok: false, error: "Paste one JSON object or a list of them." };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, error: "That is not valid JSON." };
  }
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0) return { ok: false, error: "The list is empty." };
  if (list.length > SAMPLE_MAX_RECORDS) return { ok: false, error: `Use at most ${SAMPLE_MAX_RECORDS} records.` };
  if (list.some((r) => typeof r !== "object" || r === null || Array.isArray(r))) return { ok: false, error: "Every record must be a JSON object." };
  return { ok: true, sample: list };
}

/** A preview cell for a matched value: the reference as written, and the row it found when it found one. */
export function matchText(m: { from: string; display: string | null }): string {
  return m.display === null ? m.from : `${m.from} → ${m.display}`;
}
