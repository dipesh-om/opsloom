import { Inject, Injectable, Logger } from '@nestjs/common';
import { type CellValue, type FunctionRef, type InflowSyncInput, type InferSchemaRequest, type SyncPreviewDTO, type SyncPreviewRequest, type TypeSchema } from '@wb/types';
import { isVisible } from '../../../common/access/column-levels';
import { ROW_ACCESS, type RowAccessPort } from '../../../common/access/row-access.port';
import { PlatformError } from '../../../common/errors';
import { scrubSecret } from '../../../common/http/scrub';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { FunctionsService } from '../../functions/functions.service';
import { CalcStepBinding } from '../../rows/ports';
import { TableCatalog } from '../../tables/table-catalog';
import { InflowConnectionsService } from '../connections/connections.service';
import { assertImportPath } from '../csv/csv.controller';
import { detectDelimiter, readCsvChunk } from '../csv/csv-reader';
import { InflowCsvSource } from '../csv/csv-source';
import { assertMatchBy, assertNoWebhookMatchBy } from '../mapping/match-by';
import { InflowMatchResolver } from '../mapping/match-resolver';
import { isFunctionTransform, mapRecord, validateFilters, type MappedRecord } from '../mapping/mapping';
import { InflowRuleLogic } from '../runtime/rule-logic';
import type { ConnectionRuntime } from '../registry/connector';
import { InflowRegistry } from '../registry/registry';
import { InflowFetchError } from '../runtime/errors';
import { InflowHttp, connectionNeedles } from '../runtime/http';
import { effectivePagination } from '../runtime/page.worker';
import { firstPage } from '../runtime/pagination';
import { InflowRateBucket } from '../runtime/rate-bucket';
import { parsePath } from '../runtime/json-path';
import { InflowRunSteps } from '../runtime/run-steps';
import { assertAsOfPath, InflowSyncsService, inputOf, SYNC_COLUMNS, type SyncRow } from '../syncs/syncs.service';
import { maskSensitiveValues, previewCalc } from './preview-calc';
import { inferSchema } from './infer-schema';
import { capSchema, dropProps, fitRows, redact, RESPONSE_BYTES, schemaBytes, unsavedBindingsAt } from './preview-limits';

/** A preview shows this many rows, whatever the source returned. */
export const PREVIEW_ROWS = 20;
/** A CSV preview reads at most this many bytes of the file (a record may be up to 1 MiB). */
const CSV_PREVIEW_BYTES = 2 * 1024 * 1024 + 1;
/** Per workspace: dry runs call the upstream with real credentials, so they are metered (one bucket for all connections). */
const PREVIEWS_PER_MINUTE = 30;
const SAMPLE_MAX = 1000;

interface Source {
  records: unknown[];
  needles: string[];
}

/** The dry-run paths (Task 14): they read, map and infer, and write nothing: no rows, runs, pages, events, usage or cursor. */
@Injectable()
export class InflowPreviewService {
  readonly #log = new Logger(InflowPreviewService.name);

  constructor(
    private readonly db: DbService,
    private readonly registry: InflowRegistry,
    private readonly connections: InflowConnectionsService,
    private readonly catalog: TableCatalog,
    private readonly functions: FunctionsService,
    private readonly http: InflowHttp,
    private readonly bucket: InflowRateBucket,
    private readonly steps: InflowRunSteps,
    private readonly csv: InflowCsvSource,
    private readonly ruleLogic: InflowRuleLogic,
    private readonly syncs: InflowSyncsService,
    private readonly matcher: InflowMatchResolver,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    private readonly calcStep: CalcStepBinding,
  ) {}

