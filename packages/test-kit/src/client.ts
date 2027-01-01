import { assertTestHost } from './guard.ts';
import { KitAssertionError } from './redact.ts';

export interface KitClient {
  get<T = unknown>(path: string): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
  put<T = unknown>(path: string, body?: unknown): Promise<T>;
  patch<T = unknown>(path: string, body?: unknown): Promise<T>;
  del<T = unknown>(path: string): Promise<T>;
}

/** An HTTP failure: status, the platform error code and the path, never the body text. */
export class KitHttpError extends KitAssertionError {
  constructor(keys: { status: number; code: string; path: string }) {
    super('http_error', keys);
    this.name = 'KitHttpError';
  }
}

export interface KitClientOptions {
  baseUrl: string;
  auth: { bearer: () => Promise<string> } | { apiKey: string };
  client?: 'ops' | 'builder';
  allowedHosts?: readonly string[];
  fetch?: typeof fetch;
}

const CODE_RE = /^[a-z][a-z0-9_]{0,60}$/;

export function createKitClient(o: KitClientOptions): KitClient {
  assertTestHost(o.baseUrl, { allowedHosts: o.allowedHosts ?? [] }); // the credential goes to this host
  const base = o.baseUrl.replace(/\/+$/, '');
  const doFetch = o.fetch ?? ((input, init) => fetch(input, init));

  async function call<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    if (!/^\/(?!\/)/.test(path)) throw new KitHttpError({ status: 0, code: 'bad_path', path: 'invalid' });
    const token = 'apiKey' in o.auth ? o.auth.apiKey : await o.auth.bearer();
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          ...extra,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          authorization: `Bearer ${token}`,
          'x-wb-client': o.client ?? 'builder',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      // the runtime's message can echo a header value
      throw new KitHttpError({ status: 0, code: 'network', path: path.split('?')[0]! });
    }
    if (!res.ok) {
      const env = (await res.json().catch(() => null)) as { code?: unknown } | null;
      const code = typeof env?.code === 'string' && CODE_RE.test(env.code) ? env.code : 'unknown';
      throw new KitHttpError({ status: res.status, code, path: path.split('?')[0]! });
    }
    if (res.status === 204) return undefined as T;
    return (await res.json().catch(() => undefined)) as T;
  }

  return {
    get: (p) => call('GET', p),
    post: (p, b, h) => call('POST', p, b, h),
    put: (p, b) => call('PUT', p, b),
    patch: (p, b) => call('PATCH', p, b),
    del: (p) => call('DELETE', p),
  };
}
