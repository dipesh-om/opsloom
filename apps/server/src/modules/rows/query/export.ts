import { Logger } from '@nestjs/common';
import { flattenClauses, isFilterGroup, type ColumnDTO, type FormatContext, type ListRowsQuery, type ResolvedAccess, type SortSpec, type TableMeta } from '@wb/types';
import { sql } from 'kysely';
import type { Response } from 'express';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { isPgError, mapPgError } from '../../../db/pg-errors';
import { writeAuditEntry } from '../../workspace/audit.service';
import { canRenderMask, isVisible } from '../../../common/access/column-levels';
import { lockedAccess, lockHiddenForRows, hiddenReadKeys } from '../row-lock-hidden';
import { maskReadKeys, masksForRows } from '../row-masks';
import { listStatement } from './compile';
import { csvCell, csvLine, csvText } from './csv';
import { withSorts } from './params';
import { predicateOf } from './predicate-columns';
import { assertCursorFor, nextCursorOf } from './keyset';
import { behaviourOf } from './column-behaviour';
import { memberNames } from './members';
import { toRowDTO } from '../row-mapper';
import { readTx, type ReadOpts } from './read-route';
import { hydrateLinkTitles, type LinkTarget } from './row-reader';

// CSV export (track-b-query.md Task 11): pages the keyset in batches of EXPORT_BATCH rows, each batch in its own
// `withTenant` transaction under the list statement timeout, so a table is never held in memory (one batch of
// rows + one batch of text at a time) and no transaction outlives a batch. The audit entry is written after the last
// batch; a failure at any point after the first byte ends the transfer with an abort (see `streamCsv`), including a
// failing audit write (an export without an audit trail must not complete). An export that stops early (disconnect,
// later batch failing) still writes one entry with the rows handed out and `complete: false`.

export const EXPORT_BATCH = 500;
export const EXPORT_AUDIT_ACTION = 'export.table';

export interface ExportPlan {
  ctx: TenantContext;
  table: TableMeta;
  /** Resolved (saved view merged in) and validated against the reader's access. */
  q: ListRowsQuery;
  /** The resolved sort list (one or more keys). */
  sorts: SortSpec[];
  tz: string;
  now: Date;
  access: ResolvedAccess;
  targets: Map<string, LinkTarget>;
  batchSize: number;
  /** `'replica-ok'`: every batch reads through `withTenantRead` (Task 15a); the audit entry always goes to the primary. */
  read?: ReadOpts['read'];
  statementTimeoutMs: number;
  /** Test only (QueryTuning.forceSlowList). */
  slow?: boolean;
}

/** `<table key>-<YYYYMMDD>.csv`; the key is reduced to `[A-Za-z0-9_-]`, so no request input reaches the header. */
export function exportFilename(tableKey: string, now: Date): string {
  const key = tableKey.replace(/[^A-Za-z0-9_-]/g, '_') || 'export';
  return `${key}-${now.toISOString().slice(0, 10).replaceAll('-', '')}.csv`;
}

/**
 * The columns an export carries: the ones the reader may see, plus (CE-A3 A3.2d) the ones they see masked, in table order. A masked
 * column exports its mask string, never the value: an export does not unmask.
 */
export function exportColumns(table: TableMeta, access: Pick<ResolvedAccess, 'columns' | 'maskedColumns'>): (ColumnDTO & { physicalName: string })[] {
  const masked = access.maskedColumns ?? {};
  return [...table.columnsByKey.values()].filter(
    (c) => !c.isSystem && !c.deletedAt && (isVisible(access.columns, c.key) || (Object.hasOwn(masked, c.key) && canRenderMask(c))),
  );
}

/**
 * The export as text chunks: the header plus the first batch, then one chunk per batch. Rows are read with the reader's
 * scope: `rowPredicate.export` AND `rowPredicate.view` (an export never reaches a row the reader cannot view).
 */
