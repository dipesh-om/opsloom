import { Inject, Injectable } from '@nestjs/common';
import { INFLOW_LIMITS } from '@wb/types';
import { applyAuth, toStaticAuth } from '../../../common/http/apply-auth';
import { retryAfterSeconds } from '../../../common/http/retry-after';
import { secretNeedles, scrubSecret } from '../../../common/http/scrub';
import { BlockedRequestError, guardOptionsFromEnv } from '../../../common/http/ssrf';
import { performRequest, UpstreamError } from '../../../common/http/transport';
import { ENV, type Env } from '../../../config/env';
import type { ConnectionRuntime, InflowHttpClient } from '../registry/connector';
import { InflowFetchError } from './errors';

/** Nest token of the run limits (`INFLOW_LIMITS` plus `maxPages`). Tests override `timeoutMs` only (or `maxPages`). */
export const InflowLimits = Symbol('InflowLimits');

export interface InflowLimitValues {
  responseBytes: number;
  timeoutMs: number;
  csvChunkRows: number;
  /**
   * Pages one run may fetch. A source whose cursor or next-link cycles (A → B → A) would otherwise page for ever; the
   * run fails with `too_many_pages` instead.
   */
  maxPages: number;
  /** Inbound webhooks: requests per minute per client IP, checked in-process before any database access (Task 13). Env-tunable by the deployment's provider. */
  webhookIpPerMinute?: number;
  /** Inbound webhooks: concurrent transactions per workspace (default 4) and per process (default max(2, DB_POOL_MAX / 4)). */
  webhookWorkspaceConcurrency?: number;
  webhookGlobalConcurrency?: number;
  /** `statement_timeout` of the webhook transaction, ms (default 30 s). */
  webhookStatementTimeoutMs?: number;
}

const DEFAULT_MAX_PAGES = 10_000;
export const DEFAULT_WEBHOOK_IP_PER_MINUTE = 600;
export const DEFAULT_WEBHOOK_WORKSPACE_CONCURRENCY = 4;
export const DEFAULT_WEBHOOK_STATEMENT_TIMEOUT_MS = 30_000;

export const DEFAULT_INFLOW_LIMITS: InflowLimitValues = Object.freeze({ ...INFLOW_LIMITS, maxPages: DEFAULT_MAX_PAGES, webhookIpPerMinute: DEFAULT_WEBHOOK_IP_PER_MINUTE });

/** Scrub needles of the connection's static credentials: its secret and, for basic auth, the user name. */
export async function staticNeedles(conn: ConnectionRuntime): Promise<string[]> {
  const secret = await conn.getSecret();
  const username = conn.config.username;
  return secretNeedles(secret, typeof username === 'string' ? { basicUsername: username } : {});
}

/** The connection's current OAuth access token as scrub needles (peeked: never refreshes, so it is safe on an error path). */
export async function tokenNeedles(conn: ConnectionRuntime): Promise<string[]> {
  const token = await (conn.peekAccessToken ? conn.peekAccessToken() : Promise.resolve(null)).catch(() => null);
  return token ? secretNeedles(token) : [];
}

/** `staticNeedles` plus `tokenNeedles`. */
export async function connectionNeedles(conn: ConnectionRuntime): Promise<string[]> {
  return [...(await staticNeedles(conn)), ...(await tokenNeedles(conn))];
}

/** Error text stays short: an upstream error page is not a log. */
const BODY_SNIPPET_CHARS = 300;
const ERROR_BODY_CHARS = 8192;

type Request = Parameters<InflowHttpClient['request']>[1];
type Response = Awaited<ReturnType<InflowHttpClient['request']>>;

/**
 * The HTTP client Inflow connectors fetch through (Track E Task 8; H reuses it). Everything goes through N's
 * `performRequest` (the SSRF guard on every resolved address, same-host redirects only), with the run limits
 * (`INFLOW_LIMITS`: 5 MB, 30 s), the connection's authentication, and a classification of every failure into an
 * `InflowFetchError`: 429, 408, 5xx, timeouts and connection errors are retryable (429/5xx honour `Retry-After`);
 * other 4xx, an SSRF block, an oversized or non-JSON body are not. Error text is scrubbed of the connection secret in
 * its plain, URL-encoded and base64 (basic) forms.
 *
 * The per-connection token bucket is taken by the page worker before the fetch (transaction-scoped, `InflowRateBucket`),
 * not here.
 *
 * `auth: 'connection'` (the default) applies what the connection's config names: `api_key` (header, default
 * `X-API-Key`, or query parameter), `bearer`, `basic` (with `config.username`). `oauth2_client_credentials` is the connector's
 * own token exchange; the connector puts the token in a header and passes `auth: 'none'`. Credentials are only sent to
 * the connection's own origin (`config.baseUrl`): a stored next-page URL that points elsewhere is refused
 * (`cross_origin`), so a hostile upstream cannot redirect the key to another host with a `Link` header.
 */
@Injectable()
export class InflowHttp implements InflowHttpClient {
  constructor(
    @Inject(ENV) private readonly env: Pick<Env, 'INTEGRATIONS_ALLOW_PRIVATE'>,
    @Inject(InflowLimits) private readonly limits: InflowLimitValues,
  ) {}

