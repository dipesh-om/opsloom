import { Global, type MiddlewareConsumer, Module, type NestModule, RequestMethod } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Registry } from 'prom-client';
import { HealthController, MetricsController } from './health.controller';
import { MetricsMiddleware } from './metrics.interceptor';
import { METRICS_REGISTRY, MetricsService } from './metrics.service';
import { OpenApiBuilder } from './openapi.builder';
import { OpenApiController } from './openapi.controller';

/**
 * Health checks, readiness, `/metrics` and `/v1/openapi.json` (Track N Tasks 11–12). Global so producers of metrics
 * (JobsRunner, JobsService, …) inject `MetricsService` — the one app registry, `METRICS_REGISTRY` — without importing it.
 */
@Global()
@Module({
  imports: [DiscoveryModule],
  controllers: [HealthController, MetricsController, OpenApiController],
  providers: [OpenApiBuilder, MetricsService, MetricsMiddleware, { provide: METRICS_REGISTRY, useFactory: () => new Registry() }],
  exports: [OpenApiBuilder, MetricsService, METRICS_REGISTRY],
})
export class HealthModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(MetricsMiddleware).forRoutes({ path: '{*path}', method: RequestMethod.ALL });
  }
}
