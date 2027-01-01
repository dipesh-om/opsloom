// @wb/core/platform/client: the typed HTTP client for the platform API (02-interfaces.md §8). Isomorphic: the
// browser uses it directly, and `@wb/core/platform/server` wraps it with the cookie session for RSC and route
// handlers. Every request goes through `send()`, the single place where headers are built and the response is
// read (N extends it with the per-workspace LSN store, Rev 6/7 H3, and the Idempotency-Key, Rev 7 H6 — Task 13g).
import { ERROR_CODES, PlatformHttpError, uuidv7, type ErrorCode } from "@wb/types";
import { readBreakGlassCookies, serializeBreakGlassClear } from "./bg-cookie.ts";
import { readLsnCookies, serializeLsnCookie } from "./lsn-cookie.ts";

export { PlatformHttpError };

/** `window` event the client fires in the browser when a break-glass grant ended (`403 break_glass_expired`). */
export const BREAK_GLASS_ENDED_EVENT = "wb:break-glass-ended";

/** Which app is calling (decision A-10): sent as `x-wb-client`, so row writes record `origin = 'ui'`. */
export type PlatformClientKind = "ops" | "builder" | "admin";

export type QueryValue = string | number | boolean | null | undefined;
export type PlatformQuery = Record<string, QueryValue | readonly QueryValue[]>;

export type PlatformClientOptions = {
  baseUrl: string;
  /** The Better Auth access token (JWT) of the signed-in user, or null (the request goes out without `authorization`). */
  getAccessToken: () => Promise<string | null>;
  client?: PlatformClientKind;
  /**
   * (Rev 7 H3, Task 13h) Seeds the per-workspace LSN store. In the browser this is unnecessary (the client reads
   * `document.cookie` itself); `platformServer()` passes its request's parsed `wb_lsn_<wsid>` cookies here, since a
   * server-rendered client has no `document` and is re-created every request.
   */
  initialLsn?: Record<string, string>;
  /**
   * (Track X) Seeds the break-glass cookies (`wb_bg_<ws>` -> grant id, keyed by workspace id or slug) for a
   * server-rendered client, as `initialLsn` does for the LSN cookies. In the browser the client reads `document.cookie`
   * on every request instead.
   */
  initialBreakGlass?: Record<string, string>;
  /** (Track X) Called with the cookie key after a `403 break_glass_expired` made the client drop that grant (`platformServer()` clears the cookie where it can). */
  onBreakGlassExpired?: (key: string) => void;
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch;
};

/** Per-call options of the writing methods. */
export type PlatformRequestOptions = {
  /**
   * (Rev 7 H6) The `Idempotency-Key` for this user action; overrides the key the client generates on the idempotent
   * routes, and sends one on any other route (e.g. payments/ledger manual postings).
   */
  idempotencyKey?: string;
  /**
   * The POST is a read (its body is the query, e.g. a row-id list too long for a URL): echo `x-wb-min-lsn` like a GET so
   * the read is read-your-writes. Only for the server's `…/query` routes.
   */
  read?: boolean;
};

export type PlatformClient = {
  get<T = unknown>(path: string, query?: PlatformQuery): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, opts?: PlatformRequestOptions): Promise<T>;
  put<T = unknown>(path: string, body?: unknown, opts?: PlatformRequestOptions): Promise<T>;
  patch<T = unknown>(path: string, body?: unknown, opts?: PlatformRequestOptions): Promise<T>;
  /** DELETE; `body` is for the few routes that take one (platform members: `{reason}`). */
  del<T = unknown>(path: string, body?: unknown): Promise<T>;
  /**
   * GET whose body is not JSON (the CSV export): the response bytes as a Blob (with its `content-type`) and the
   * `content-disposition` file name, if any. Same headers, LSN handling and error envelope as `get`; the only
   * place a non-JSON body is read.
   */
  getBlob(path: string, query?: PlatformQuery): Promise<{ blob: Blob; filename: string | null }>;
  /** `getBlob` for a read whose query travels in the body (`POST …/export/query`): see `PlatformRequestOptions.read`. */
  postBlob(path: string, body: unknown): Promise<{ blob: Blob; filename: string | null }>;
  /** (Rev 6, Task 12a) The highest `x-wb-lsn` seen for `ws` so far (in memory), or null. Test-only surface. */
  lsnFor(ws: string): string | null;
  /**
   * (Rev 7 H3, Task 13h) Raises the per-workspace min-LSN, e.g. from a realtime payload's `lsn` before refetching
   * (F, G); never lowers it (a stale or out-of-order event is ignored), and a malformed value is ignored too. Has
   * the same effect as receiving that LSN in an `x-wb-lsn` response header: it also (in the browser) persists to
   * the `wb_lsn_<ws>` cookie.
   */
  raiseMinLsn(ws: string, lsn: string): void;
};

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * (Rev 7 H6) The `@Idempotent(route)` interactive writes of 02 §3: every call carries an `Idempotency-Key` (uuidv7)
 * created when the method is called, i.e. once per user action.
 */
