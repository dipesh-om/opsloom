import { Logger } from '@nestjs/common';
import { PlatformError } from '../../common/errors';
import type { AuditExportFormat } from '@wb/types';
import { sql } from 'kysely';
import { csvLine, csvText } from '../rows/query/csv';

// SP1-05: the shared half of the workspace and platform audit exports. Pure text formatting plus the chunk generator;
// the two services supply how a page is read and how the export is audited.

export const AUDIT_EXPORT_MAX_ROWS = 1_000_000;
export const AUDIT_EXPORT_BATCH = 500;
/**
 * (SP1-05a) What the synchronous route serves. The hard ceiling above is for the async job (SP1-05b). A field, not a bare constant,
 * so a test can lower it instead of inserting 50,000 rows.
 */
export const AUDIT_EXPORT_LIMITS = { syncMaxRows: 50_000 };

/**
 * (SP1-05b) The background export. Fields, not constants, so a test can lower them. The finished file is kept in the database (the
 * retention purge is held), so it is bounded twice: per file, and per workspace over all unexpired files.
 */
export const AUDIT_EXPORT_JOB_LIMITS = {
  maxFileBytes: 200 * 1024 * 1024,
  maxWorkspaceBytes: 1024 * 1024 * 1024,
  /** days a finished file can be downloaded */
  retentionDays: 7,
  /** pages (of AUDIT_EXPORT_BATCH rows) one queue message reads before it hands the rest to a new message */
  pagesPerMessage: 20,
  /** an unfinished job nobody touched for this long is reported as failed ("abandoned") */
  staleSeconds: 30 * 60,
};

/** The refusal for a range with more rows than the synchronous export serves: says what to do, echoes no filter value. */
export const auditExportTooLarge = (max: number): PlatformError =>
  new PlatformError('validation_failed', `More than ${max} rows match: narrow the date range (or add a filter) and export again. Larger exports will come as a background job.`, {
    max,
    fields: [{ path: ['from'], message: `Narrow the range: at most ${max} rows can be exported at once` }],
  });

/** The refusal for a background export of more than the ceiling. */
export const auditExportOverCeiling = (max: number): PlatformError =>
  new PlatformError('validation_failed', `More than ${max} rows match: narrow the date range (or add a filter) and export again.`, {
    max,
    fields: [{ path: ['from'], message: `Narrow the range: at most ${max} rows can be exported` }],
  });

/** The header and one cell per column; cells are free text, so each goes through the spreadsheet formula guard. */
export interface AuditExportColumn<T> {
  header: string;
  cell(row: T): string | null;
}

export const auditContentType = (format: AuditExportFormat): string => (format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'text/csv; charset=utf-8');

/** `<kind>-audit-<from>-<to>.<ext>` with the two dates (UTC, day precision): no request text reaches the header. */
export function auditFilename(kind: 'workspace' | 'platform', from: string, to: string, format: AuditExportFormat): string {
  const day = (iso: string): string => new Date(iso).toISOString().slice(0, 10).replaceAll('-', '');
  return `${kind}-audit-${day(from)}-${day(to)}.${format}`;
}

/** One batch as text: CSV lines (header first when `header`), or one JSON object per line. */
export function auditChunk<T>(rows: readonly T[], format: AuditExportFormat, columns: readonly AuditExportColumn<T>[], header: boolean): string {
  if (format === 'jsonl') return rows.map((r) => `${JSON.stringify(r)}\n`).join('');
  const head = header ? csvLine(columns.map((c) => c.header)) : '';
  return head + rows.map((r) => csvLine(columns.map((c) => csvText(c.cell(r) ?? '')))).join('');
}

export interface AuditExportPlan<T> {
  format: AuditExportFormat;
  columns: readonly AuditExportColumn<T>[];
  /** The next page after `after` (null = from the start), newest first, already trimmed to the range; `next` null on the last page. */
  page(after: string | null): Promise<{ rows: T[]; next: string | null }>;
  /** Writes the audit entry. `complete` is false for an export that stopped early. Only counts, never a cell or a filter value. */
  audit(rows: number, complete: boolean): Promise<void>;
  /** Stops the export once more rows than this were read (the transfer fails; the entry says it was incomplete). */
  maxRows: number;
}

/**
 * The export as text chunks. Same contract as the table export: a batch is one short transaction (the plan's `page`), the
 * entry is written after the last batch (a failing write fails the transfer: no export without a trail), and an export
 * that stops early still records the rows handed out with `complete: false`.
 */
export async function* auditExportChunks<T>(p: AuditExportPlan<T>): AsyncGenerator<string, void, void> {
  let after: string | null = null;
  let sent = 0;
  let first = true;
  let audited = false;
  try {
    for (;;) {
      const { rows, next } = await p.page(after);
      if (sent + rows.length > p.maxRows) throw new Error(`audit export is over ${p.maxRows} rows`);
      const text = auditChunk(rows, p.format, p.columns, first);
      first = false;
      if (text) {
        sent += rows.length; // before the yield: a consumer that stops here has this batch
        yield text;
      }
      if (next === null) break;
      after = next;
    }
    audited = true;
    await p.audit(sent, true);
  } finally {
    if (!audited && sent > 0) {
      await p.audit(sent, false).catch((err: unknown) => {
        new Logger('AuditExport').error(`partial export audit failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }
}

/**
 * Reads the first chunk now, so a bad request or a failing first batch is a normal error response, and returns the whole
 * export as one generator again. Closing the returned generator closes the underlying one, even if it was never started.
 */
export async function primed(chunks: AsyncGenerator<string, void, void>): Promise<AsyncGenerator<string, void, void>> {
  const first = await chunks.next();
  return (async function* () {
    try {
      if (!first.done) yield first.value;
      yield* chunks;
    } finally {
      await chunks.return(); // also when the consumer is gone before it reads anything: the inner finally writes the incomplete entry
    }
  })();
}

export interface AuditExportFilters {
  from: string;
  to: string;
  action?: string | null;
  actor?: string | null;
  target?: string | null;
}

/** The viewer's filters over `audit_log` of one workspace, inside the range, optionally after a keyset position (newest first). */
export function auditExportWhere(workspaceId: string, f: AuditExportFilters, after: { at: string; id: string } | null) {
  const where = [sql`workspace_id = ${workspaceId}::uuid`, sql`created_at >= ${f.from}::timestamptz`, sql`created_at <= ${f.to}::timestamptz`];
  if (f.action) where.push(f.action.endsWith('.') ? sql`starts_with(action, ${f.action})` : sql`action = ${f.action}`);
  if (f.actor) where.push(sql`actor_id::text = ${f.actor.toLowerCase()}`);
  if (f.target) where.push(sql`target_id = ${f.target}`);
  if (after) where.push(sql`(created_at, id) < (${after.at}::timestamptz, ${after.id}::uuid)`);
  return sql.join(where, sql` and `);
}
