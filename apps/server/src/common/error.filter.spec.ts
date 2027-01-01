import { type ArgumentsHost, HttpException, Logger, MethodNotAllowedException } from '@nestjs/common';
import { z } from 'zod';
import { PlatformError } from './errors';
import { ZodValidationPipe } from './zod.pipe';
import { PlatformErrorFilter, render } from './error.filter';

const hostWith = (res: { status: jest.Mock; json: jest.Mock; headersSent?: boolean }): ArgumentsHost =>
  ({ switchToHttp: () => ({ getResponse: () => res }) }) as unknown as ArgumentsHost;

describe('[platform] error envelope', () => {
  test('PlatformError renders catalog status and envelope', () => {
    const { status, body } = render(new PlatformError('row_changed', 'Data changed, run the checks again'));
    expect(status).toBe(409);
    expect(body).toEqual({ code: 'row_changed', message: 'Data changed, run the checks again' });
  });
  test('unknown errors become 500 internal without leaking the message', () => {
    const { status, body } = render(new Error('password=hunter2 select * from x'));
    expect(status).toBe(500);
    expect(body).toEqual({ code: 'internal', message: 'Internal error' });
  });
  test('body-parser too large becomes 413 payload_too_large', () =>
    expect(render(Object.assign(new Error('x'), { type: 'entity.too.large' })).status).toBe(413));
  test('a corrupt request encoding (zlib error exposed as 400) is 400; a server-side error with a Z_ code stays 500', () => {
    expect(render(Object.assign(new Error('incorrect header check'), { code: 'Z_DATA_ERROR', status: 400, expose: true })).status).toBe(400);
    expect(render(Object.assign(new Error('zlib boom'), { code: 'Z_BUF_ERROR', status: 500 })).status).toBe(500);
    expect(render(Object.assign(new Error('zlib boom'), { code: 'Z_DATA_ERROR' })).status).toBe(500);
  });
  test('ZodValidationPipe failure renders 422 validation_failed with details.issues', () => {
    const pipe = new ZodValidationPipe(z.object({ name: z.string().min(1) }));
    expect(pipe.transform({ name: 'ok' })).toEqual({ name: 'ok' });
    let thrown: unknown;
    try {
      pipe.transform({ name: 42 });
    } catch (e) {
      thrown = e;
    }
    const { status, body } = render(thrown);
    expect(status).toBe(422);
    expect(body.code).toBe('validation_failed');
    expect((body.details as { issues: { path: unknown[] }[] }).issues[0].path).toEqual(['name']);
  });

  test('HTTP exceptions with statuses outside the catalog map to the nearest catalog code', () => {
    const cases: [number, number, string][] = [
      [405, 404, 'not_found'], // no route for this method
      [410, 404, 'not_found'],
      [406, 400, 'bad_request'],
      [408, 400, 'bad_request'],
      [414, 400, 'bad_request'],
      [418, 400, 'bad_request'],
      [501, 500, 'internal'],
      [502, 500, 'internal'],
    ];
    for (const [httpStatus, status, code] of cases) {
      const r = render(new HttpException('x', httpStatus));
      expect([httpStatus, r.status, r.body.code]).toEqual([httpStatus, status, code]);
    }
    expect(render(new MethodNotAllowedException()).body.code).toBe('not_found');
  });

  test('body-parser request.aborted (client went away mid-body) → 400 bad_request, logged at warn not error', () => {
    const aborted = Object.assign(new Error('request aborted'), { type: 'request.aborted', status: 400 });
    expect(render(aborted)).toEqual({ status: 400, body: { code: 'bad_request', message: 'Request aborted by the client' } });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      new PlatformErrorFilter().catch(aborted, hostWith(res));
      expect(res.status).toHaveBeenCalledWith(400);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test('Retry-After is set only for a finite, non-negative retryAfterSeconds', () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const header = (v: unknown): unknown[] | undefined => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
      new PlatformErrorFilter().catch(new PlatformError('queue_backpressure', 'busy', { retryAfterSeconds: v }), hostWith(res as never));
      return res.setHeader.mock.calls[0];
    };
    expect(header(Number.NaN)).toBeUndefined();
    expect(header(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(header(-3)).toBeUndefined();
    expect(header(0)).toEqual(['Retry-After', '0']);
    expect(header(2.2)).toEqual(['Retry-After', '3']);
  });

  test('rate_limited carries Retry-After from details.retryAfterSeconds, other codes do not', () => {
    const headers = (code: 'rate_limited' | 'conflict'): unknown[][] => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
      new PlatformErrorFilter().catch(new PlatformError(code, 'slow down', { retryAfterSeconds: 7 }), hostWith(res as never));
      return res.setHeader.mock.calls;
    };
    expect(headers('rate_limited')).toEqual([['Retry-After', '7']]);
    expect(headers('conflict')).toEqual([]);
  });
});
