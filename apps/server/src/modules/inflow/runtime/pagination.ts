import type { StreamManifest } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { readPath } from './json-path';

/**
 * Where a run is in a stream; JSON, stored in `inflow_run_pages.cursor`. `pageNo` counts from 0. `token` is the page
 * number (`page`), the offset (`offset`), the upstream cursor (`cursor`), the absolute next URL (`link_header`), or
 * null for the first page of `cursor`/`link_header` and for `none`.
 *
 * Task 2's `registry/connector.ts` owns the connector interfaces; it re-exports this type from here
 * (`export type { PageState } from '../runtime/pagination'`) so both files agree on one definition.
 */
export type PageState = { pageNo: number; token: string | number | null; extra?: Record<string, unknown> };

export type Pagination = StreamManifest['pagination'];

export interface PageResponse {
  body: unknown;
  headers: Record<string, string>;
  recordCount: number;
  /** The absolute URL that was fetched; relative Link targets resolve against it. */
  requestUrl: string;
}

const invalid = (message: string, details?: unknown): PlatformError => new PlatformError('invalid_config', message, details);

function requireParam(p: Pagination): string {
  if (!p.param) throw invalid(`Pagination "${p.kind}" needs a param`, { kind: p.kind });
  return p.param;
}

function assertPageSize(pageSize: number): void {
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) throw invalid('Page size must be a positive integer', { pageSize });
}

function intToken(state: PageState, kind: string): number {
  const t = state.token;
  if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 0) throw invalid(`Stored ${kind} token is not a non-negative integer`, { token: t });
  return t;
}

function sizeQuery(p: Pagination, pageSize: number): Record<string, string> {
  return p.sizeParam ? { [p.sizeParam]: String(pageSize) } : {};
}

function assertKind(kind: unknown): asserts kind is Pagination['kind'] {
  if (kind !== 'page' && kind !== 'offset' && kind !== 'cursor' && kind !== 'link_header' && kind !== 'none') {
    throw invalid(`Unknown pagination kind ${JSON.stringify(kind)}`, { kind });
  }
}

/** The state of the first page: `page` → token 1, `offset` → 0, the others → null. */
export function firstPage(p: Pagination): PageState {
  assertKind(p.kind);
  if (p.kind === 'page') return { pageNo: 0, token: 1 };
  if (p.kind === 'offset') return { pageNo: 0, token: 0 };
  return { pageNo: 0, token: null };
}

/**
 * The query parameters for `state` (and, for `link_header` after the first page, the absolute URL to fetch instead of
 * the stream path; its query is taken verbatim, so no parameters are added).
 */
export function pageRequest(p: Pagination, state: PageState, pageSize: number): { query: Record<string, string>; url?: string } {
  assertKind(p.kind);
  assertPageSize(pageSize);
  switch (p.kind) {
    case 'page':
    case 'offset':
      return { query: { [requireParam(p)]: String(intToken(state, p.kind)), ...sizeQuery(p, pageSize) } };
    case 'cursor': {
      const param = requireParam(p);
      return state.token === null || state.token === ''
        ? { query: sizeQuery(p, pageSize) }
        : { query: { [param]: String(state.token), ...sizeQuery(p, pageSize) } };
    }
    case 'link_header':
      if (state.token === null) return { query: sizeQuery(p, pageSize) };
      if (typeof state.token !== 'string') throw invalid('Stored link_header token is not a URL', { token: state.token });
      return { query: {}, url: state.token };
    case 'none':
      return { query: {} };
  }
}