  /**
   * `opts.verify` (`wb verify`): the preview counts against its own per-workspace bucket (`inflow:verify`) and does not take the connection's bucket that
   * the sync's runs share, so a verify can never use up what production runs of the connection are allowed.
   */
  async preview(ctx: TenantContext, syncId: string, req: SyncPreviewRequest, opts: { verify?: boolean } = {}): Promise<SyncPreviewDTO> {
    const ws = ctx.workspaceId;
    syncId = syncId.toLowerCase();
    const { input, saved, tableId, table, conn } = await this.db.withTenant(ctx, async (tx) => {
      const row = (await tx.selectFrom('inflow_syncs').select([...SYNC_COLUMNS]).where('workspace_id', '=', ws).where('id', '=', syncId).executeTakeFirst()) as SyncRow | undefined;
      if (!row) throw new PlatformError('not_found', 'Not found');
      const saved = inputOf(row);
      const merged: InflowSyncInput = { ...saved, ...(req.overrides as Partial<InflowSyncInput> | undefined) };
      validateFilters(merged.filters);
      assertAsOfPath(merged.asOf);
      // unpinned transforms of an unsaved mapping run at the function's current published version, as a save would pin them
      const mapping: InflowSyncInput['mapping'] = [];
      for (const m of merged.mapping) {
        if (m.transform && isFunctionTransform(m.transform) && !m.transform.versionId) mapping.push({ ...m, transform: (await this.functions.pin(tx, m.transform, ws)) as FunctionRef });
        else mapping.push(m);
      }
      merged.mapping = mapping;
      // the save-time checks, for every transform that will run
      for (const [i, m] of mapping.entries()) {
        if (!m.transform || !isFunctionTransform(m.transform)) continue;
        const problems = (await this.functions.checkRef(tx, m.transform, { context: 'inflow', where: `mapping[${i}].transform`, workspaceId: ws })).filter((p) => p.level === 'error');
        if (problems.length > 0) throw new PlatformError('invalid_definition', problems.map((p) => p.message).join('; '), { problems });
        // a version the saved sync does not already carry must be a published version of that very function, as at save time
        const ref = m.transform;
        if (!saved.mapping.some((x) => x.transform !== undefined && isFunctionTransform(x.transform) && x.transform.functionId === ref.functionId && x.transform.versionId === ref.versionId)) {
          const version = await tx
            .selectFrom('function_versions')
            .select('status')
            .where('workspace_id', '=', ws)
            .where('id', '=', ref.versionId as string)
            .where('function_id', '=', ref.functionId)
            .executeTakeFirst();
          const message = !version ? 'The pinned function version does not exist for this function' : version.status !== 'published' ? 'The pinned function version is not published' : null;
          if (message) throw new PlatformError('invalid_definition', `mapping[${i}].transform: ${message}`);
        }
      }
      // a call to a code rule is refused as a save refuses it
      await this.syncs.ruleRefs(tx, ws, merged.filters, mapping);
      const bad = unsavedBindingsAt(mapping, saved.mapping);
      if (bad !== null) {
        throw new PlatformError('invalid_definition', 'bindings are not allowed in preview overrides', { path: `mapping[${bad}].transform.bindings` });
      }
      const table = await this.catalog.load(tx, row.table_id, { workspaceId: ws });
      assertNoWebhookMatchBy(merged.trigger, mapping);
      // an unsaved mapping is held to the save-time rules for matchBy (the saved one was checked when it was saved)
      if (req.overrides?.mapping !== undefined) await assertMatchBy(tx, ctx, table, mapping, { catalog: this.catalog, access: this.access });
      const conn = merged.connectionId === null ? null : await this.#connection(tx, ws, merged.connectionId);
      return { input: merged, saved, tableId: row.table_id, table, conn };
    });
    if (conn === null) throw new PlatformError('invalid_config', 'A sync needs a connection.', { field: 'connectionId' });

    // Columns the caller cannot see leave `values` and `errors`; a source field that feeds one is redacted in `source`.
    const levels = (await this.access.effectiveAccess(ctx, tableId)).columns;
    const known = new Set(table.table.columns.map((c) => c.key));
    const hiddenKey = new Set([...known].filter((k) => !isVisible(levels, k)));
    // mapping and filters overrides are oracles for hidden values (what maps, or which rows `skipped`): only stream/params/mode remain
    if (hiddenKey.size > 0 && (req.overrides?.mapping !== undefined || req.overrides?.filters !== undefined)) {
      throw new PlatformError('forbidden', 'A mapping or filters override is not allowed while some columns of this table are hidden from you.');
    }
    // the same for a sensitive column: an override could map its source field onto a plain column (or filter on it) and read it back
    if (table.table.columns.some((c) => c.type === 'sensitive') && (req.overrides?.mapping !== undefined || req.overrides?.filters !== undefined)) {
      throw new PlatformError('forbidden', 'A mapping or filters override is not allowed while this table has a sensitive column.');
    }
    // The union of the saved and the previewed mapping, so an override cannot switch a redaction off. Source fields that a
    // saved transform or filter merely reads are not redacted: those are authored by whoever saved the sync, by design.
    const hiddenHeads = new Set<string>();
    for (const m of [...saved.mapping, ...input.mapping]) {
      const col = table.table.columns.find((c) => c.id === m.columnId);
      if (!col || !(hiddenKey.has(col.key) || col.type === 'sensitive')) continue; // a sensitive column's source field is redacted too (SP-CB-01)
      try {
        const head = parsePath(m.source)[0];
        if (head !== undefined) hiddenHeads.add(head);
      } catch {
        // an unsupported path reads nothing
      }
    }

    const src = await this.#source(ctx, conn, {
      syncId,
      stream: input.stream,
      params: input.params,
      mode: input.mode,
      cursorValue: null,
      sample: req.sample,
      csvPath: req.csvPath,
      verify: opts.verify === true,
    });
    const tctx: TenantContext = { workspaceId: ws, actor: this.steps.actor(syncId), requestId: ctx.requestId };
    const run = this.steps.transformRunner(tctx, { audit: false }); // a dry run leaves no function_results row
    const shown = src.records.slice(0, PREVIEW_ROWS);
    let mapped: MappedRecord[] = [];
    const logic = await this.ruleLogic.forRecords(tctx, input, shown, undefined, table.table.columns);
    for (const record of shown) mapped.push(await mapRecord(record, input, table.table.columns, run, logic));
    // references to another table's rows resolve as the caller; what each reference found is shown beside the value
    const sealed = await this.matcher.sealForCaller(ctx, { sync: input, table, records: mapped, logic });
    mapped = sealed.records;
    const matchesOf = sealed.matches;
    logic?.hashKey?.fill(0); // the row-hash key is only needed while the page maps

    const strip = <T>(o: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(o).filter(([k]) => !hiddenKey.has(k)));
    // a sensitive value never leaves in plain text, even to a caller who sees the column: reading it takes the unmask gate
    const maskSensitive = <T>(o: Record<string, T>): Record<string, T | string> => maskSensitiveValues(table, o);
    const clean = (m: string): string => scrubSecret(m, src.needles);
    // (Task 54) calculated values and row checks of each record that would land, computed in memory by the write path's own steps
    const calced = await this.db.withTenant(ctx, async (tx) => {
      const out: (Awaited<ReturnType<typeof previewCalc>> | null)[] = [];
      for (const m of mapped) out.push(m.skipped || Object.keys(m.errors).length > 0 ? null : await previewCalc(this.calcStep.impl, tx, table, maskSensitive(m.values) as Record<string, CellValue>, ctx, hiddenKey, input.upsertKeyColumnId !== null));
      return out;
    });
    const raw = mapped.map((m, i) => ({
      source: redact(shown[i], hiddenHeads),
      calc: calced[i]?.calc ?? {},
      checks: calced[i]?.checks ?? [],
      values: maskSensitive(strip(m.values)) as Record<string, CellValue>,
      errors: Object.fromEntries(Object.entries(strip({ ...m.errors, ...calced[i]?.errors })).map(([k, v]) => [k, clean(v)])),
      ...(Object.keys(matchesOf[i]!).length > 0 ? { matches: strip(matchesOf[i]!) } : {}),
      skipped: m.skipped,
    }));
    const schema = shown.length > 0 ? inferSchema(shown) : null;
    const capped = capSchema(schema && hiddenHeads.size > 0 ? dropProps(schema, hiddenHeads) : schema);
    const fit = fitRows(raw, RESPONSE_BYTES - (capped.schema ? schemaBytes(capped.schema) : 0));
    const out: SyncPreviewDTO = { rows: fit.rows, recordSchema: capped.schema };
    if (fit.truncated || capped.truncated) out.truncated = true;
    return out;
  }

  async infer(ctx: TenantContext, req: InferSchemaRequest): Promise<TypeSchema> {
    const ws = ctx.workspaceId;
    if (req.connectionId === undefined) throw new PlatformError('not_found', 'Not found');
    const conn = await this.db.withTenant(ctx, (tx) => this.#connection(tx, ws, req.connectionId as string));
    if (req.sample === undefined && req.csvPath === undefined && !(req.stream !== undefined)) {
      throw new PlatformError('invalid_config', 'Give a sample, a csvPath or a stream to read.');
    }
    const src = await this.#source(ctx, conn, {
      syncId: null,
      stream: req.stream ?? null,
      params: req.params ?? {},
      mode: 'full',
      cursorValue: null,
      sample: req.sample,
      csvPath: req.csvPath,
    });
    return inferSchema(src.records.slice(0, SAMPLE_MAX));
  }

  async #connection(tx: Parameters<InflowConnectionsService['runtime']>[0], ws: string, id: string): Promise<ConnectionRuntime> {
    const conn = await this.connections.runtime(tx, id); // not_found when unknown (RLS hides a foreign row)
    if (conn.workspaceId !== ws) throw new PlatformError('not_found', 'Not found');
    return conn;
  }

  /** Where the preview's records come from: the caller's sample, the first rows of an uploaded CSV, or the connector's first page. */
  async #source(
    ctx: TenantContext,
    conn: ConnectionRuntime,
    o: { syncId: string | null; stream: string | null; params: Record<string, unknown>; mode: 'full' | 'incremental'; cursorValue: string | null; sample: unknown[] | undefined; csvPath: string | undefined; verify?: boolean },
  ): Promise<Source> {
    if (o.sample !== undefined) return { records: o.sample.slice(0, SAMPLE_MAX), needles: [] }; // nothing is fetched
    if (o.csvPath !== undefined) return { records: await this.#csvRecords(ctx, conn, o.syncId, o.csvPath), needles: [] };
    if (conn.connectorKey === 'csv' || conn.connectorKey === 'webhook') {
      throw new PlatformError('invalid_config', `A ${conn.connectorKey} source has nothing to fetch: give a csvPath or a sample.`);
    }
    const impl = this.registry.get(conn.connectorKey);
    const stream = impl.manifest.streams.find((s) => s.key === o.stream);
    if (!stream) throw new PlatformError('invalid_config', `The connector has no stream "${o.stream ?? ''}".`, { field: 'stream' });

    // per-workspace meter before any upstream call (its own short transaction; no transaction is open during the fetch)
    const perMinute = impl.manifest.rateLimit?.requestsPerMinute;
    const limited = await this.db.withTenant(ctx, async (tx) => {
      const mine = await this.bucket.take(tx, ctx.workspaceId, o.verify ? 'inflow:verify' : 'inflow:preview', PREVIEWS_PER_MINUTE);
      if (!mine.ok) return mine.waitSeconds;
      // the connection's own bucket, shared with its runs: a preview answers 429 instead of pausing like a run does
      if (perMinute !== undefined && !o.verify) {
        const theirs = await this.bucket.take(tx, ctx.workspaceId, `inflow:${conn.id}`, perMinute);
        if (!theirs.ok) return theirs.waitSeconds;
      }
      return null;
    });
    if (limited !== null) throw new PlatformError('rate_limited', 'Too many previews; try again shortly.', { retryAfterSeconds: limited });

    let needles: string[] = [];
    try {
      needles = await connectionNeedles(conn);
      const res = await impl.fetchPage({
        connection: conn,
        stream,
        params: o.params,
        mode: o.mode,
        cursorValue: o.cursorValue,
        page: firstPage(effectivePagination({ params: o.params }, stream.pagination)),
        http: this.http,
      });
      return { records: res.records.slice(0, SAMPLE_MAX), needles };
    } catch (e) {
      const clean = (m: string): string => scrubSecret(m, needles);
      if (e instanceof InflowFetchError) {
        // only the status class: an upstream body snippet (or a URL) in the message is never passed on
        const why = e.status !== null ? `The source answered HTTP ${e.status}` : e.code ? `The source request failed (${e.code})` : 'The source request failed';
        throw new PlatformError(e.retryable ? 'not_ready' : 'invalid_config', `${why}.`);
      }
      if (e instanceof PlatformError) throw new PlatformError(e.code, clean(e.message), scrubSecret(e.details, needles));
      // an unexpected error: its message may carry a host, path or token, so the caller gets a generic one and the log the original
      this.#log.error(`inflow preview fetch failed: ${clean(e instanceof Error ? (e.stack ?? e.message) : String(e))}`);
      throw new PlatformError('not_ready', 'The source request failed.');
    }
  }

  /** The first rows of an uploaded CSV of this workspace: a byte-ranged read of the first 2 MiB, never the whole file. */
  async #csvRecords(ctx: TenantContext, conn: ConnectionRuntime, syncId: string | null, path: string): Promise<Record<string, string>[]> {
    if (conn.connectorKey !== 'csv') throw new PlatformError('invalid_config', 'csvPath needs a CSV import connection.', { connectorKey: conn.connectorKey });
    const fromPath = path.split('/')[1];
    const owner = (syncId ?? fromPath ?? '').toLowerCase();
    assertImportPath(ctx.workspaceId, owner, path);
    if (syncId === null) {
      // infer-schema names no sync: the path's sync must exist in this workspace and use this connection
      const ok = await this.db.withTenant(ctx, (tx) =>
        tx.selectFrom('inflow_syncs').select('id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', owner).where('connection_id', '=', conn.id).executeTakeFirst(),
      );
      if (!ok) throw new PlatformError('bad_path', "The file is not one of this sync's uploads.");
    }
    try {
      const delimiter = detectDelimiter(await this.csv.firstLine(path));
      const stream = await this.csv.open(path, 0, CSV_PREVIEW_BYTES);
      const chunk = await readCsvChunk(stream, { offset: 0, headers: null, delimiter, hasHeader: true, maxRows: PREVIEW_ROWS });
      return chunk.records;
    } catch (e) {
      if (e instanceof PlatformError) throw e;
      const kind = (e as { kind?: unknown } | null)?.kind;
      if (kind === 'missing') throw new PlatformError('not_uploaded', 'No file was uploaded to that path.');
      throw new PlatformError('not_ready', 'The file could not be read.'); // never a parser message: it may quote a cell
    }
  }
}