  async request(conn: ConnectionRuntime, req: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      throw new InflowFetchError('The request URL is not absolute or not valid.', { code: 'invalid_url' });
    }
    for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);

    const headers: Record<string, string> = { Accept: 'application/json', ...(req.headers ?? {}) };
    let body: string | null = null;
    if (req.body !== undefined) {
      body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    }

    let needles: string[] = [];
    let secretParam: string | null = null; // the query parameter carrying the key, removed from the URL we return
    if ((req.auth ?? 'connection') === 'connection') ({ needles, secretParam } = await this.#applyAuth(conn, url, headers));

    let res;
    try {
      res = await performRequest(
        { method: req.method, url: url.toString(), headers, body },
        { ...guardOptionsFromEnv(this.env), timeoutMs: req.timeoutMs ?? this.limits.timeoutMs, maxBytes: this.limits.responseBytes },
      );
    } catch (e) {
      throw this.#classifyError(e, needles);
    }

    // The URL handed back (connectors resolve relative next links against it and store the result as a cursor) must not
    // carry the credential a query-parameter api key put on the request.
    const cleanUrl = ((): string => {
      if (secretParam === null) return res.url;
      const u = new URL(res.url);
      u.searchParams.delete(secretParam);
      return u.toString();
    })();
    if (res.status >= 200 && res.status < 300) {
      if (res.text.trim() === '') return { status: res.status, headers: res.headers, json: null, url: cleanUrl };
      try {
        return { status: res.status, headers: res.headers, json: JSON.parse(res.text) as unknown, url: cleanUrl };
      } catch {
        throw new InflowFetchError('The response is not valid JSON.', { status: res.status, code: 'invalid_json' });
      }
    }
    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    const snippet = scrubSecret(res.text.slice(0, BODY_SNIPPET_CHARS), needles).replace(/\s+/g, ' ').trim();
    throw new InflowFetchError(`HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`, {
      retryable,
      status: res.status,
      retryAfterSec: retryable ? retryAfterSeconds(res.headers) : null,
      code: retryable ? null : 'http_error',
      body: scrubSecret(res.text, needles).slice(0, ERROR_BODY_CHARS), // scrub first: a secret straddling the cut must not survive
    });
  }

  /**
   * Adds the connection's credentials to `headers` / `url`; returns the scrub needles for everything it added and the
   * query parameter that carries the key (if any). Fails closed: credentials are only sent when `config.baseUrl` is a
   * valid URL of the same origin as the request, so a missing or unparsable base URL, or a stored next-page URL on
   * another host (a hostile `Link` header), never receives them.
   */
  async #applyAuth(conn: ConnectionRuntime, url: URL, headers: Record<string, string>): Promise<{ needles: string[]; secretParam: string | null }> {
    const none = { needles: [], secretParam: null };
    const cfg = conn.config;
    const kind = typeof cfg.auth === 'string' ? cfg.auth : null;
    if (kind === 'none' || kind === 'oauth2_client_credentials') return none;

    const sameOrigin = (): void => {
      let origin: string | null = null;
      try {
        origin = typeof cfg.baseUrl === 'string' ? new URL(cfg.baseUrl).origin : null;
      } catch {
        origin = null;
      }
      if (origin === null) throw new InflowFetchError('The connection has no valid base URL, so its credentials are not sent.', { code: 'invalid_config' });
      if (origin !== url.origin) {
        throw new InflowFetchError('Refusing to send the connection credentials to another origin than the connection base URL.', { code: 'cross_origin' });
      }
    };

    if (kind === 'api_key' || kind === 'bearer' || kind === 'basic') {
      const secret = await conn.getSecret();
      if (secret === null || secret === '') return none;
      sameOrigin();
      const username = typeof cfg.username === 'string' ? cfg.username : undefined;
      const needles = secretNeedles(secret, username === undefined ? {} : { basicUsername: username });
      const stat = toStaticAuth(cfg);
      if (stat === null) return none;
      const { secretParam } = applyAuth(stat.kind, stat.cfg, secret, url, (name, value) => {
        headers[name] = value;
      });
      return { needles, secretParam };
    }

    return none; // no static kind: nothing to send
  }

  #classifyError(e: unknown, needles: string[]): InflowFetchError {
    if (e instanceof InflowFetchError) return e;
    const text = scrubSecret(e instanceof Error ? e.message : String(e), needles).slice(0, BODY_SNIPPET_CHARS);
    if (e instanceof BlockedRequestError) return new InflowFetchError(`Request blocked: ${text}`, { code: 'blocked' });
    if (e instanceof UpstreamError) {
      if (/larger than/i.test(e.message)) return new InflowFetchError(`response_too_large: ${text}`, { code: 'response_too_large' });
      if (/timed out/i.test(e.message)) return new InflowFetchError(text, { retryable: true, code: 'timeout' });
      return new InflowFetchError(text, { code: 'upstream' }); // too many redirects, invalid redirect location
    }
    return new InflowFetchError(`Request failed: ${text}`, { retryable: true, code: 'network' });
  }
}
