import type { ConnectionTestResult } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { secretNeedles } from '../../../common/http/scrub';
import { normalizeHeaders } from '../csv/csv-reader';
import type { ConnectionRuntime, FetchContext, InflowConnectorImpl, InflowHttpClient, PageResult } from '../registry/connector';
import { GOOGLE_SHEETS_MANIFEST } from '../registry/manifests';
import { InflowFetchError, scrubError } from '../runtime/errors';

// Track H Task 2: Google Sheets, registered as `google_sheets`. One request per 1000-row block of `params.range`.

const DEFAULT_GOOGLE_API_BASE = 'https://sheets.googleapis.com';
const SHEETS_BLOCK_ROWS = 1000;
const MAX_ROW = 10_000_000;
const SHEET_URL = /^https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{1,128})(?:[/?#].*)?$/;
const SHEET_ID = /^[A-Za-z0-9_-]{1,128}$/;
const A1 = /^(?<sheet>.+)!(?<c1>[A-Z]+)(?<r1>\d*):(?<c2>[A-Z]+)(?<r2>\d*)$/;

const invalid = (message: string, details?: unknown): PlatformError => new PlatformError('invalid_config', message, details);

/** A spreadsheet id, or a docs.google.com sheet URL reduced to its id. Any other host or shape is `invalid_config`. */
export function parseSpreadsheetId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid('The connection has no spreadsheetId', { field: 'spreadsheetId' });
  const v = value.trim();
  const id = SHEET_ID.test(v) ? v : SHEET_URL.exec(v)?.[1];
  if (id === undefined) throw invalid('spreadsheetId must be a spreadsheet id or a docs.google.com sheet URL', { field: 'spreadsheetId' });
  return id;
}

interface ParsedRange {
  sheet: string;
  c1: string;
  c2: string;
  /** First row of the range when it names one. */
  r1: number | null;
  /** Last row when it names one. */
  r2: number | null;
}

/** `Sheet1!A:Z`, `'My Sheet'!A2:F`, `Vendors!A1:C500`; anything else is `invalid_config`. */
export function parseRange(raw: unknown): ParsedRange {
  const m = typeof raw === 'string' ? A1.exec(raw.trim()) : null;
  if (!m?.groups) throw invalid('params.range must look like Sheet1!A:Z', { field: 'range' });
  const { sheet, c1, r1, c2, r2 } = m.groups as Record<'sheet' | 'c1' | 'r1' | 'c2' | 'r2', string>;
  const quoted = /^'(.*)'$/s.exec(sheet);
  const name = quoted ? quoted[1]!.replaceAll("''", "'") : sheet;
  if (name === '') throw invalid('params.range has an empty sheet name', { field: 'range' });
  const row = (s: string): number | null => (s === '' ? null : Number(s));
  const a = row(r1);
  const b = row(r2);
  if ((a !== null && (a < 1 || a > MAX_ROW)) || (b !== null && (b < 1 || b > MAX_ROW)) || (a !== null && b !== null && b < a) || colNumber(c1) > colNumber(c2)) {
    throw invalid('params.range is not a valid A1 range', { field: 'range' });
  }
  return { sheet: name, c1, c2, r1: a, r2: b };
}

function colNumber(c: string): number {
  let n = 0;
  for (const ch of c) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** The sheet name as A1 notation wants it (quoted unless a plain word), URL-encoded for the path. */
const sheetPath = (sheet: string): string => encodeURIComponent(/^[A-Za-z0-9_]+$/.test(sheet) ? sheet : `'${sheet.replaceAll("'", "''")}'`);

function headerRowOf(raw: unknown): number {
  const h = raw ?? 1;
  if (typeof h !== 'number' || !Number.isInteger(h) || h < 1 || h > MAX_ROW) throw invalid('params.headerRow must be an integer of at least 1', { field: 'headerRow' });
  return h;
}

export class GoogleSheetsConnector implements InflowConnectorImpl {
  readonly manifest = GOOGLE_SHEETS_MANIFEST;
  readonly #base: string;

  constructor(opts: { apiBase?: string } = {}) {
    this.#base = (opts.apiBase ?? DEFAULT_GOOGLE_API_BASE).replace(/\/+$/, '');
  }

  async fetchPage(ctx: FetchContext): Promise<PageResult> {
    const { connection, http } = ctx;
    const id = parseSpreadsheetId(connection.config.spreadsheetId);
    const range = parseRange(ctx.params.range);
    const headerRow = headerRowOf(ctx.params.headerRow);
    const block = typeof ctx.page.token === 'number' && Number.isSafeInteger(ctx.page.token) && ctx.page.token >= 1 ? ctx.page.token : 1;

    let headers = (ctx.page.extra?.headers as string[] | undefined) ?? null;
    if (!Array.isArray(headers) || !headers.every((h) => typeof h === 'string')) headers = null;
    let rowCount: number | null = typeof ctx.page.extra?.rowCount === 'number' && Number.isSafeInteger(ctx.page.extra.rowCount) ? ctx.page.extra.rowCount : null;
    if (headers === null) {
      const rows = await this.#values(connection, http, id, range, headerRow, headerRow);
      const first = rows[0] ?? [];
      if (first.every((c) => c === null || c === '')) throw new InflowFetchError(`The header row ${headerRow} of the range is empty.`, { code: 'empty_header' });
      headers = normalizeHeaders(first.map((c) => (c === null ? '' : String(c))));
      // The values API trims trailing empty rows, so a short or empty block does not mean the sheet ended: the grid's row
      // count is the extent to page to (an explicit end row in the range wins).
      if (range.r2 === null) rowCount = await this.#rowCount(connection, http, id, range.sheet);
    }

    const first = Math.max(range.r1 ?? headerRow + 1, headerRow + 1);
    const start = first + (block - 1) * SHEETS_BLOCK_ROWS;
    const last = range.r2 === null ? start + SHEETS_BLOCK_ROWS - 1 : Math.min(range.r2, start + SHEETS_BLOCK_ROWS - 1);
    if (start > last) return { records: [], next: null };
    const rows = await this.#values(connection, http, id, range, start, last);

    // trailing blank header cells are trimmed by the API too: a column beyond the header's width is `column_<n>`
    const width = rows.reduce((w, r) => Math.max(w, r.length), headers.length);
    const names = width > headers.length ? normalizeHeaders([...headers, ...Array.from({ length: width - headers.length }, () => '')]) : headers;

    const records: Record<string, unknown>[] = [];
    for (const row of rows) {
      if (row.every((c) => c === null || c === '')) continue; // a blank row carries no record
      const rec: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      names.forEach((h, i) => {
        const v = row[i];
        rec[h] = v === undefined || v === '' ? null : v;
      });
      records.push({ ...rec });
    }
    // the end: the range's last row, else the sheet's grid; with neither known, a block with no rows at all
    const end = range.r2 ?? rowCount;
    const more = end !== null ? last < end : rows.length > 0;
    return { records, next: more ? { pageNo: ctx.page.pageNo + 1, token: block + 1, extra: { headers, ...(rowCount === null ? {} : { rowCount }) } } : null };
  }

  async test(ctx: { connection: ConnectionRuntime; http: InflowHttpClient }): Promise<ConnectionTestResult> {
    const started = Date.now();
    const done = (r: Omit<ConnectionTestResult, 'durationMs'>): ConnectionTestResult => ({ ...r, durationMs: Date.now() - started });
    try {
      const id = parseSpreadsheetId(ctx.connection.config.spreadsheetId);
      const res = await this.#get(ctx.connection, ctx.http, `${this.#base}/v4/spreadsheets/${encodeURIComponent(id)}`, { fields: 'properties.title,sheets.properties.title' });
      const body = (res.json ?? {}) as { properties?: { title?: unknown }; sheets?: { properties?: { title?: unknown } }[] };
      const title = typeof body.properties?.title === 'string' ? body.properties.title : id;
      const tabs = (body.sheets ?? []).map((s) => s.properties?.title).filter((t): t is string => typeof t === 'string');
      return done({ ok: true, status: res.status, message: `Connected to "${title}"${tabs.length ? ` (sheets: ${tabs.join(', ')})` : ''}`, sampleCount: null });
    } catch (e) {
      if (e instanceof InflowFetchError) return done({ ok: false, status: e.status, message: e.message, sampleCount: null });
      if (e instanceof PlatformError) return done({ ok: false, status: null, message: e.message, sampleCount: null });
      throw e;
    }
  }

  /** The `values` of rows `r1..r2` of the range's columns, as arrays (a short row stays short; missing `values` is no rows). */
  async #values(conn: ConnectionRuntime, http: InflowHttpClient, id: string, range: ParsedRange, r1: number, r2: number): Promise<unknown[][]> {
    const url = `${this.#base}/v4/spreadsheets/${encodeURIComponent(id)}/values/${sheetPath(range.sheet)}!${range.c1}${r1}:${range.c2}${r2}`;
    const res = await this.#get(conn, http, url, { majorDimension: 'ROWS', valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING' });
    const values = (res.json as { values?: unknown } | null)?.values;
    if (values === undefined || values === null) return [];
    if (!Array.isArray(values)) throw new InflowFetchError('The Sheets response has no rows array.', { code: 'invalid_response' });
    return values.map((r) => (Array.isArray(r) ? (r as unknown[]).map((c) => (c === undefined ? null : c)) : []));
  }

  /** The grid's row count of `sheet`, or null when the metadata cannot say (the caller then pages until an empty block). */
  async #rowCount(conn: ConnectionRuntime, http: InflowHttpClient, id: string, sheet: string): Promise<number | null> {
    const res = await this.#get(conn, http, `${this.#base}/v4/spreadsheets/${encodeURIComponent(id)}`, { fields: 'sheets.properties(title,gridProperties.rowCount)' });
    const sheets = (res.json as { sheets?: { properties?: { title?: unknown; gridProperties?: { rowCount?: unknown } } }[] } | null)?.sheets;
    const n = Array.isArray(sheets) ? sheets.find((x) => x.properties?.title === sheet)?.properties?.gridProperties?.rowCount : undefined;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  /** Bearer = the connection's OAuth token (refreshed by the OAuth service when it is about to expire). */
  async #get(conn: ConnectionRuntime, http: InflowHttpClient, url: string, query: Record<string, string>) {
    const token = await conn.getAccessToken();
    if (!token) throw new InflowFetchError('The connection is not connected to Google.', { code: 'oauth_not_connected' });
    try {
      return await http.request(conn, { url, method: 'GET', query, auth: 'none', headers: { Authorization: `Bearer ${token}` } });
    } catch (e) {
      throw scrubError(e, secretNeedles(token));
    }
  }
}

