// Request rendering for connector operations (spec §2.14.1 templates, §2.14.2 steps 8 and 11). Ported from v2
// main:packages/core/src/server/integrations/render.ts with camelCase connector/operation fields; v2's
// validateInputs is not ported (Track O replaces it with the typed input contract).
//
// Templates use {{inputs.x}}: a template that is exactly "{{path}}" keeps the value's JSON type, mixed text
// interpolates (renderInputs from @wb/forms/logic, the same function the forms runtime uses). Path tokens are
// URL-encoded; the rendered URL keeps the connector's origin and stays under its base path.
import { getJsonPath, mapOutput, renderInputs, resolvePath, toText } from '@wb/forms/logic';
import { passesLegacyChecked } from '../logic/legacy';
import type { ConnectorDTO, IntegrationOperation } from '@wb/types';
import { applyAuth } from './apply-auth';

export const MAX_INPUT_BYTES = 32 * 1024;

export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

export interface RenderedRequest {
  method: IntegrationOperation['method'];
  url: string;
  headers: Record<string, string>;
  body: string | null;
  /** `url` with an api_key_query secret replaced by •••; safe to log and hash. */
  safeUrl: string;
}

/**
 * Renders a path template, URL-encoding every interpolated value. encodeURIComponent leaves dots alone, so a value
 * of "." or ".." would become a dot segment that URL parsing collapses (walking out of the connector's base path,
 * e.g. /v1/tenant/42/items/.. → /v1/tenant/42): those are refused.
 */
export function renderPath(tpl: string, root: unknown): string {
  return (tpl ?? '').replace(/\{\{\s*([A-Za-z0-9_.$]+)\s*\}\}/g, (_m, path: string) => {
    const text = toText(resolvePath(root, path)) ?? '';
    if (text === '.' || text === '..') throw new InputError("A path input can't be . or ..");
    return encodeURIComponent(text);
  });
}

function headerText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const t = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
  return t === '' ? null : t.replace(/[\r\n]/g, ' ');
}

/**
 * Builds the HTTP request for an operation: baseUrl + path, query, default + operation headers, body (not for GET),
 * then connector auth with the secret. Throws InputError when the rendered URL leaves the connector's origin or base
 * path, or when the connector needs a secret and has none.
 */
