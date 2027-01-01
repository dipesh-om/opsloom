import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { MetricsService } from './metrics.service';

/** The `route` label: the matched Express route pattern (`/v1/workspaces/:ws/me`), else `unmatched`. Never the raw URL. */
export function httpRouteLabel(req: Pick<Request, 'baseUrl' | 'route'>): string {
  const path: unknown = req.route?.path;
  if (typeof path !== 'string') return 'unmatched';
  return `${req.baseUrl ?? ''}${path}` || '/';
}

/**
 * HTTP request metrics (Track N Task 12): `wb_http_requests_total{method,route,status}` and
 * `wb_http_request_duration_seconds{method,route}`, recorded when the response finishes.
 *
 * A middleware rather than a Nest interceptor so that responses produced before interceptors run — guard rejections
 * (401/403/429) and unmatched paths (404) — are counted too (the body parser runs before it, so a 413 is not).
 * Express has set `req.route` to the matched route by the time the response finishes, so the label is the pattern;
 * unmatched requests are `unmatched`. Applied to every route by HealthModule.
 */
@Injectable()
export class MetricsMiddleware implements NestMiddleware {
  constructor(private readonly metrics: MetricsService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const start = process.hrtime.bigint();
    // Nest mounts this middleware as a catch-all route, so req.route is already set (to that route) here: only a route
    // matched later, i.e. a controller route, names the request; otherwise it is `unmatched` (Nest's 404)
    const own: unknown = req.route;
    res.once('finish', () => {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      const route = req.route === own ? 'unmatched' : httpRouteLabel(req);
      this.metrics.httpRequest(req.method, route, res.statusCode, seconds);
    });
    next();
  }
}
