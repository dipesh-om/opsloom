import type { ResolvedEnv } from './env.ts';
import { CliError, clean } from './output.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const TIMEOUT_MS = 30_000;
/** The most bytes of one response the CLI reads (the export is one JSON document). */
export const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
const JOB_DEADLINE_MS = 30 * 60_000;

export interface Job<T> {
  status: 'pending' | 'running' | 'done' | 'failed';
  result?: T;
  error?: string;
}

/**
 * The job resource shape is an assumption until the plan/apply tasks define it: `{ status: 'pending'|'running'|'done'|'failed', result?, error? }`.
 */
function asJob(v: unknown): Job<unknown> {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  const status = o?.status;
  if (status !== 'pending' && status !== 'running' && status !== 'done' && status !== 'failed') throw new CliError(1, 'the server answered a job in a shape this CLI does not understand', 'protocol');
  return { status, result: o!.result, error: typeof o!.error === 'string' ? o!.error : undefined };
}

/** The server API as the CLI calls it: `Authorization: Bearer <key>` (the api-key guard's header), JSON bodies, no redirects. */
export class ConfigClient {
  readonly #base: URL;
  readonly #key: string;

  constructor(env: ResolvedEnv, key: string) {
    let u: URL;
    try {
      u = new URL(env.serverUrl);
    } catch {
      throw new CliError(1, `environment ${env.name}: server is not a URL`, 'config');
    }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname))) {
      throw new CliError(1, `environment ${env.name}: the API key is only sent over https (or http to localhost), not ${u.protocol}//${u.hostname}`, 'config');
    }
    if (!u.pathname.endsWith('/')) u.pathname += '/';
    this.#base = u;
    this.#key = key;
  }

  async #call<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    const url = new URL(path.replace(/^\/+/, ''), this.#base);
    if (url.origin !== this.#base.origin || !url.pathname.startsWith(this.#base.pathname)) throw new CliError(1, 'refusing a request that leaves the environment server', 'config');
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { authorization: `Bearer ${this.#key}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new CliError(1, `cannot reach ${this.#base.origin}: ${e instanceof Error ? e.name : 'network error'}`, 'network');
    }
    if (res.status >= 300 && res.status < 400) throw new CliError(1, `the server answered ${res.status} (a redirect); refusing to follow it with the API key`, 'protocol');
    const text = await readCapped(res);
    if (!res.ok) throw describe(res.status, text, url.pathname.slice(this.#base.pathname.length));
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CliError(1, `the server answered ${res.status} with a body that is not JSON`, 'protocol');
    }
  }

  get<T>(path: string): Promise<T> {
    return this.#call<T>('GET', path);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.#call<T>('POST', path, body);
  }

  put<T>(path: string, body: unknown): Promise<T> {
    return this.#call<T>('PUT', path, body);
  }

  /** Polls a job resource until it is done (its `result`, passed through `parse` when given) or failed, or the deadline passes. */
  async waitJob<T>(path: string, pollMs = 1000, opts: { timeoutMs?: number; parse?: (v: unknown) => T } = {}): Promise<T> {
    const until = Date.now() + (opts.timeoutMs ?? JOB_DEADLINE_MS);
    for (;;) {
      const job = asJob(await this.get<unknown>(path));
      if (job.status === 'done') return opts.parse ? opts.parse(job.result) : (job.result as T);
      if (job.status === 'failed') throw new CliError(1, `the server job failed${job.error ? `: ${clean(job.error)}` : ''}`, 'server_error');
      if (Date.now() + pollMs > until) throw new CliError(1, 'gave up waiting for the server job (deadline passed)', 'server_error');
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}

/** The body as text, read while streaming and refused past the cap. */
async function readCapped(res: Response): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await res.body?.cancel();
    throw new CliError(1, 'the server response is larger than the CLI accepts', 'protocol');
  }
  if (!res.body) return '';
  const chunks: Uint8Array[] = [];
  let n = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new CliError(1, 'the server response is larger than the CLI accepts', 'protocol');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The workspace segment of a `v1/workspaces/<x>/...` path when it is not an id (a slug), else null. */
function slugSegment(path: string): string | null {
  const m = /^v1\/workspaces\/([^/]+)/.exec(path);
  return m && !UUID_RE.test(m[1]!) ? m[1]! : null;
}

function describe(status: number, text: string, path = ''): CliError {
  let detail = '';
  let code = '';
  let creatorGone = false;
  try {
    const b: unknown = JSON.parse(text);
    const m = b && typeof b === 'object' ? (b as { message?: unknown }).message : undefined;
    if (typeof m === 'string') detail = `: ${clean(m)}`;
    const c = b && typeof b === 'object' ? (b as { code?: unknown }).code : undefined;
    if (typeof c === 'string') code = clean(c);
    const d = b && typeof b === 'object' ? (b as { details?: unknown }).details : undefined;
    creatorGone = !!d && typeof d === 'object' && (d as { reason?: unknown }).reason === 'key_creator_unavailable';
  } catch {
    /* no JSON body */
  }
  if (status === 401) return new CliError(1, `the server answered 401${detail} (the key was refused: revoked, wrong environment, or the key requires request signing, which wb does not support yet)`, 'auth_refused');
  if (status === 403 && creatorGone) return new CliError(1, `the server answered 403${detail} (the person who created this key has left the workspace or no longer has the rights the key needs; create a new key as a current admin)`, 'auth_refused');
  if (status === 403) {
    const hint = slugSegment(path) ? ' (API keys must name the workspace by id)' : '';
    return new CliError(1, `the server answered 403${code ? ` ${code}` : ''}${detail || ': no message'}${hint}`, 'auth_refused');
  }
  return new CliError(1, `the server answered ${status}${detail}`, 'server_error');
}
