import { renderInputs } from '@wb/forms/logic';
import { type ConnectionTestResult, StreamManifestSchema, type StreamManifest } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { ClientCredentialsCache, TokenResponseError } from '../../../common/http/client-credentials';
import { secretNeedles } from '../../../common/http/scrub';
import type { ConnectionRuntime, FetchContext, InflowConnectorImpl, InflowHttpClient, PageResult } from '../registry/connector';
import { REST_MANIFEST } from '../registry/manifests';
import { InflowFetchError, scrubError } from '../runtime/errors';
import { extractRecords, parsePath } from '../runtime/json-path';
import { nextPage, pageRequest } from '../runtime/pagination';

// Track E Task 10: the generic REST pull connector, registered as `rest`.

/** The connection config of a `rest` connection. The secret is the key, the token, the password or the client secret. */
export interface RestConfig {
  baseUrl: string;
  auth: 'none' | 'api_key' | 'bearer' | 'basic' | 'oauth2_client_credentials';
  /** api_key: header carrying the key (default X-API-Key). */
  header?: string;
  /** api_key: send the key as this query parameter instead. */
  queryParam?: string;
  /** basic. */
  username?: string;
  /** oauth2_client_credentials. */
  tokenUrl?: string;
  clientId?: string;
  scope?: string;
}

/** What a sync of a `rest` connection puts in `params`. `query` values and `body` are templates over `{cursor, config}`. */
export interface RestSyncParams {
  path: string;
  method?: 'GET' | 'POST';
  query?: Record<string, string>;
  body?: unknown;
  recordPath?: string;
  pagination?: StreamManifest['pagination'];
  /** 1-1000, default 100. */
  pageSize?: number;
}

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;

const invalid = (message: string, details?: unknown): PlatformError => new PlatformError('invalid_config', message, details);

/** `params` of a sync of a `rest` connection, checked for shape (`invalid_config`, before any request). */
function restParams(raw: Record<string, unknown>, stream: StreamManifest): Required<Pick<RestSyncParams, 'path' | 'method' | 'pageSize' | 'recordPath'>> & Pick<RestSyncParams, 'query' | 'body' | 'pagination'> {
  const path = raw.path;
  if (typeof path !== 'string' || !path.startsWith('/')) throw invalid('params.path must be a path starting with "/"', { path: path ?? null });
  const method = raw.method ?? stream.method;
  if (method !== 'GET' && method !== 'POST') throw invalid('params.method must be GET or POST', { method });
  const pageSize = raw.pageSize ?? DEFAULT_PAGE_SIZE;
  if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw invalid(`params.pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`, { pageSize });
  }
  let query: Record<string, string> | undefined;
  if (raw.query !== undefined) {
    const q = raw.query;
    if (q === null || typeof q !== 'object' || Array.isArray(q) || Object.values(q).some((v) => typeof v !== 'string')) {
      throw invalid('params.query must be an object of string templates', { query: typeof q });
    }
    query = q as Record<string, string>;
  }
  const recordPath = raw.recordPath ?? stream.recordPath;
  if (typeof recordPath !== 'string') throw invalid('params.recordPath must be a string', { recordPath: typeof recordPath });
  try {
    parsePath(recordPath);
  } catch (e) {
    throw invalid(`params.recordPath: ${e instanceof Error ? e.message : String(e)}`, { recordPath });
  }
  let pagination: RestSyncParams['pagination'];
  if (raw.pagination !== undefined) {
    const parsed = StreamManifestSchema.shape.pagination.safeParse(raw.pagination);
    if (!parsed.success) throw invalid('params.pagination is not a valid pagination', { issues: parsed.error.issues.map((i) => i.message) });
    pagination = parsed.data;
  }
  return { path, method, pageSize, recordPath, ...(query === undefined ? {} : { query }), ...(raw.body === undefined ? {} : { body: raw.body }), ...(pagination === undefined ? {} : { pagination }) };
}

export class RestConnector implements InflowConnectorImpl {
  readonly manifest = REST_MANIFEST;

  constructor(opts: { maxTokens?: number } = {}) {
    this.#tokens = new ClientCredentialsCache(opts);
  }

  /** Client-credentials tokens by connection id, in memory, until 60 s before they expire. */
  readonly #tokens: ClientCredentialsCache;

  async fetchPage(ctx: FetchContext): Promise<PageResult> {
    const { connection, stream, http } = ctx;
    const cfg = this.#config(connection);
    const params = restParams(ctx.params, stream);
    const { method, pageSize, recordPath } = params;
    const pagination = params.pagination ?? stream.pagination;

    const root = { cursor: ctx.cursorValue, config: connection.config };
    const rendered = params.query === undefined ? {} : (renderInputs(params.query, root) as Record<string, unknown>);
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(rendered)) if (v !== null && v !== undefined) query[k] = typeof v === 'string' ? v : JSON.stringify(v);