const IDEMPOTENT_ROUTES: readonly { method: Method; path: RegExp }[] = [
  { method: "POST", path: /^\/v1\/tables\/[^/]+\/rows$/ }, // create row (A)
  { method: "PATCH", path: /^\/v1\/tables\/[^/]+\/rows$/ }, // bulk update (A)
  { method: "POST", path: /^\/v1\/tables\/[^/]+\/rows\/[^/]+\/runs\/[^/]+$/ }, // start a bound run (D)
  { method: "POST", path: /^\/v1\/workflows\/[^/]+\/runs$/ }, // start a run (D)
  { method: "POST", path: /^\/v1\/runs\/[^/]+\/transitions\/[^/]+$/ }, // fire a transition (D)
];

export function isIdempotentRoute(method: string, path: string): boolean {
  const p = (path.startsWith("/") ? path : `/${path}`).split("?")[0].replace(/\/+$/, "");
  return IDEMPOTENT_ROUTES.some((r) => r.method === method.toUpperCase() && r.path.test(p));
}

/** Network failures (fetch rejected: no response) of a keyed request are retried with the same key. */
const NETWORK_RETRY_DELAYS_MS = [200, 600];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isAbort = (err: unknown) => (err as { name?: unknown } | null)?.name === "AbortError";

/** The catalog code used when a non-2xx response carries no error envelope (a proxy page, an empty body). */
const FALLBACK_CODE: Record<number, ErrorCode> = {
  400: "bad_request",
  401: "unauthenticated",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  422: "validation_failed",
  429: "rate_limited",
  503: "not_ready",
  504: "pipeline_timeout",
};

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ERROR_CODES, value);
}

// (Rev 6, Task 12a) A Postgres WAL position `X/Y`, compared as a 64-bit value, never as a string. Duplicated from the
// server's `apps/server/src/db/lsn.ts` (tiny, and @wb/core must not depend on the server package).
const LSN_RE = /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/i;
function lsnValue(lsn: string): bigint | null {
  const m = LSN_RE.exec(lsn);
  if (!m) return null;
  const [hi, lo] = lsn.split("/");
  return (BigInt(`0x${hi}`) << 32n) | BigInt(`0x${lo}`);
}

/** `/v1/workspaces/<id>/...` — the one route shape a workspace id can be read from the path alone (02 §3). */
const WORKSPACE_PATH_RE = /^\/v1\/workspaces\/([^/?]+)/;
/** `/v1/<resource>/<id>` — the prefix under which an entity route (`/v1/tables/T/rows`, `/v1/runs/R/...`) lives. */
const ENTITY_PREFIX_RE = /^(\/v1\/[^/?]+\/[^/?]+)/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A workspace id usable as a cookie-name suffix (same rule as `serializeLsnCookie`); guards the `x-wb-workspace` header. */
const WS_ID_RE = /^[A-Za-z0-9_-]+$/;

/** First path resources that are never workspace data, so a lone break-glass cookie is not guessed onto them. */
const NON_WORKSPACE_RESOURCES = new Set(["platform", "profile", "permissions", "invitations"]);

