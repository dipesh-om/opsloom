// Guarded outbound HTTP shared by the integrations executor (O), Inflow page fetches (E) and connector/webhook jobs
// (D); ported from v2 main:packages/core/src/server/integrations/http.ts. node:http(s) with the SSRF guard as the
// socket lookup (the checked address is the one connected to), an overall timeout, a response size cap and same-host
// redirects only, each re-checked. Inflow passes maxBytes: INFLOW_LIMITS.responseBytes, timeoutMs: INFLOW_LIMITS.timeoutMs.
import http from 'node:http';
import https from 'node:https';
import { BlockedRequestError, checkUrl, guardedLookup, type GuardOptions, type LookupFn } from './ssrf';

export const MAX_RESPONSE_BYTES = 1_048_576;
export const MAX_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 100;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 3;
const USER_AGENT = 'workflow-builder-platform/3';

export class UpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

export type HttpRequest = { method: string; url: string; headers: Record<string, string>; body: string | Uint8Array | null };
export type HttpResult = { status: number; headers: Record<string, string>; text: string; url: string };
export type HttpOptions = GuardOptions & {
  timeoutMs: number;
  /** Response cap in bytes (default MAX_RESPONSE_BYTES). */
  maxBytes?: number;
  /** Redirects followed before 'Too many redirects' (default 3). */
  maxRedirects?: number;
  /** DNS resolver override (tests). */
  resolver?: LookupFn;
  /** Aborts the exchange (Track D Task 9: a job's `perform` deadline); an abort is an `UpstreamError('Aborted')`. */
  signal?: AbortSignal;
};

function sameHost(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.host === b.host;
}

function once(
  req: HttpRequest,
  url: URL,
  opts: HttpOptions,
  signal: AbortSignal,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  const maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
  const mod = url.protocol === 'https:' ? https : http;
  // Accept-Encoding is always identity (the size cap counts the bytes as received); a configured header can't change it.
  const own = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.toLowerCase() !== 'accept-encoding'));
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, ...own, 'Accept-Encoding': 'identity' };
  if (req.body !== null) headers['Content-Length'] = String(Buffer.byteLength(req.body));
  return new Promise((resolve, reject) => {
    const r = mod.request(
      url,
      { method: req.method, headers, lookup: guardedLookup(opts, opts.resolver) as never, signal },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            res.destroy();
            reject(new UpstreamError(`Response is larger than ${Math.round(maxBytes / 1024)} KB`));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', reject);
      },
    );
    r.on('error', reject);
    if (req.body !== null) r.write(req.body);
    r.end();
  });
}

/**
 * Performs a guarded request. Throws BlockedRequestError (SSRF, including a redirect to another host),
 * UpstreamError (size, redirect count, timeout) or a network error. The timeout (clamped 100 ms–30 s) covers the
 * whole exchange, redirects included.
 */
export async function performRequest(req: HttpRequest, opts: HttpOptions): Promise<HttpResult> {
  const timeoutMs = Math.min(Math.max(opts.timeoutMs || DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = (): void => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    // inside the try: a blocked target throws here, and the finally must still clear the timer and the abort listener
    let current = { ...req };
    let url = checkUrl(req.url, opts);
    const start = url;
    for (let hop = 0; ; hop++) {
      const res = await once(current, url, opts, controller.signal).catch((e: unknown) => {
        if (opts.signal?.aborted) throw new UpstreamError('Aborted');
        if (controller.signal.aborted) throw new UpstreamError(`Timed out after ${timeoutMs} ms`);
        throw e;
      });
      const location = typeof res.headers.location === 'string' ? res.headers.location : null;
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        if (hop >= (opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS)) throw new UpstreamError('Too many redirects');
        let target: string;
        try {
          target = new URL(location, url).toString();
        } catch {
          throw new UpstreamError('Invalid redirect location');
        }
        const next = checkUrl(target, opts);
        if (!sameHost(next, start)) throw new BlockedRequestError(`Redirect to another host (${next.host}) refused`);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && current.method === 'POST')) {
          const headers = Object.fromEntries(
            Object.entries(current.headers).filter(([k]) => k.toLowerCase() !== 'content-type'),
          );
          current = { ...current, method: 'GET', body: null, headers };
        }
        url = next;
        continue;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
      return { status: res.status, headers, text: res.text, url: url.toString() };
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
