import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'wb:public';

/** Opts a route (or controller) out of the global `JwtGuard` (02 §3 "public"). */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);

export const IS_INTERNAL_KEY = 'wb:internal';
export const INTERNAL_SCOPES_KEY = 'wb:internal-scopes';

/** One internal scope name: lowercase letters and digits in segments joined by `.`, `_`, `:` or `-` (e.g. `jobs`, `rows.write`). */
export const INTERNAL_SCOPE_RE = /^[a-z][a-z0-9]*(?:[._:-][a-z0-9]+)*$/;

/**
 * Service-to-service route (02 §3 "Internal token", N): `JwtGuard` accepts only header `x-wb-internal` (an
 * `InternalTokenService` token) here and sets the `system` actor; a user JWT is 403 `forbidden`. Internal tokens are
 * refused (401) everywhere else. `@Internal()` routes are left out of `/v1/openapi.json`.
 *
 * (FF4) The scopes name what a token must carry (its `scope` claim is a space-separated list): the token needs ALL of
 * them, else 403 `forbidden`. A class-level and a method-level declaration add up. An `@Internal()` with no scope
 * anywhere on the route is deny-by-default: no internal token reaches it. A malformed scope name throws at decoration.
 */
export const Internal = (...scopes: string[]): MethodDecorator & ClassDecorator => {
  for (const sc of scopes) if (!INTERNAL_SCOPE_RE.test(sc)) throw new Error(`invalid internal scope: ${JSON.stringify(sc)}`);
  const internal = SetMetadata(IS_INTERNAL_KEY, true);
  const declared = SetMetadata(INTERNAL_SCOPES_KEY, scopes);
  return ((target: object, key?: string | symbol, descriptor?: PropertyDescriptor) => {
    internal(target, key as string, descriptor as PropertyDescriptor);
    declared(target, key as string, descriptor as PropertyDescriptor);
  }) as MethodDecorator & ClassDecorator;
};
