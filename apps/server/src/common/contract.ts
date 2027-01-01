import { SetMetadata } from '@nestjs/common';
import type { ZodType } from 'zod';

export const CONTRACT_KEY = 'wb:contract';

/**
 * A route's request/response shapes (02 §3 intro, N-2). Metadata only: request validation stays with
 * `ZodValidationPipe`; `/v1/openapi.json` is generated from these. Use the `@wb/types` `*Schema` exports so the
 * document names them as components (an inline schema is inlined).
 */
export interface ContractSpec {
  /** JSON request body (documented with the schema's input shape). */
  body?: ZodType;
  /** Query string DTO (a `z.object`; each property becomes a query parameter). */
  query?: ZodType;
  /** Path parameters (a `z.object`); path segments it does not cover are documented as strings. */
  params?: ZodType;
  /** Success body (output shape); `null` → the success response has no content. */
  response: ZodType | null;
  /** Success status code; default 200. */
  status?: number;
}

/** Declares a route's contract. Every `/v1` route carries one, public routes included; `@Internal()` routes need none. */
export const Contract = (spec: ContractSpec): MethodDecorator => SetMetadata(CONTRACT_KEY, spec);
