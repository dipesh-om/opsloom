import { type CallHandler, type ExecutionContext, Inject, Injectable, Logger, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { catchError, defer, map, type Observable, throwError } from 'rxjs';
import type { Pool } from 'pg';
import { CONTRACT_KEY, type ContractSpec } from '../../common/contract';
import { PlatformError } from '../../common/errors';
import { getRequestContext } from '../../common/request-context';
import { ENV, type Env } from '../../config/env';
import { ReplicaRouter } from '../../db/replica-router';
import { tenantContext } from '../tenant/tenant.guard';
import { canonicalJson, isValidIdempotencyKey, requestHash } from './request-hash';
import {
  idempotencyInProgress,
  idempotencyMismatch,
  type IdempotencyState,
  IdempotencyService,
  IdempotentReplay,
  setIdempotencyState,
  type StoredRequest,
} from './idempotency.service';
import { IDEMPOTENCY_KEY_HEADER, IDEMPOTENT_KEY, IDEMPOTENT_REPLAYED_HEADER } from './idempotent.decorator';

const isDryRun = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && !Array.isArray(body) && (body as { dryRun?: unknown }).dryRun === true;

/**
 * (frozen, 02 §3, Rev 7 H6 / Rev 7b F4) Global; acts only on `@Idempotent(route)` routes and **only checks and
 * replays** — the row is written by `IdempotencyService.bind` in the handler's effect transaction.
 * No header → the route behaves as before; an invalid one → 400 `bad_request`; a `dryRun: true` body ignores it.
 * Before the handler, one short `withTenant` read of `(ws, actor_id, key)`: another `request_hash` → 422
 * `idempotency_mismatch`; `done` → the stored status and body with `idempotent-replayed: true` (handler not called);
 * `in_progress` → 409 `idempotency_in_progress`; absent → the handler runs. After it, a keyed request whose handler
 * never called `bind` fails with `idempotency_not_bound: <route>` (500 in development and tests, logged in
 * production), and a bound one is answered with the response `bind` stored, so the first answer and every replay match.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  readonly #logger = new Logger('IdempotencyInterceptor');

  constructor(
    private readonly reflector: Reflector,
    private readonly idempotency: IdempotencyService,
    @Inject(ENV) private readonly env: Env,
    private readonly replicaRouter: ReplicaRouter<Pool>,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') return next.handle();
    const route = this.reflector.get<string | undefined>(IDEMPOTENT_KEY, context.getHandler());
    if (!route) return next.handle();

    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const header = req.headers[IDEMPOTENCY_KEY_HEADER];
    if (header === undefined) return next.handle();
    const key = Array.isArray(header) ? header.join(',') : header;
    if (!isValidIdempotencyKey(key)) {
      throw new PlatformError('bad_request', 'Idempotency-Key must be 8–128 characters of A-Z, a-z, 0-9, "_", ".", ":" or "-"');
    }

    const contract = this.reflector.get<ContractSpec | undefined>(CONTRACT_KEY, context.getHandler());
    const concretePath = (req.originalUrl ?? req.url).split('?')[0];
    const state: IdempotencyState = {
      route,
      key: isDryRun(req.body) ? null : key,
      requestHash: requestHash(req.method, concretePath, req.body),
      responseSchema: contract?.response ?? null,
      responseStatus: () => res.statusCode,
      bound: false,
    };
    setIdempotencyState(getRequestContext(), state);
    if (state.key === null) return next.handle(); // dry run: nothing stored, nothing replayed

    const stored = await this.idempotency.lookup(tenantContext(), key);
    if (stored) {
      if (stored.requestHash !== state.requestHash) throw idempotencyMismatch();
      if (stored.status !== 'done') throw idempotencyInProgress();
      return this.#replay(res, stored);
    }

    return next.handle().pipe(
      map((result) => this.#after(state, result)),
      catchError((err: unknown) => (err instanceof IdempotentReplay ? this.#replay(res, err.stored) : throwError(() => err))),
    );
  }

  #after(state: IdempotencyState, result: unknown): unknown {
    if (!state.bound) {
      const err = new Error(`idempotency_not_bound: ${state.route}`);
      if (this.env.NODE_ENV !== 'production') throw err;
      this.#logger.error(err.message);
      return result;
    }
    if (!state.stored) {
      // bind ran in a transaction that did not commit through DbService's hooks; nothing to answer from
      this.#logger.error(`${state.route}: bound but no response was stored`);
      return result;
    }
    if (canonicalJson(this.idempotency.serializeResponse(state, result)) !== canonicalJson(state.stored.value)) {
      this.#logger.warn(`${state.route}: the handler's response differs from the committed one; answering with the committed response`);
    }
    return state.stored.value ?? undefined;
  }

  /**
   * Answers with the stored status and body. The row has no commit-LSN column, so `x-wb-lsn` is the primary's current
   * WAL position (`ReplicaRouter.primaryLsn({ fresh: true })`: never the ≤ 1 s cache, which may predate the first attempt's commit): the first attempt committed before it, so echoing it as
   * `x-wb-min-lsn` keeps the client's next read read-your-writes. Best effort: an unavailable LSN just omits the header.
   */
  #replay(res: Response, stored: StoredRequest): Observable<unknown> {
    return defer(async () => {
      if (stored.responseStatus !== null) res.status(stored.responseStatus);
      res.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
      // LsnInterceptor (inner) does not run for a replay answered before the handler, so the workspace header is set here too
      res.setHeader('x-wb-workspace', tenantContext().workspaceId);
      try {
        res.setHeader('x-wb-lsn', await this.replicaRouter.primaryLsn({ fresh: true }));
      } catch (err) {
        this.#logger.warn(`replay without x-wb-lsn: ${err instanceof Error ? err.message : String(err)}`);
      }
      return stored.response ?? undefined;
    });
  }
}
