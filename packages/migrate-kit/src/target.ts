import { createHash } from 'node:crypto';

// The migration target: the platform's import API, reached over HTTP. Nothing else in migrate-kit writes to the platform, and
// nothing here ever writes to a deployment that does not say it is a staging one.

export const BULK_MAX = 5000; // rows or run items per bulk call (MIGRATION_BULK_MAX_ROWS on the server)
export const HISTORY_MAX = 500; // history or ledger entries per call
const MAX_TRIES = 5;
const BACKOFF_BASE_MS = 250;
const BACKOFF_MAX_MS = 8000;
const RETRY_AFTER_MAX_MS = 60_000;
const SAFE_WORD = /^[a-z][a-z0-9_]{0,39}$/;

/** The target is not a staging deployment (or could not say). Nothing was written, and the API key was never sent. */
export class TargetRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TargetRefused';
  }
}

/**
 * A call the target answered with an error, or did not answer. The message holds the method, the path, the status and the
 * number of tries: never a response body (it may carry values) and never a credential.
 */
export class TargetError extends Error {
  readonly status: number | undefined;
  readonly tries: number;
  constructor(message: string, status: number | undefined, tries: number) {
    super(message);
    this.name = 'TargetError';
    this.status = status;
    this.tries = tries;
  }
}

export type BatchKind = 'rows' | 'runs' | 'history' | 'ledger';
export type TimerPolicy = 'from_original_start' | 'from_adoption';

export interface BulkRow {
  id: string;
  values: Record<string, unknown>;
  legacy?: { source: string; id: string };
  createdAt?: string;
}
export interface BulkRunItem {
  rowId: string;
  workflowId: string;
  stateKey: string;
  startedAt: string;
  [field: string]: unknown;
}

export interface RowResult {
  id: string;
  status: 'inserted' | 'updated' | 'unchanged' | 'refused';
  reason?: string;
}
export interface RunResult {
  rowId: string;
  status: 'adopted' | 'moved' | 'unchanged' | 'refused';
  reason?: string;
}
export interface BulkRowsResult {
  results: RowResult[];
  inserted: number;
  updated: number;
  unchanged: number;
  refused: number;
}
export interface BulkRunsResult {
  results: RunResult[];
  adopted: number;
  /** runs that were adopted in another state and now are in this one */
  moved: number;
  unchanged: number;
  refused: number;
}
export interface ImportResult {
  inserted: number;
  unchanged: number;
}

export interface HistoryEntry {
  key: string;
  at: string;
  [field: string]: unknown;
}
export interface HistoryRequest {
  runs?: { workflowId: string; rowId: string; entries: HistoryEntry[] }[];
  rows?: { rowId: string; entries: HistoryEntry[] }[];
}
export interface LedgerEntry {
  key: string;
  effectiveAt: string;
  lines: { account: string; bucket: string; amountMinor: string; currency?: string }[];
  [field: string]: unknown;
}

export interface WindowInfo {
  id: string;
  openedAt: string;
  expiresAt: string;
}
export interface BatchInfo {
  id: string;
  key?: string;
  kind?: string;
  tableId?: string | null;
  source?: string;
  status?: string;
  inserted?: number;
  updated?: number;
  unchanged?: number;
}

