import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SecretsModule } from '../../common/secrets/secrets.module';
import { GraphRepo } from '../engine/engine.service';
import { EngineModule } from '../engine/engine.module';
import { ConfigApplyService } from './apply/config-apply.service';
import { ConfigPlanService } from './plan/config-plan.service';
import { ConfigPlanConsumer } from './plan/plan.consumer';
import { TablesModule } from '../tables/tables.module';
import { ConfigDriftService } from './drift/config-drift';
import { ConfigVerifyConsumer } from './verify/verify.consumer';
import { ConfigVerifyService } from './verify/config-verify.service';
import { ConfigController } from './config.controller';
import { ConfigSamplesService } from './config-samples.service';
import { ConfigExportService } from './export/config-export.service';
import { ConfigLockInterceptor } from './lock/config-lock.interceptor';
import { ConfigLockService } from './lock/config-lock.service';
import { NamedSecretsService } from './secrets/named-secrets.service';
import { FunctionsModule } from '../functions/functions.module';
import { ShadowRuntime } from './shadow/shadow-runtime';
import { ConfigWatchService } from './watch/config-watch.service';

/**
 * Workspace config as code. Provides the graph repository itself (the global `DbModule` gives the database): `EngineModule` exports only `EngineService`,
 * and the exporter reads the graph through `GraphRepo` (a stateless reader).
 */
@Module({ imports: [EngineModule, SecretsModule, TablesModule, FunctionsModule], controllers: [ConfigController], providers: [GraphRepo, ConfigExportService, ConfigSamplesService, NamedSecretsService, ConfigApplyService, ConfigPlanService, ConfigPlanConsumer, ConfigVerifyService, ConfigVerifyConsumer, ConfigWatchService, ShadowRuntime, ConfigDriftService, ConfigLockService, { provide: APP_INTERCEPTOR, useClass: ConfigLockInterceptor }], exports: [ConfigExportService, NamedSecretsService, ConfigApplyService, ConfigPlanService, ConfigVerifyService] })
export class ConfigModule {}
