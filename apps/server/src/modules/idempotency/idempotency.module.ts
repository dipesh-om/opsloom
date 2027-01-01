import { Module } from '@nestjs/common';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import { IdempotencyService } from './idempotency.service';

/**
 * (N, Rev 7 H6 / Rev 7b F4) `IdempotencyInterceptor` is installed globally by AppModule (`APP_INTERCEPTOR`) and acts
 * only on `@Idempotent(route)` routes; feature modules (A rows, D engine, payments) import this module for
 * `IdempotencyService.bind`.
 */
@Module({
  providers: [IdempotencyService, IdempotencyInterceptor],
  exports: [IdempotencyService, IdempotencyInterceptor],
})
export class IdempotencyModule {}