    const built = pageRequest(pagination, ctx.page, pageSize);
    const url = built.url ?? this.#url(cfg.baseUrl, params.path);
    const res = await this.#call(connection, http, cfg, {
      url,
      method,
      // a stored next-page URL is taken verbatim; otherwise the templates and then the pagination parameters
      query: built.url === undefined ? { ...query, ...built.query } : {},
      // a GET has no body (as in N's render.ts)
      ...(params.body === undefined || method === 'GET' ? {} : { body: renderInputs(params.body, root) }),
    });
    const records = extractRecords(res.json, recordPath);
    let next = nextPage(pagination, ctx.page, { body: res.json, headers: res.headers, recordCount: records.length, requestUrl: res.url }, pageSize);
    // An upstream may echo the key in its Link URL; the stored cursor must not keep it (InflowHttp adds it again).
    if (next !== null && typeof next.token === 'string' && pagination.kind === 'link_header' && cfg.auth === 'api_key' && cfg.queryParam) {
      const u = new URL(next.token);
      u.searchParams.delete(cfg.queryParam);
      next = { ...next, token: u.toString() };
    }
    return { records, next };
  }

  async test(ctx: { connection: ConnectionRuntime; http: InflowHttpClient }): Promise<ConnectionTestResult> {
    const started = Date.now();
    const done = (r: Omit<ConnectionTestResult, 'durationMs'>): ConnectionTestResult => ({ ...r, durationMs: Date.now() - started });
    try {
      const cfg = this.#config(ctx.connection);
      const res = await this.#call(ctx.connection, ctx.http, cfg, { url: this.#url(cfg.baseUrl, '/'), method: 'GET' });
      return done({ ok: true, status: res.status, message: `Connected (HTTP ${res.status})`, sampleCount: Array.isArray(res.json) ? res.json.length : null });
    } catch (e) {
      if (e instanceof InflowFetchError) return done({ ok: false, status: e.status, message: e.message, sampleCount: null });
      if (e instanceof PlatformError) return done({ ok: false, status: null, message: e.message, sampleCount: null });
      throw e;
    }
  }

  #config(conn: ConnectionRuntime): RestConfig {
    const c = conn.config as Partial<RestConfig>;
    if (typeof c.baseUrl !== 'string' || c.baseUrl === '') throw invalid('The connection has no base URL');
    try {
      new URL(c.baseUrl);
    } catch {
      throw invalid('The connection base URL is not a valid URL');
    }
    return c as RestConfig;
  }

  /** `baseUrl` plus `path`; the result must stay on the base URL's origin. */
  #url(baseUrl: string, path: string): string {
    const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
    if (new URL(url).origin !== new URL(baseUrl).origin) throw invalid('The request path leaves the connection base URL', { path });
    return url;
  }

  /**
   * One request. Static auth kinds are applied by `InflowHttp` (`auth: 'connection'`, credentials to the base URL's
   * origin only). Client credentials are ours: the token goes in the Authorization header and the request passes
   * `auth: 'none'`, so the credentials are never applied twice. Errors are scrubbed of the token here, because the
   * page worker only knows the connection secret.
   */
  async #call(conn: ConnectionRuntime, http: InflowHttpClient, cfg: RestConfig, req: Parameters<InflowHttpClient['request']>[1]) {
    if (cfg.auth !== 'oauth2_client_credentials') return http.request(conn, req);
    let { token, cached } = await this.#token(conn, http, cfg);
    for (;;) {
      try {
        return await http.request(conn, { ...req, auth: 'none', headers: { ...(req.headers ?? {}), Authorization: `Bearer ${token}` } });
      } catch (e) {
        if (e instanceof InflowFetchError && (e.status === 401 || e.status === 403)) {
          // a revoked or expired token: never reuse it; a cached one gets one retry with a fresh token
          this.#tokens.invalidate(conn.id);
          if (cached) {
            ({ token, cached } = await this.#token(conn, http, cfg));
            continue;
          }
        }
        throw scrubError(e, secretNeedles(token));
      }
    }
  }

  async #token(conn: ConnectionRuntime, http: InflowHttpClient, cfg: RestConfig): Promise<{ token: string; cached: boolean }> {
    if (typeof cfg.tokenUrl !== 'string' || cfg.tokenUrl === '') throw invalid('oauth2_client_credentials needs a tokenUrl');
    if (typeof cfg.clientId !== 'string' || cfg.clientId === '') throw invalid('oauth2_client_credentials needs a clientId');
    const secret = await conn.getSecret();
    if (secret === null || secret === '') throw invalid('The connection has no client secret');
    try {
      return await this.#tokens.token(conn.id, { tokenUrl: cfg.tokenUrl, clientId: cfg.clientId, ...(cfg.scope ? { scope: cfg.scope } : {}), secret }, async (req) => {
        try {
          return (await http.request(conn, { url: req.url, method: 'POST', headers: req.headers, body: req.body, auth: 'none' })).json;
        } catch (e) {
          throw scrubError(e, secretNeedles(secret));
        }
      });
    } catch (e) {
      if (e instanceof TokenResponseError) throw new InflowFetchError(e.message, { code: e.code });
      throw e;
    }
  }
}
