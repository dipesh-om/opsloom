import type { CallHandler, ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import type { Pool } from 'pg';
import { runWithRequestContext } from '../../common/request-context';
import type { Env } from '../../config/env';
import type { ReplicaRouter } from '../../db/replica-router';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import { requestHash } from './request-hash';
import type { IdempotencyService, StoredRequest } from './idempotency.service';
import { IDEMPOTENT_KEY } from './idempotent.decorator';

// Track N review: a replayed answer carries the current primary LSN as x-wb-lsn (the stored row has no LSN column, and
// the current LSN is a valid upper bound). The replay's real commit LSN is <= the primary's current LSN, so a client that echoes it as
// x-wb-min-lsn is guaranteed to read a state containing the first attempt's write. The int spec for the whole flow is
// left to the controller; this covers the interceptor with fakes.

const BODY = { a: 1 };
const PATH = '/v1/tables/T/rows';

function run(opts: { stored: StoredRequest | null; primaryLsn: (o?: { fresh?: boolean }) => Promise<string> }) {
  const headers: Record<string, string> = {};
  const res = { statusCode: 201, setHeader: (k: string, v: string) => (headers[k] = v), status(n: number) { this.statusCode = n; return this; } };
  const req = { method: 'POST', headers: { 'idempotency-key': 'key-12345678' }, body: BODY, originalUrl: PATH, url: PATH };
  const ctx = {
    getType: () => 'http',
    getHandler: () => () => undefined,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
  const reflector = { get: (k: string) => (k === IDEMPOTENT_KEY ? 'rows.create' : undefined) } as unknown as Reflector;
  const service = { lookup: async () => opts.stored } as unknown as IdempotencyService;
  const router = { primaryLsn: opts.primaryLsn } as unknown as ReplicaRouter<Pool>;
  const interceptor = new IdempotencyInterceptor(reflector, service, { NODE_ENV: 'test' } as Env, router);
  const next: CallHandler = { handle: () => of('handler-ran') };
  const actor = { kind: 'user' as const, userId: 'u', roles: [], attributes: {} };
  return runWithRequestContext({ requestId: 'r', actor, workspaceId: 'W' }, async () => {
    const out = await lastValueFrom(await interceptor.intercept(ctx, next));
    return { out, headers, status: res.statusCode };
  });
}

const stored = (): StoredRequest => ({ requestHash: requestHash('POST', PATH, BODY), status: 'done', responseStatus: 201, response: { id: 'row1' } });

describe('[platform] IdempotencyInterceptor replay x-wb-lsn', () => {
  test('a replay sets idempotent-replayed and x-wb-lsn = the current primary LSN', async () => {
    const r = await run({ stored: stored(), primaryLsn: async () => '0/2A0' });
    expect(r.out).toEqual({ id: 'row1' });
    expect(r.status).toBe(201);
    expect(r.headers['idempotent-replayed']).toBe('true');
    expect(r.headers['x-wb-lsn']).toBe('0/2A0');
  });

  test('the replay LSN is read fresh (the router cache may predate the first attempt\'s commit)', async () => {
    let opts: { fresh?: boolean } | undefined;
    await run({ stored: stored(), primaryLsn: async (o) => ((opts = o), '0/1') });
    expect(opts).toEqual({ fresh: true });
  });

  test('when the primary LSN is unavailable the replay is still served, without x-wb-lsn', async () => {
    const r = await run({ stored: stored(), primaryLsn: async () => Promise.reject(new Error('primary LSN unavailable')) });
    expect(r.out).toEqual({ id: 'row1' });
    expect(r.headers['idempotent-replayed']).toBe('true');
    expect(r.headers['x-wb-lsn']).toBeUndefined();
  });

  test('a first execution (nothing stored) does not ask for the primary LSN', async () => {
    let asked = 0;
    // the fake handler never binds, so a non-production interceptor throws idempotency_not_bound; only the LSN matters
    await run({ stored: null, primaryLsn: async () => (asked++, '0/1') }).catch(() => undefined);
    expect(asked).toBe(0);
  });
});
