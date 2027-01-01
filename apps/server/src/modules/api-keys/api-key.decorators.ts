import { SetMetadata } from '@nestjs/common';
import type { ApiKeyScope as Scope } from '@wb/types';

export const API_KEY_SCOPE_KEY = 'wb:api-key-scopes';

/**
 * Declares the scope(s) an API key needs to call this route (all of them). Deny by default: a route without this
 * decorator is never reachable with an API key (403), whatever scopes the key holds. User requests ignore it.
 * `JwtGuard` enforces it; `TenantGuard` still confines the key to its own workspace.
 */
export const ApiKeyScope = (...scopes: [Scope, ...Scope[]]): MethodDecorator & ClassDecorator => SetMetadata(API_KEY_SCOPE_KEY, scopes);
