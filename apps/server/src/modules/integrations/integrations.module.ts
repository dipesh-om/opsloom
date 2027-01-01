import { Module } from '@nestjs/common';
import { performRequest } from '../../common/http/transport';
import { StorageModule } from '../../common/storage/storage.module';
import { AccessModule } from '../access/access.module';
import { TenantModule } from '../tenant/tenant.module';
import { SecretsModule } from '../../common/secrets/secrets.module';
import { TablesModule } from '../tables/tables.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { relayRulesFromEnv } from '../../common/mail/relay-validation';
import { SecretBox } from '../../common/secrets/secret-box';
import { DbService } from '../../db/db.service';
import { CircuitBreaker, circuitBreakerFactory } from './circuit-breaker';
import { DbRelayStore } from './channels/db-relay.store';
import { CHANNEL_SENDER, senderFromEnv } from './channels/sender.port';
import { WorkspaceRelaySender } from './channels/workspace-relay.sender';
import { ConnectorsController } from './connectors.controller';
import { ExecuteController } from './execute.controller';
import { ConnectorsService } from './connectors.service';
import { IntegrationsRepo } from './integrations.repo';
import { HTTP_TRANSPORT, IntegrationsService } from './integrations.service';
import { LedgerService } from './ledger.service';
import { CompositeNativeResolver, NATIVE_OPERATION_RESOLVER, NativeOperationBinding } from './native-operation.port';
import { NativeOperationRegistry } from './payments/native-operations';
import { VendorInstallController } from './vendors/vendor-install.controller';
import { VendorInstallService } from './vendors/vendor-install.service';
import { RowFileCells } from './row-file-cells';
import { OcrOperations } from './vendors/ocr/ocr.operations';
import { UberOperations } from './vendors/uber/uber.operations';
import { VendorNativeResolver } from './vendors/vendor-native-resolver';
import { OperationsService } from './operations.service';
import { IntegrationsRateLimiter } from './rate-limit';
import { RowView } from './row-view';
import { RUN_READ_ACCESS, RunReadAccessBinding } from './run-access.port';
import { SecretsService } from './secrets.service';
import { NotificationChannelsController } from './delivery/channels.controller';
import { EmailSettingsController } from './delivery/email-settings.controller';
import { EmailSettingsService } from './delivery/email-settings.service';
import { NotificationChannelsService } from './delivery/channels.service';
import { NotificationDeliveryController } from './delivery/delivery.controller';
import { NotificationDeliveryService } from './delivery/delivery.service';
import { NotificationPreferencesController } from './delivery/preferences.controller';
import { NotificationPreferencesService } from './delivery/preferences.service';
import { DeliveryWorker } from './delivery/delivery.worker';
import { NotificationTemplatesController } from './templates/templates.controller';
import { NotificationTemplatesService } from './templates/templates.service';

/**
 * Integrations (Track O): connectors, operations and Vault secrets (Task 13), the executor and ledger (Task 14).
 * `WorkspaceModule` provides `AuditService`; `AccessModule`/`TablesModule` back the row and run access checks.
 * `SecretsService` is the only provider that touches the secret store. Rebindable tokens: `RUN_READ_ACCESS` (D),
 * `HTTP_TRANSPORT` (tests).
 */
@Module({
  imports: [WorkspaceModule, AccessModule, TablesModule, TenantModule, SecretsModule, StorageModule],
  controllers: [VendorInstallController, ConnectorsController, ExecuteController, NotificationTemplatesController, NotificationDeliveryController, NotificationChannelsController, EmailSettingsController, NotificationPreferencesController],
  providers: [
    ConnectorsService,
    NotificationTemplatesService,
    NotificationDeliveryService,
    NotificationChannelsService,
    EmailSettingsService,
    NotificationPreferencesService,
    DeliveryWorker,
    OperationsService,
    SecretsService,
    IntegrationsRepo,
    IntegrationsService,
    LedgerService,
    RowView,
    { provide: CircuitBreaker, useFactory: circuitBreakerFactory, inject: [DbService] },
    { provide: RunReadAccessBinding, useFactory: () => new RunReadAccessBinding() },
    { provide: RUN_READ_ACCESS, useExisting: RunReadAccessBinding },
    // CE-I3: one binding, bound here exactly once to a composite; PaymentsModule adds the payment resolver (priority 0), the vendor packs follow
    NativeOperationRegistry,
    VendorNativeResolver,
    VendorInstallService,
    RowFileCells,
    OcrOperations,
    UberOperations,
    { provide: CompositeNativeResolver, useFactory: () => new CompositeNativeResolver() },
    { provide: NativeOperationBinding, useFactory: (c: CompositeNativeResolver) => { const b = new NativeOperationBinding(); b.bind(c); return b; }, inject: [CompositeNativeResolver] },
    { provide: NATIVE_OPERATION_RESOLVER, useExisting: NativeOperationBinding },
    IntegrationsRateLimiter,
    { provide: HTTP_TRANSPORT, useValue: performRequest },
    // the deployment's sender, plus a workspace's own relay for the delivery worker only (`sendFor`); identity keeps `CHANNEL_SENDER_PROVIDER` (deployment only)
    {
      provide: CHANNEL_SENDER,
      inject: [DbService, SecretBox],
      useFactory: (db: DbService, box: SecretBox) => new WorkspaceRelaySender(senderFromEnv(), new DbRelayStore(db, box), { guard: { allowPrivate: relayRulesFromEnv(process.env).devRelay } }),
    },
  ],
  exports: [ConnectorsService, NotificationTemplatesService, NotificationDeliveryService, NotificationPreferencesService, OperationsService, SecretsService, IntegrationsService, CircuitBreaker, RUN_READ_ACCESS, RunReadAccessBinding, IntegrationsRateLimiter, NativeOperationBinding, NATIVE_OPERATION_RESOLVER, CompositeNativeResolver, NativeOperationRegistry, IntegrationsRepo, CHANNEL_SENDER],
})
export class IntegrationsModule {
  constructor(composite: CompositeNativeResolver, vendors: VendorNativeResolver) {
    composite.add(vendors, 10);
  }
}