export async function* exportChunks(db: DbService, p: ExportPlan): AsyncGenerator<string, void, void> {
  const { ctx, table, q, sorts, access } = p;
  const columns = exportColumns(table, access);
  const memberColumns = columns.filter((c) => behaviourOf(c).facet.label === 'member');
  // compile.ts's list statement (the one QueryService.list and the 1M-row plan test run), under both predicates
  const predicates = [access.rowPredicate.export ?? null, access.rowPredicate.view ?? null];
  if (q.after !== undefined) assertCursorFor(table, sorts, q.after); // invalid_cursor before any batch

  let after: string | undefined = q.after;
  let total = 0; // rows read
  let sent = 0; // rows handed to the consumer
  let first = true;
  let audited = false;
  const audit = (rows: number, complete: boolean) =>
    // Only counts: never a cell, a filter value or a search term (decision B-3/C5).
    db.withTenant(ctx, (tx) =>
      writeAuditEntry(tx as never, ctx, {
        action: EXPORT_AUDIT_ACTION,
        targetType: 'table',
        targetId: table.table.id,
        data: { filters: flattenClauses(q.filters).length, groups: q.filters.filter(isFilterGroup).length, search: q.search !== undefined, sortKeys: sorts.length, rows, ...(complete ? {} : { complete: false }) },
      }),
    );
  try {
    for (;;) {
      // Each batch is one read-only transaction that may run on a replica. `withTenantRead` re-runs the callback once on
      // the primary after a replica connection error, so it only reads: `after`, `total`, `sent` and the yield stay outside.
      const batch = await readTx(db, ctx, p.read, async (tx) => {
        await sql`select set_config('statement_timeout', ${`${p.statementTimeoutMs}ms`}, true)`.execute(tx);
        if (p.slow) await sql`select pg_sleep(0.05)`.execute(tx);
        const stmt = listStatement(table, { ...withSorts(q, sorts), limit: p.batchSize, ...(after === undefined ? {} : { after }) }, predicates, { tz: p.tz, now: p.now, columns: access.columns, searchColumns: predicateOf(access), alsoSelect: [...maskReadKeys(table, access), ...hiddenReadKeys(table, ctx.actor, access)] });
        const result = await stmt.execute(tx);
        const fetched = result.rows as (Record<string, unknown> & { id: string; __k: unknown })[];
        const next = nextCursorOf(fetched, sorts, p.batchSize);
        const pageRows = fetched.slice(0, p.batchSize);
        const linkTitles = await hydrateLinkTitles(tx, table, pageRows, access, p.targets);
        const fmt: FormatContext = { timeZone: p.tz };
        if (memberColumns.length > 0) {
          const ids = new Set<string>();
          for (const rec of pageRows) for (const c of memberColumns) if (typeof rec[c.physicalName] === 'string') ids.add(rec[c.physicalName] as string);
          fmt.members = await memberNames(tx, ctx.workspaceId, [...ids]);
        }
        const masks = await masksForRows(tx, table, access, pageRows);
        const locked = await lockHiddenForRows(tx, table, access, ctx.actor, pageRows);
        let text = '';
        for (const rec of pageRows) {
          const rowAccess = lockedAccess(access, locked.get(rec.id));
          const dto = toRowDTO(table, rec, rowAccess, linkTitles, masks.get(rec.id));
          const masked = new Set(dto.masked ?? []);
          // a masked column prints its mask; one the row's state hides (no mask, not visible) prints empty
          const cell = (c: ColumnDTO) => (masked.has(c.key) ? csvText(String(dto.values[c.key])) : isVisible(rowAccess.columns, c.key) ? csvCell(c, dto.values[c.key] ?? null, fmt) : csvText(''));
          text += csvLine([csvText(dto.displayId), ...columns.map(cell)]);
        }
        return { text, next, count: pageRows.length };
      });
      total += batch.count;
      const head = first ? csvLine(['ID', ...columns.map((c) => csvText(c.label))]) : '';
      first = false;
      if (head || batch.text) {
        sent += batch.count; // before the yield: a consumer that stops here has this batch
        yield head + batch.text;
      }
      if (batch.next === null) break;
      after = batch.next;
    }
    audited = true;
    await audit(total, true);
  } catch (e) {
    if (isPgError(e) && e.code === '57014') throw mapPgError(e);
    throw e;
  } finally {
    // Rows already handed out are audited even when the export did not finish (client disconnect, a later batch
    // failing): otherwise a client could read all but the last batch and abort before the audit. `sent` counts a batch
    // once its chunk is yielded (taken by the consumer), which may overcount bytes a disconnecting client never
    // received. Best effort: the original error (if any) wins over a failing partial audit.
    if (!audited && sent > 0) {
      await audit(sent, false).catch((err: unknown) => {
        new Logger('CsvExport').error(`partial export audit failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }
}

/**
 * Writes the chunks to the response with backpressure. Called after the first chunk is known to be readable (the
 * service prefetches it), so a bad request or an early timeout is a normal error response. A failure after the headers
 * went out (timeout on a later batch, audit failure) DESTROYS the connection instead of ending the body: the chunked
 * response has no terminating chunk, so the client sees a failed transfer and cannot mistake a partial file for a
 * complete one. A client that disconnects stops the generator.
 */
export async function streamCsv(res: Response, filename: string, chunks: AsyncGenerator<string, void, void>, contentType = 'text/csv; charset=utf-8'): Promise<void> {
  res.status(200);
  res.setHeader('content-type', contentType);
  res.setHeader('content-disposition', `attachment; filename="${filename}"`);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  // A client that went away while the first batch was being read has already fired 'close': start closed then.
  let closed = res.destroyed || (res.socket?.destroyed ?? false);
  res.once('close', () => {
    closed = true;
  });
  try {
    for await (const chunk of chunks) {
      if (closed) break;
      if (!res.write(chunk) && !closed && !res.destroyed) {
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
      }
    }
    if (closed) {
      await chunks.return();
      return;
    }
    res.end();
  } catch (e) {
    new Logger('CsvExport').warn(`export aborted mid-stream: ${e instanceof Error ? e.message : String(e)}`);
    res.destroy();
  }
}
