import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { ENV, type Env } from '../../config/env';
import { AccessModule } from '../access/access.module';
import { FunctionsModule } from '../functions/functions.module';
import { RowsModule } from '../rows/rows.module';
import { RulesModule } from '../rules/rules.module';
import { TablesModule } from '../tables/tables.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { GoogleSheetsConnector } from './connectors/google-sheets.connector';
import { RestConnector } from './connectors/rest.connector';
import { ConnectionsController } from './connections/connections.controller';
import { InflowConnectionsService } from './connections/connections.service';
import { InflowSecretStore } from './connections/secret-store';
import { InflowOAuthController } from './oauth/oauth.controller';
import { InflowOAuthService } from './oauth/oauth.service';
import { StorageModule } from '../../common/storage/storage.module';
import { SecretsModule } from '../../common/secrets/secrets.module';
import { CsvController } from './csv/csv.controller';
import { InflowImportAccess } from './csv/import-access';
import { InflowCsvSource } from './csv/csv-source';
import { InflowCsvWorker } from './csv/csv.worker';
import { PreviewController } from './preview/preview.controller';
import { InflowPreviewService } from './preview/preview.service';
import { InflowRunHistory } from './runs/run-history.service';
import { RunsController } from './runs/runs.controller';
import { SyncsController } from './syncs/syncs.controller';
import { InflowSyncsService } from './syncs/syncs.service';
import { ConnectorTypesController } from './registry/connector-types.controller';
import { InflowMatchResolver } from './mapping/match-resolver';
import { InflowRegistry } from './registry/registry';
import { InflowAlerts, INFLOW_NOTIFIER, SqlInflowNotifier } from './runtime/alerts';
import { InflowFinishWorker } from './runtime/finish.worker';
import { DEFAULT_INFLOW_LIMITS, InflowHttp, InflowLimits } from './runtime/http';
import { InflowJobHooks } from './runtime/job-hooks';
import { InflowPageWorker } from './runtime/page.worker';
import { InflowReapedWorker } from './runtime/reaped.worker';
import { InflowQuotas } from './runtime/quotas';
import { InflowRateBucket } from './runtime/rate-bucket';
import { InflowRunSteps } from './runtime/run-steps';
import { InflowRuleLogic } from './runtime/rule-logic';
import { InflowRunNotifier } from './runtime/run-notify';
import { InflowRunsService } from './runtime/runs.service';
import { InflowUpserter } from './runtime/upserter';
import { InflowWebhookGate } from './webhook/gate';
import { InflowWebhookIpLimiter } from './webhook/ip-limiter';
import { WebhookController } from './webhook/webhook.controller';
import { InflowWebhookService } from './webhook/webhook.service';

/**
 * Track E: Inflow (02 §3 InflowModule). H registers its SaaS connectors on the exported `InflowRegistry` and stores its
 * OAuth tokens through the exported `InflowSecretStore`. WorkspaceModule supplies `AuditService` and the permission checks.
 */
@Module({
  imports: [AccessModule, WorkspaceModule, TablesModule, RowsModule, FunctionsModule, RulesModule, StorageModule, SecretsModule],
  controllers: [ConnectorTypesController, ConnectionsController, SyncsController, RunsController, CsvController, WebhookController, PreviewController, InflowOAuthController],
  providers: [
    InflowRegistry,
    InflowSecretStore,
    InflowConnectionsService,
    InflowSyncsService,
    InflowMatchResolver,
    InflowImportAccess,
    InflowQuotas,
    InflowUpserter,
    { provide: InflowLimits, useValue: DEFAULT_INFLOW_LIMITS },
    InflowHttp,
    InflowRateBucket,
    InflowJobHooks,
    InflowRunsService,
    InflowRunHistory,
    { provide: INFLOW_NOTIFIER, useClass: SqlInflowNotifier },
    InflowRunNotifier,
    InflowAlerts,
    InflowRunSteps,
    InflowRuleLogic,
    InflowPageWorker,
    InflowCsvSource,
    InflowPreviewService,
    InflowCsvWorker,
    InflowWebhookService,
    InflowWebhookIpLimiter,
    InflowWebhookGate,
    InflowFinishWorker,
    InflowReapedWorker,
    InflowOAuthService,
  ],
  exports: [InflowRegistry, InflowSecretStore, InflowConnectionsService, InflowSyncsService, InflowQuotas, InflowUpserter, InflowHttp, InflowRunsService, InflowRateBucket, InflowJobHooks, InflowAlerts, INFLOW_NOTIFIER, InflowOAuthService],
})
export class InflowModule implements OnModuleInit {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly registry: InflowRegistry,
    private readonly connections: InflowConnectionsService,
    private readonly oauth: InflowOAuthService,
  ) {}

  /** The real `rest` connector replaces the manifest-only placeholder; H registers its own the same way. */
  onModuleInit(): void {
    this.registry.register(new RestConnector());
    this.registry.register(new GoogleSheetsConnector({ apiBase: this.env.GOOGLE_API_BASE }));
    // H: every `ConnectionRuntime.getAccessToken` (run, test connection) goes through the OAuth service
    this.connections.useAccessTokenProvider((ws, connectionId) => this.oauth.getAccessToken(ws, connectionId), (ws, connectionId) => this.oauth.peekAccessToken(ws, connectionId));
  }
}