/** The state of the page after `state`, or null when the stream is exhausted. */
export function nextPage(p: Pagination, state: PageState, res: PageResponse, pageSize: number): PageState | null {
  assertKind(p.kind);
  assertPageSize(pageSize);
  const pageNo = state.pageNo + 1;
  switch (p.kind) {
    case 'page': {
      requireParam(p);
      const token = intToken(state, 'page');
      // A short (or empty) page is the last one.
      return res.recordCount > 0 && res.recordCount >= pageSize ? { pageNo, token: token + 1 } : null;
    }
    case 'offset': {
      requireParam(p);
      const token = intToken(state, 'offset');
      return res.recordCount > 0 ? { pageNo, token: token + res.recordCount } : null;
    }
    case 'cursor': {
      requireParam(p);
      if (!p.cursorPath) throw invalid('Pagination "cursor" needs a cursorPath', { kind: p.kind });
      const next = readPath(res.body, p.cursorPath);
      let token: string | number;
      if (typeof next === 'string') token = next;
      else if (typeof next === 'number' && Number.isFinite(next)) token = next;
      else return null; // null, absent, or not a scalar
      if (token === '') return null;
      if (state.token !== null && String(state.token) === String(token)) return null; // a repeated token would loop
      return { pageNo, token };
    }
    case 'link_header': {
      const url = nextLinkUrl(res.headers, res.requestUrl);
      return url === null ? null : { pageNo, token: url };
    }
    case 'none':
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// RFC 8288 Link header

export interface ParsedLink {
  uri: string;
  /** Parameter names lower-cased; the first occurrence of a name wins (RFC 8288 §3.3 for `rel`). */
  params: Record<string, string>;
}

const TCHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/;

/**
 * Parses a Link header field value (`#link-value`, RFC 8288 §3). Quoted strings may hold `,` and `;`; URIs are read up
 * to `>`, so commas inside them are safe. Malformed link-values are skipped up to the next top-level comma.
 */
export function parseLinkHeader(value: string): ParsedLink[] {
  const links: ParsedLink[] = [];
  const n = value.length;
  let i = 0;
  const ows = () => {
    while (i < n && (value[i] === ' ' || value[i] === '\t')) i++;
  };
  const skipToNextLink = () => {
    let quoted = false;
    while (i < n) {
      const c = value[i];
      if (quoted) {
        if (c === '\\') i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === ',') break;
      i++;
    }
    i++; // past the comma
  };

  while (i < n) {
    ows();
    if (value[i] === ',') {
      i++;
      continue;
    }
    if (i >= n) break;
    if (value[i] !== '<') {
      skipToNextLink();
      continue;
    }
    const close = value.indexOf('>', i + 1);
    if (close < 0) break;
    const uri = value.slice(i + 1, close).trim();
    i = close + 1;
    const params: Record<string, string> = Object.create(null);
    let ok = true;
    for (;;) {
      ows();
      if (i >= n) break;
      if (value[i] === ',') {
        i++;
        break;
      }
      if (value[i] !== ';') {
        ok = false;
        skipToNextLink();
        break;
      }
      i++;
      ows();
      const start = i;
      while (i < n && TCHAR.test(value[i])) i++;
      const name = value.slice(start, i).toLowerCase();
      if (!name) {
        ok = false;
        skipToNextLink();
        break;
      }
      ows();
      let paramValue = '';
      if (value[i] === '=') {
        i++;
        ows();
        if (value[i] === '"') {
          i++;
          let closed = false;
          while (i < n) {
            const c = value[i];
            if (c === '\\' && i + 1 < n) {
              paramValue += value[i + 1];
              i += 2;
            } else if (c === '"') {
              i++;
              closed = true;
              break;
            } else {
              paramValue += c;
              i++;
            }
          }
          if (!closed) {
            ok = false;
            break;
          }
        } else {
          const vs = i;
          while (i < n && value[i] !== ';' && value[i] !== ',' && value[i] !== ' ' && value[i] !== '\t') i++;
          paramValue = value.slice(vs, i);
        }
      }
      if (!(name in params)) params[name] = paramValue;
    }
    if (ok) links.push({ uri, params: { ...params } });
  }
  return links;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  let out: string | undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== name) continue;
    const s = Array.isArray(v) ? v.join(', ') : String(v);
    out = out === undefined ? s : `${out}, ${s}`;
  }
  return out;
}

/**
 * The absolute URL of the first `rel="next"` link (rel is a space-separated, case-insensitive list), or null when there
 * is none, it does not resolve, it is not http(s), it leaves the request's origin (scheme, host and port), it carries
 * userinfo, or it points back at the page just fetched.
 */
function nextLinkUrl(headers: Record<string, string>, requestUrl: string): string | null {
  const raw = headerValue(headers, 'link');
  if (!raw) return null;
  let base: URL;
  try {
    base = new URL(requestUrl);
  } catch {
    return null;
  }
  const link = parseLinkHeader(raw).find((l) => (l.params.rel ?? '').toLowerCase().split(/[ \t]+/).includes('next'));
  if (!link) return null;
  let next: URL;
  try {
    next = new URL(link.uri, base);
  } catch {
    return null;
  }
  if (next.protocol !== 'https:' && next.protocol !== 'http:') return null;
  if (next.origin !== base.origin) return null;
  if (next.username !== '' || next.password !== '') return null; // userinfo is invisible to `origin`
  if (next.href === base.href) return null;
  return next.href;
}
