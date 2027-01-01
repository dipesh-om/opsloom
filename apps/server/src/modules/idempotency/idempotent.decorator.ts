import { SetMetadata } from '@nestjs/common';

export const IDEMPOTENT_KEY = 'wb:idempotent';

/** Request header (lower-case, as Node exposes it) carrying the client's key. */
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
/** Response header on a replayed answer. */
export const IDEMPOTENT_REPLAYED_HEADER = 'idempotent-replayed';

/**
 * (02 §3, Rev 7 H6) Marks a route as accepting `Idempotency-Key`. `route` is a stable id (e.g. `rows.create`,
 * `transitions`) for logs, metrics and OpenAPI only; since Rev 7b F4 it is not part of the key or the hash.
 * `IdempotencyInterceptor` checks and replays; the handler must call `IdempotencyService.bind(tx, ctx, key)` inside the
 * transaction that commits its effect.
 */
export const Idempotent = (route: string): MethodDecorator => SetMetadata(IDEMPOTENT_KEY, route);
