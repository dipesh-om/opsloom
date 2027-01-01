import { RESPONSE_PASSTHROUGH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import type { Request } from 'express';
import { PlatformError } from '../../common/errors';
import { BREAK_GLASS_HEADER } from './platform.guard';

export { BREAK_GLASS_HEADER };

/** Test seam: when `false`, `TenantGuard` skips the method allow-list (the DB's read-only transaction is then the only wall). Default true. */
export const BREAK_GLASS_METHOD_CHECK = Symbol('BREAK_GLASS_METHOD_CHECK');

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The grant id named by `x-wb-break-glass`, or null when the header is absent. A malformed or repeated header is 400 `bad_request`. */
export function breakGlassHeader(req: Pick<Request, 'headers'>): string | null {
  const raw = req.headers[BREAK_GLASS_HEADER];
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !GUID_RE.test(raw.trim())) throw new PlatformError('bad_request', 'x-wb-break-glass must be one grant id');
  return raw.trim().toLowerCase();
}

/** `GET /v1/tables/:id/rows`: the route template (never the concrete ids), for the per-read audit row's coalesce key and data. */
export function routeTemplate(req: Pick<Request, 'method' | 'route' | 'path'>): string {
  const p = (req.route as { path?: unknown } | undefined)?.path;
  return `${req.method} ${typeof p === 'string' ? p : req.path}`;
}

/**
 * True when the handler takes the raw response (`@Res()` / `@Next()` without `passthrough`): Nest then skips the interceptors'
 * post-handler stage for the body, so the per-read audit (written after the handler resolves) would not be fail-closed. Such
 * routes (streamed exports) are refused under break-glass. `@Res({ passthrough: true })` is a normal return path and is fine.
 */
export function usesRawResponse(controller: object, handlerName: string): boolean {
  if (Reflect.getMetadata(RESPONSE_PASSTHROUGH_METADATA, controller.constructor, handlerName) === true) return false;
  const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, controller.constructor, handlerName) ?? {}) as Record<string, unknown>;
  return Object.keys(args).some((k) => {
    const type = Number(k.split(':')[0]);
    return type === RouteParamtypes.RESPONSE || type === RouteParamtypes.NEXT;
  });
}

/** Boot guard: the method allow-list may be switched off in tests only. */
export function assertBreakGlassMethodCheck(value: boolean | undefined, nodeEnv: string | undefined): void {
  if (nodeEnv === 'production' && value !== true) throw new Error('BREAK_GLASS_METHOD_CHECK must be true in production');
}
