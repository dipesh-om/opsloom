import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { ERROR_CODES, type ErrorCode, type ErrorEnvelope } from '@wb/types';
import type { Response } from 'express';
import { isPgError, mapPgError } from '../db/pg-errors';
import { PlatformError } from './errors';

export interface RenderedError {
  status: number;
  body: ErrorEnvelope;
}

/** Nest's built-in HTTP exceptions (unknown route, bad method, …) by status. */
const HTTP_STATUS_CODE: Record<number, ErrorCode> = {
  400: 'bad_request',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'validation_failed',
  429: 'rate_limited',
  503: 'not_ready',
};

/**
 * Statuses outside the catalog (02 §6 has no 405, 406, 410, …): the nearest catalog code. 405/410 → `not_found` (no
 * route answers this method/path), other 4xx → `bad_request`, other 5xx → `internal`.
 */
function nearestCode(status: number): ErrorCode {
  const exact = HTTP_STATUS_CODE[status];
  if (exact) return exact;
  if (status === 405 || status === 410) return 'not_found';
  if (status >= 400 && status < 500) return 'bad_request';
  return 'internal';
}

const MESSAGES: Partial<Record<ErrorCode, string>> = {
  bad_request: 'Malformed request',
  not_found: 'Not found',
  payload_too_large: 'Request body is larger than 1 MB',
  unsupported_media_type: 'Unsupported media type',
};

const envelope = (code: ErrorCode, message?: string): RenderedError => ({
  status: ERROR_CODES[code].status,
  body: { code, message: message ?? MESSAGES[code] ?? code },
});

const INTERNAL: RenderedError = { status: 500, body: { code: 'internal', message: 'Internal error' } };

/**
 * Maps anything thrown to `{status, ErrorEnvelope}` (02 §6). Only `PlatformError` messages reach the client; every other
 * error becomes `internal` without its message, so SQL and secrets never leak.
 */
export function render(err: unknown): RenderedError {
  if (err instanceof PlatformError) {
    return err.code === 'internal' ? INTERNAL : { status: err.status, body: err.toEnvelope() };
  }
  // body-parser (express.json) errors carry `type`
  const type = (err as { type?: unknown } | null)?.type;
  if (type === 'entity.too.large') return envelope('payload_too_large');
  if (type === 'entity.parse.failed') return envelope('bad_request', 'Request body is not valid JSON');
  if (type === 'encoding.unsupported' || type === 'charset.unsupported') return envelope('unsupported_media_type');
  if (type === 'request.aborted') return envelope('bad_request', 'Request aborted by the client');
  // a corrupt gzip/deflate body (Content-Encoding) surfaces as a zlib error: a client error, not a 500
  const z = err as { code?: unknown; status?: unknown; expose?: unknown } | null;
  if (/^Z_/.test(String(z?.code ?? '')) && z?.status === 400 && z?.expose === true) return envelope('bad_request', 'Request body could not be decoded');
  if (isPgError(err)) return render(mapPgError(err));
  if (err instanceof HttpException) {
    const code = nearestCode(err.getStatus());
    return code === 'internal' ? INTERNAL : envelope(code);
  }
  return INTERNAL;
}

/** Global filter: every response error is an `ErrorEnvelope` with the catalog status. */
@Catch()
export class PlatformErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('PlatformErrorFilter');

  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const rendered = render(err);
    if (rendered.status >= 500) this.logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    // A client that disconnects mid-body is routine, not a server fault.
    else if ((err as { type?: unknown } | null)?.type === 'request.aborted') this.logger.warn('request aborted by the client');
    if (res.headersSent) return;
    const retryAfter = (rendered.body.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    if ((rendered.body.code === 'queue_backpressure' || rendered.body.code === 'rate_limited') && typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0) res.setHeader('Retry-After', String(Math.ceil(retryAfter)));
    res.status(rendered.status).json(rendered.body);
  }
}
