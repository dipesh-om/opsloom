import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../../config/env';
import { RateLimitEvents } from './rate-limit-events';
import { RateLimitGuard } from './ratelimit.guard';
import { API_KEY_RATE_LIMIT_CONFIG, DEFAULT_API_KEY_RATE_LIMIT_CONFIG, DEFAULT_RATE_LIMIT_CONFIG, DEFAULT_USER_RATE_LIMIT_CONFIG, RATE_LIMIT_CONFIG, RATE_LIMIT_EXEMPT, RateLimitService, USER_RATE_LIMIT_CONFIG } from './ratelimit.service';

/**
 * RateLimitService (used directly by public routes and system callers: K, E, D, O) and RateLimitGuard (registered
 * globally by AppModule, after TenantGuard). Global so consumers need not import it. DbModule is global.
 */
@Global()
@Module({
  providers: [RateLimitEvents, RateLimitService, RateLimitGuard, { provide: RATE_LIMIT_CONFIG, useValue: DEFAULT_RATE_LIMIT_CONFIG }, { provide: API_KEY_RATE_LIMIT_CONFIG, useValue: DEFAULT_API_KEY_RATE_LIMIT_CONFIG }, { provide: USER_RATE_LIMIT_CONFIG, useValue: DEFAULT_USER_RATE_LIMIT_CONFIG }, { provide: RATE_LIMIT_EXEMPT, inject: [ENV], useFactory: (env: Pick<Env, 'RATE_LIMIT_SEED_EXEMPT'>): boolean => env.RATE_LIMIT_SEED_EXEMPT }],
  exports: [RateLimitEvents, RateLimitService, RateLimitGuard, RATE_LIMIT_CONFIG, API_KEY_RATE_LIMIT_CONFIG, USER_RATE_LIMIT_CONFIG, RATE_LIMIT_EXEMPT],
})
export class RateLimitModule {}