export function renderRequest(
  connector: Pick<ConnectorDTO, 'baseUrl' | 'authType' | 'authConfig' | 'defaultHeaders'>,
  operation: Pick<IntegrationOperation, 'method' | 'path' | 'query' | 'headers' | 'body'>,
  inputs: Record<string, unknown>,
  secret: string | null,
): RenderedRequest {
  const root = { inputs };
  let base: URL;
  try {
    base = new URL(connector.baseUrl);
  } catch {
    throw new InputError("The connector's base URL is invalid");
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  const path = renderPath(operation.path ?? '', root);
  // A path shaped like an authority (protocol-relative "//host" or userinfo "@host") is refused outright, even though
  // joining it under the base would keep the host. Interpolated values can't produce these: they are URL-encoded.
  if (/^[/\\]{2}/.test(path) || path.startsWith('@')) throw new InputError("The rendered path leaves the connector's host");
  let url: URL;
  try {
    url = new URL(`${base.origin}${basePath}${path.startsWith('/') || path === '' ? path : `/${path}`}`);
  } catch {
    throw new InputError('The rendered URL is invalid');
  }
  if (url.origin !== base.origin) throw new InputError("The rendered path leaves the connector's host");
  // Belt and braces: whatever the operation's static path does, the result stays under the base path.
  if (basePath && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
    throw new InputError("The rendered path leaves the connector's base path");
  }
  for (const [k, v] of base.searchParams) url.searchParams.append(k, v);

  for (const [k, tpl] of Object.entries(operation.query ?? {})) {
    const v = renderInputs(tpl, root);
    const list = Array.isArray(v) ? v : [v];
    for (const item of list) {
      const t = headerText(item);
      if (t !== null) url.searchParams.append(k, t);
    }
  }

  const headers: Record<string, string> = {};
  const setHeader = (k: string, v: unknown) => {
    const t = headerText(v);
    if (t === null) return;
    for (const existing of Object.keys(headers)) if (existing.toLowerCase() === k.toLowerCase()) delete headers[existing];
    headers[k] = t;
  };
  for (const [k, v] of Object.entries(connector.defaultHeaders ?? {})) setHeader(k, renderInputs(v, root));
  for (const [k, v] of Object.entries(operation.headers ?? {})) setHeader(k, renderInputs(v, root));
  if (!Object.keys(headers).some((h) => h.toLowerCase() === 'accept')) headers.Accept = 'application/json';

  let body: string | null = null;
  if (operation.method !== 'GET' && operation.body !== null && operation.body !== undefined) {
    const rendered = renderInputs(operation.body, root);
    const hasType = Object.keys(headers).some((h) => h.toLowerCase() === 'content-type');
    if (typeof rendered === 'string') {
      body = rendered;
      if (!hasType) headers['Content-Type'] = 'text/plain; charset=utf-8';
    } else {
      body = JSON.stringify(rendered);
      if (!hasType) headers['Content-Type'] = 'application/json';
    }
  }

  const cfg = connector.authConfig ?? {};
  let secretParam: string | null = null;
  // oauth2_client_credentials: the executor adds the bearer token at call time, so nothing is applied here
  if (connector.authType !== 'none' && connector.authType !== 'oauth2_client_credentials') {
    if (!secret) throw new InputError('The connector has no secret set');
    ({ secretParam } = applyAuth(connector.authType, cfg, secret, url, setHeader));
  }

  const safe = new URL(url.toString());
  if (secretParam) safe.searchParams.set(secretParam, '•••');
  return { method: operation.method, url: url.toString(), headers, body, safeUrl: safe.toString() };
}

/** Whether a Content-Type header's media type (parameters ignored) is application/json. */
export function isJsonContentType(header: string | null): boolean {
  return (header ?? '').split(';')[0].trim().toLowerCase() === 'application/json';
}

/** Parses a response body: JSON when it parses (whatever the content type says), else the text. */
export function parseBody(text: string, contentType: string | null): unknown {
  const t = text.trim();
  if (t === '') return null;
  if ((contentType ?? '').includes('json') || t.startsWith('{') || t.startsWith('[')) {
    try {
      return JSON.parse(t);
    } catch {
      return text;
    }
  }
  return text;
}

/** successCondition: JSONLogic over {status, body}; default 200–299. */
export function isSuccess(condition: unknown, status: number, body: unknown): boolean {
  if (condition === null || condition === undefined) return status >= 200 && status < 300;
  // a rule that errors at runtime (an unknown operator, a limit) is not a success, and is logged by the evaluator (A11)
  return passesLegacyChecked(condition, { status, body }, { dialect: 'forms' }).passed;
}

/**
 * outputMapping applied to the body (an empty mapping passes the whole body through; mapOutput semantics). Hardened
 * against prototype keys: getJsonPath follows inherited properties, so `$.constructor` / `$.__proto__` would map a
 * function or Object.prototype (a parsed body has no other non-JSON values) — those map to null; and a mapping key
 * `__proto__` is defined as an own property instead of replacing the output's prototype.
 */
export function mapResponse(body: unknown, mapping: Record<string, string> | null | undefined): unknown {
  if (!mapping || Object.keys(mapping).length === 0) return mapOutput(body, mapping);
  const out: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(mapping)) {
    const v = getJsonPath(body, path);
    const safe = v === undefined || typeof v === 'function' || v === Object.prototype || v === Array.prototype ? null : v;
    Object.defineProperty(out, name, { value: safe, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export { getJsonPath };