const normalise = (path: string): string => (path.startsWith("/") ? path : `/${path}`);

function workspaceIdFromPath(path: string): string | null {
  return WORKSPACE_PATH_RE.exec(normalise(path))?.[1] ?? null;
}

function entityPrefix(path: string): string | null {
  return ENTITY_PREFIX_RE.exec(normalise(path))?.[1] ?? null;
}

/** `baseUrl` + `path` + the encoded query (undefined values dropped; arrays repeat the key). */
export function buildUrl(baseUrl: string, path: string, query?: PlatformQuery): string {
  const url = new URL(baseUrl.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`));
  for (const [key, raw] of Object.entries(query ?? {})) {
    const values = Array.isArray(raw) ? raw : [raw];
    for (const v of values) if (v !== undefined) url.searchParams.append(key, v === null ? "" : String(v));
  }
  return url.toString();
}

async function readBody(res: Response): Promise<unknown> {
  if (res.status === 204 || res.status === 205) return undefined;
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toHttpError(status: number, body: unknown): PlatformHttpError {
  const env = body && typeof body === "object" ? (body as { code?: unknown; message?: unknown; details?: unknown }) : null;
  const code = isErrorCode(env?.code) ? env.code : (FALLBACK_CODE[status] ?? "internal");
  const message = typeof env?.message === "string" ? env.message : `Platform request failed (${status}).`;
  return new PlatformHttpError(status, code, message, env?.details);
}

/** `typeof document !== "undefined"` without tripping a lint rule on the bare global in a Node-buildable file. */
function browserDocument(): { cookie: string } | null {
  return typeof document === "undefined" ? null : (document as unknown as { cookie: string });
}

/** The file name of a `content-disposition: attachment; filename="x.csv"` header (`filename*=UTF-8''...` wins; a literal `%` never throws). */
export function filenameOf(header: string | null): string | null {
  if (!header) return null;
  const ext = /filename\*\s*=\s*(?:[\w-]+'[^']*')?"?([^";]+)"?/i.exec(header);
  if (ext) {
    try {
      return decodeURIComponent(ext[1]!.trim());
    } catch {
      /* malformed escape: fall through to the plain form */
    }
  }
  const plain = /(?:^|[;\s])filename\s*=\s*(?:"([^"]*)"|([^";]+))/i.exec(header);
  const v = plain ? (plain[1] ?? plain[2] ?? "").trim() : "";
  if (v) return v;
  return ext ? ext[1]!.trim() : null;
}

export function createPlatformClient(opts: PlatformClientOptions): PlatformClient {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  // (Rev 6, Task 12a) highest x-wb-lsn seen per workspace, in memory only (never localStorage — see the module doc).
  const lsnByWorkspace = new Map<string, string>();
  // (Rev 7 H3, Task 13h) seed from platformServer()'s forwarded cookies, else (in the browser) from document.cookie.
  const doc = browserDocument();
  const seed = opts.initialLsn ?? (doc ? readLsnCookies(doc.cookie) : {});
  for (const [ws, lsn] of Object.entries(seed)) if (lsnValue(lsn) !== null) lsnByWorkspace.set(ws, lsn);

  /** Raises `ws`'s stored LSN to `lsn` (never lowers it; a malformed value is ignored); in the browser also
   * persists the rising value to the `wb_lsn_<ws>` cookie (Rev 7 H3). The one place both `send()` (from
   * `x-wb-lsn`) and `raiseMinLsn` (from a realtime payload) update the store. */
  function raise(ws: string, lsn: string): void {
    const prev = lsnByWorkspace.get(ws);
    const prevValue = prev ? lsnValue(prev) : null;
    const nextValue = lsnValue(lsn);
    if (nextValue === null || (prevValue !== null && nextValue <= prevValue)) return;
    lsnByWorkspace.set(ws, lsn);
    if (doc) {
      try {
        doc.cookie = serializeLsnCookie(ws, lsn);
      } catch {
        // an id that cannot be a safe cookie name: keep the in-memory LSN, skip persistence
      }
    }
  }

  // (Track X) break-glass cookies of a server-rendered request; in the browser `document.cookie` is read per request.
  const bgSeed: Record<string, string> = { ...(opts.initialBreakGlass ?? {}) };
  const bgCookies = (): Record<string, string> => (doc ? readBreakGlassCookies(doc.cookie) : bgSeed);

  // (Track N review) `/v1/<resource>/<id>` -> workspace id, learned from `x-wb-workspace` on responses (the server sets it
  // on every tenant-resolved request). Entity routes carry no workspace id in the path, so this is how a POST to
  // `/v1/tables/T/rows` and the next GET under `/v1/tables/T` end up in the same per-workspace LSN store.
  const workspaceByPrefix = new Map<string, string>();

  /** At most this many learned prefixes are kept (oldest evicted first): a long-lived tab never grows the map unbounded. */
  const MAX_LEARNED_PREFIXES = 500;

  /** The workspace whose LSN applies to `path`: a uuid in `/v1/workspaces/<id>`, else the learned prefix. Never a slug
   * (the cookie key is always an id). */
  function workspaceFor(path: string): string | null {
    const fromPath = workspaceIdFromPath(path);
    if (fromPath && UUID_RE.test(fromPath)) return fromPath;
    const prefix = entityPrefix(path);
    return (prefix && workspaceByPrefix.get(prefix)) || null;
  }

  /** After a response: learn the prefix -> workspace mapping from `x-wb-workspace` and store `x-wb-lsn` under it. */
  function learn(path: string, res: Response): void {
    const header = res.headers.get("x-wb-workspace");
    const learned = header && WS_ID_RE.test(header) ? header : null;
    const prefix = entityPrefix(path);
    const fromPath = workspaceIdFromPath(path);
    // only an id is ever a key: a uuid path segment, else the header's id (a slug path segment is not)
    const ws = fromPath && UUID_RE.test(fromPath) ? fromPath : (learned ?? (prefix ? workspaceByPrefix.get(prefix) : null) ?? null);
    if (learned && prefix) {
      workspaceByPrefix.delete(prefix); // re-added last: the map stays in learning order
      workspaceByPrefix.set(prefix, learned);
      while (workspaceByPrefix.size > MAX_LEARNED_PREFIXES) workspaceByPrefix.delete(workspaceByPrefix.keys().next().value as string);
    }
    const lsn = res.headers.get("x-wb-lsn");
    if (ws && lsn) raise(ws, lsn);
  }

  /**
   * (Track X) The break-glass grant for `path`, only when a `wb_bg_<ws>` cookie names this request's workspace: the id or
   * slug in `/v1/workspaces/<seg>`, or the workspace learned for an entity route. An entity route nothing has been
   * learned for yet (the first call to `/v1/tables/T/rows`) gets the grant only when the browser holds exactly one.
   */
  function breakGlassFor(path: string): string | null {
    const cookies = bgCookies();
    const keys = Object.keys(cookies);
    if (keys.length === 0) return null;
    const p = normalise(path);
    let seg: string | null = null;
    try {
      const raw = workspaceIdFromPath(p);
      seg = raw ? decodeURIComponent(raw) : null;
    } catch {
      seg = null;
    }
    const learned = workspaceFor(p);
    for (const key of [seg, learned]) if (key && cookies[key]) return key;
    if (seg || learned || !entityPrefix(p) || NON_WORKSPACE_RESOURCES.has(p.split("/")[2] ?? "")) return null;
    const grants = new Set(Object.values(cookies));
    return grants.size === 1 ? keys[0]! : null;
  }

  /** True when `breakGlassFor` could only guess the workspace (an entity route nothing is learned for): `send` then retries a GET 404 (the client has no HEAD) without the header (a write is never repeated). */
  function isGuessed(path: string, key: string): boolean {
    const p = normalise(path);
    let seg: string | null = null;
    try {
      const raw = workspaceIdFromPath(p);
      seg = raw ? decodeURIComponent(raw) : null;
    } catch {
      seg = null;
    }
    return !(seg && key === seg) && !(key === workspaceFor(p));
  }

  /** Drops the grant under `key` (and every other cookie holding the same grant, the id/slug twin) from the store and the browser. */
  function dropBreakGlass(key: string): void {
    const cookies = bgCookies();
    const grant = cookies[key];
    for (const k of Object.keys(cookies)) {
      if (k !== key && cookies[k] !== grant) continue;
      delete bgSeed[k];
      if (doc) {
        try {
          doc.cookie = serializeBreakGlassClear(k);
        } catch {
          // a key that cannot be a cookie name was never read from a cookie
        }
      }
    }
    opts.onBreakGlassExpired?.(key);
    // the shell's BreakGlassBanner listens, so an open ops tab shows "ended" without a reload
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(BREAK_GLASS_ENDED_EVENT, { detail: { key, grantId: grant } }));
  }

  async function send<T>(
    method: Method,
    path: string,
    init: { query?: PlatformQuery; body?: unknown; idempotencyKey?: string; as?: "blob"; read?: boolean } = {},
  ): Promise<T> {
    // (Rev 7 H6) one key per call of the method (the user action), reused by the retries below
    const idempotencyKey = init.idempotencyKey ?? (isIdempotentRoute(method, path) ? uuidv7() : undefined);
    const headers = new Headers({ accept: init.as === "blob" ? "*/*" : "application/json" });
    const token = await opts.getAccessToken();
    if (token) headers.set("authorization", `Bearer ${token}`);
    if (opts.client) headers.set("x-wb-client", opts.client);
    let body: string | undefined;
    if (init.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.body);
    }
    if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
    // (Rev 6, Task 12a) read-your-writes: echo the highest LSN known for this workspace as x-wb-min-lsn on every GET.
    if (method === "GET" || init.read) {
      const ws = workspaceFor(path);
      const known = ws ? lsnByWorkspace.get(ws) : undefined;
      if (known) headers.set("x-wb-min-lsn", known);
    }
    const bgKey = breakGlassFor(path);
    if (bgKey) headers.set("x-wb-break-glass", bgCookies()[bgKey]!);
    // a guessed grant (single cookie, entity route of an unknown workspace) may belong to another workspace the caller is a plain member of
    let guessed = bgKey !== null && isGuessed(path, bgKey);
    const url = buildUrl(opts.baseUrl, path, init.query);
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await doFetch(url, { method, headers, body, cache: "no-store" });
        break;
      } catch (err) {
        // only a keyed request is safe to repeat: the server replays it instead of applying it twice
        const delay = NETWORK_RETRY_DELAYS_MS[attempt];
        if (!idempotencyKey || delay === undefined || isAbort(err)) throw err;
        await sleep(delay);
      }
    }
    if (guessed && res.status === 404 && method === "GET") {
      guessed = false;
      headers.delete("x-wb-break-glass");
      res = await doFetch(url, { method, headers, body, cache: "no-store" });
    }
    learn(path, res);
    if (init.as === "blob" && res.ok) {
      const blob = await res.blob();
      return { blob, filename: filenameOf(res.headers.get("content-disposition")) } as T;
    }
    const data = await readBody(res);
    if (!res.ok) {
      const err = toHttpError(res.status, data);
      if (bgKey && headers.has("x-wb-break-glass") && err.status === 403 && err.code === "break_glass_expired") dropBreakGlass(bgKey);
      throw err;
    }
    return data as T;
  }

  return {
    get: (path, query) => send("GET", path, { query }),
    post: (path, body, o) => send("POST", path, { body, idempotencyKey: o?.idempotencyKey, read: o?.read }),
    put: (path, body, o) => send("PUT", path, { body, idempotencyKey: o?.idempotencyKey }),
    patch: (path, body, o) => send("PATCH", path, { body, idempotencyKey: o?.idempotencyKey }),
    del: (path, body) => send("DELETE", path, { body }),
    getBlob: (path, query) => send("GET", path, { query, as: "blob" }),
    postBlob: (path, body) => send("POST", path, { body, as: "blob", read: true }),
    lsnFor: (ws) => lsnByWorkspace.get(ws) ?? null,
    raiseMinLsn: raise,
  };
}
