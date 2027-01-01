import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import type { Request, Response } from 'express';
import { finalize, type Observable } from 'rxjs';
import { tryGetRequestContext } from './request-context';

/** A Postgres WAL position `X/Y`, case-insensitive (§4/§7). Format only — numeric clamping is `ReplicaRouter`'s job. */
const MIN_LSN_RE = /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/i;

/** The reads that are POST for their body's size (`rowIds`; `QueryController` `…/query`): read-your-writes like their GET. */
const READ_POST_RE = /^\/v1\/tables\/[^/]+\/(?:rows|export|facets\/[^/]+|group-counts\/[^/]+)\/query\/?$/i;

const firstHeader = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/**
 * (Rev 6, decision X6, Task 12a) Global. On a `GET`, a well-formed `x-wb-min-lsn` is stored in the request context
 * (`rc.minLsn`) for controllers to pass as `withTenantRead`'s `minLsn` — malformed values are ignored, never a 4xx (a
 * too-high value is clamped by `ReplicaRouter`, F13, not here — that needs the primary's LSN, which this interceptor
 * has no reason to fetch on every request). On every response, when this request committed a write,
 * `DbService.lastCommitLsn()` is echoed as `x-wb-lsn` (set exactly once, whether the handler succeeded or threw). A
 * tenant-resolved request (`rc.workspaceId` set by `TenantGuard`) also gets `x-wb-workspace: <workspace id>` (exposed
 * through CORS), which the platform client uses to key its per-workspace LSN store on routes like `/v1/tables/T/rows`.
 */
@Injectable()
export class LsnInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    if (req.method === 'GET' || (req.method === 'POST' && READ_POST_RE.test(req.path))) {
      const raw = firstHeader(req.headers['x-wb-min-lsn']);
      if (typeof raw === 'string' && MIN_LSN_RE.test(raw)) {
        const rc = tryGetRequestContext();
        if (rc) rc.minLsn = raw;
      }
    }

    return next.handle().pipe(
      finalize(() => {
        if (res.headersSent) return;
        const rc = tryGetRequestContext();
        // the workspace this response belongs to, so a client can attribute `x-wb-lsn` (and the next read's
        // `x-wb-min-lsn`) on routes whose path carries no workspace id (`/v1/tables/T/rows`); only tenant-resolved requests
        if (rc?.workspaceId) res.setHeader('x-wb-workspace', rc.workspaceId);
        if (rc?.lastCommitLsn) res.setHeader('x-wb-lsn', rc.lastCommitLsn);
      }),
    );
  }
}