export interface TargetOptions {
  /** the platform's base URL */
  url: string;
  /** the migration API key (`migration:write`); sent as a bearer token to the import routes only, and only after the staging check */
  apiKey: string;
  workspaceId: string;
  /** the window is an owner action no API key can take; give the owner's session token if `openWindow` is used (default: the API key) */
  sessionToken?: string;
  /** tests only: the HTTP client, the wait between tries, and the per-try timeout */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

export interface Target {
  openWindow(hours: number): Promise<WindowInfo>;
  /** The `key` names the batch: the same call again returns the same batch, so a resumed run reopens it (default key: kind, table and source). */
  openBatch(kind: BatchKind, tableId: string | undefined, source: string, key?: string): Promise<BatchInfo>;
  closeBatch(id: string): Promise<BatchInfo>;
  bulkRows(batchId: string, rows: BulkRow[]): Promise<BulkRowsResult>;
  bulkRuns(batchId: string, items: BulkRunItem[], opts?: { timerPolicy?: TimerPolicy }): Promise<BulkRunsResult>;
  history(batchId: string, req: HistoryRequest): Promise<ImportResult>;
  ledger(batchId: string, entries: LedgerEntry[]): Promise<ImportResult>;
}

const wait = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

/**
 * Connects to a target and checks its deployment role first: `GET /v1/platform/deployment` (no credentials) must say `staging`,
 * or this throws `TargetRefused` before any other call. A target that cannot answer is refused too.
 */
export async function openTarget(opts: TargetOptions): Promise<Target> {
  const http = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? wait;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const base = baseUrl(opts.url);
  const root = `/v1/workspaces/${encodeURIComponent(opts.workspaceId)}/migration`;

  let role: unknown;
  try {
    // a redirect is never followed: the answer must come from the host that will get the key
    const res = await http(`${base}/v1/platform/deployment`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const body: unknown = await res.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('not an object');
    role = (body as { role?: unknown }).role;
  } catch {
    throw new TargetRefused('not a staging deployment: the target did not report its deployment role');
  }
  if (role !== 'staging') throw new TargetRefused(`not a staging deployment${typeof role === 'string' && SAFE_WORD.test(role) ? ` (role: ${role})` : ''}`);

  const delayFor = (tryNo: number, retryAfter: string | null): number => {
    const seconds = retryAfter === null ? NaN : Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, RETRY_AFTER_MAX_MS);
    return Math.min(BACKOFF_BASE_MS * 2 ** (tryNo - 1), BACKOFF_MAX_MS);
  };

  /** One call, up to 5 tries: 429, 5xx and a dropped or timed-out connection are retried (every import route is idempotent); any other answer is final. */
  async function call<T>(method: 'GET' | 'POST', path: string, body: unknown, token: string): Promise<T> {
    let status: number | undefined;
    for (let tryNo = 1; tryNo <= MAX_TRIES; tryNo++) {
      let retryAfter: string | null = null;
      try {
        const res = await http(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'manual', // the key goes to the host that passed the staging check, and nowhere else
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.status;
        if (res.ok) return (await res.json()) as T;
        const err = await errorOf(res);
        if (res.status !== 429 && res.status < 500 && !(res.status === 409 && err.retryable)) {
          throw new TargetError(`${method} ${path} answered ${res.status}${err.code === undefined ? '' : ` (${err.code})`}`, res.status, tryNo);
        }
        retryAfter = res.headers.get('retry-after');
      } catch (e) {
        if (e instanceof TargetError) throw e;
        status = undefined; // the connection dropped, timed out, or the answer was not JSON
      }
      if (tryNo < MAX_TRIES) await sleep(delayFor(tryNo, retryAfter));
    }
    throw new TargetError(`${method} ${path} failed after ${MAX_TRIES} tries (${status === undefined ? 'no usable answer' : `last status ${status}`})`, status, MAX_TRIES);
  }

  const post = <T>(path: string, body: unknown, token = opts.apiKey): Promise<T> => call<T>('POST', `${root}${path}`, body, token);

  return {
    openWindow(hours) {
      // the route takes the owner's session; an API key cannot open a window, so do not even try
      if (opts.sessionToken === undefined || opts.sessionToken === '') return Promise.reject(new TargetError('openWindow needs the owner sessionToken', undefined, 0));
      return post<WindowInfo>('/window', { hours }, opts.sessionToken);
    },

    openBatch: (kind, tableId, source, key) =>
      post<BatchInfo>('/batches', { key: key ?? defaultKey(kind, tableId, source), kind, ...(tableId === undefined ? {} : { tableId }), source }),

    closeBatch: (id) => post<BatchInfo>(`/batches/${encodeURIComponent(id)}/close`, undefined),

    async bulkRows(batchId, rows) {
      const out: BulkRowsResult = { results: [], inserted: 0, updated: 0, unchanged: 0, refused: 0 };
      for (const chunk of chunks(rows, BULK_MAX)) {
        const r = await post<BulkRowsResult>(`/batches/${encodeURIComponent(batchId)}/rows/bulk`, { rows: chunk });
        if (!Array.isArray(r.results) || r.results.length !== chunk.length) throw mismatch('rows', r.results, chunk.length);
        if (!counts(r, 'inserted', 'updated', 'unchanged', 'refused')) throw malformed('rows');
        out.results.push(...r.results);
        out.inserted += r.inserted;
        out.updated += r.updated;
        out.unchanged += r.unchanged;
        out.refused += r.refused;
      }
      return out;
    },

    async bulkRuns(batchId, items, o = {}) {
      const out: BulkRunsResult = { results: [], adopted: 0, moved: 0, unchanged: 0, refused: 0 };
      for (const chunk of chunks(items, BULK_MAX)) {
        const r = await post<BulkRunsResult>(`/batches/${encodeURIComponent(batchId)}/runs/bulk`, { items: chunk, ...(o.timerPolicy === undefined ? {} : { timerPolicy: o.timerPolicy }) });
        if (!Array.isArray(r.results) || r.results.length !== chunk.length) throw mismatch('run items', r.results, chunk.length);
        if (!counts(r, 'adopted', 'moved', 'unchanged', 'refused')) throw malformed('run items');
        out.results.push(...r.results);
        out.adopted += r.adopted;
        out.moved += r.moved;
        out.unchanged += r.unchanged;
        out.refused += r.refused;
      }
      return out;
    },

    async history(batchId, req) {
      const out: ImportResult = { inserted: 0, unchanged: 0 };
      for (const part of historyCalls(req)) {
        const r = await post<ImportResult>(`/batches/${encodeURIComponent(batchId)}/history`, part);
        if (!counts(r, 'inserted', 'unchanged')) throw malformed('history');
        out.inserted += r.inserted;
        out.unchanged += r.unchanged;
      }
      return out;
    },

    async ledger(batchId, entries) {
      const out: ImportResult = { inserted: 0, unchanged: 0 };
      for (const chunk of chunks(entries, HISTORY_MAX)) {
        const r = await post<ImportResult>(`/batches/${encodeURIComponent(batchId)}/ledger`, { entries: chunk });
        if (!counts(r, 'inserted', 'unchanged')) throw malformed('ledger');
        out.inserted += r.inserted;
        out.unchanged += r.unchanged;
      }
      return out;
    },
  };
}

function chunks<T>(all: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < all.length; i += size) out.push(all.slice(i, i + size));
  return out;
}

function mismatch(what: string, got: unknown, sent: number): TargetError {
  return new TargetError(`bulk ${what}: the server answered ${Array.isArray(got) ? got.length : 'no'} results for ${sent} ${what}`, undefined, 1);
}

/**
 * What an error body says that is safe to repeat: a short lowercase code (`details.reason`, else `code`) and whether the server
 * marked the failure retryable. Never free text: the body may carry values.
 */
async function errorOf(res: Response): Promise<{ code: string | undefined; retryable: boolean }> {
  try {
    const b = (await res.json()) as { code?: unknown; details?: { reason?: unknown; retryable?: unknown } | null };
    const w = [b.details?.reason, b.code].find((x): x is string => typeof x === 'string' && SAFE_WORD.test(x));
    return { code: w, retryable: b.details?.retryable === true };
  } catch {
    return { code: undefined, retryable: false };
  }
}

function counts(r: unknown, ...fields: string[]): boolean {
  return typeof r === 'object' && r !== null && fields.every((f) => Number.isSafeInteger((r as Record<string, unknown>)[f]));
}

function malformed(what: string): TargetError {
  return new TargetError(`${what}: the server's answer has no usable counts`, undefined, 1);
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The base URL, normalised: https (plain http only to this machine), no credentials, query or fragment. */
function baseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new TargetRefused('the target url is not a valid url');
  }
  const local = LOOPBACK.has(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) throw new TargetRefused('the target url must be https');
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') throw new TargetRefused('the target url must not carry credentials, a query or a fragment');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

const KEY_MAX = 200;
/** A name that is the same for the same batch, so a resumed run reopens it. */
function defaultKey(kind: BatchKind, tableId: string | undefined, source: string): string {
  const key = `${kind}:${tableId ?? 'ledger'}:${source}`;
  return key.length <= KEY_MAX ? key : `${kind}:${createHash('sha256').update(key).digest('hex')}`;
}

type HistoryPiece = { kind: 'runs'; workflowId: string; rowId: string; entries: HistoryEntry[] } | { kind: 'rows'; rowId: string; entries: HistoryEntry[] };

/** Splits a history request into calls of at most 500 entries; an item with more is split across calls (its entry keys make that harmless). */
function historyCalls(req: HistoryRequest): { runs?: unknown[]; rows?: unknown[] }[] {
  const pieces: HistoryPiece[] = [];
  for (const r of req.runs ?? []) for (const entries of chunks(r.entries, HISTORY_MAX)) pieces.push({ kind: 'runs', workflowId: r.workflowId, rowId: r.rowId, entries });
  for (const r of req.rows ?? []) for (const entries of chunks(r.entries, HISTORY_MAX)) pieces.push({ kind: 'rows', rowId: r.rowId, entries });
  const calls: { runs?: unknown[]; rows?: unknown[] }[] = [];
  let cur: { runs?: unknown[]; rows?: unknown[] } = {};
  let used = 0;
  for (const p of pieces) {
    if (used > 0 && used + p.entries.length > HISTORY_MAX) {
      calls.push(cur);
      cur = {};
      used = 0;
    }
    if (p.kind === 'runs') (cur.runs ??= []).push({ workflowId: p.workflowId, rowId: p.rowId, entries: p.entries });
    else (cur.rows ??= []).push({ rowId: p.rowId, entries: p.entries });
    used += p.entries.length;
  }
  if (used > 0) calls.push(cur);
  return calls;
}
