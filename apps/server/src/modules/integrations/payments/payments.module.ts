import { Module, type OnModuleInit } from '@nestjs/common';
import { AccessModule } from '../../access/access.module';
import { SecretsModule } from '../../../common/secrets/secrets.module';
import { RowsModule } from '../../rows/rows.module';
import { TablesModule } from '../../tables/tables.module';
import { TenantModule } from '../../tenant/tenant.module';
import { WorkspaceModule } from '../../workspace/workspace.module';
import { LedgerModule } from '../../ledger/ledger.module';
import { IntegrationsModule } from '../integrations.module';
import { CompositeNativeResolver } from '../native-operation.port';
import { PaymentInstallController } from './install.controller';
import { PaymentInstallService } from './install.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PaymentNativeResolver } from './native-operations';
import { CashfreeOperations } from './cashfree/cashfree.operations';
import { CashfreeTerminalsController } from './cashfree/cashfree.terminals.controller';
import { CashfreeTerminalsService } from './cashfree/cashfree.terminals.service';
import { RazorpayOperations } from './razorpay/razorpay.operations';
import { RazorpayRefunds } from './razorpay/razorpay.refund';
import { PaymentStatusApplier } from './payment-apply';
import { LedgerBackfill } from './ledger-backfill';
import { PaymentLedger } from './payment-ledger';
import { PaymentReconcileJob } from './reconcile.job';
import { RefundReconciler } from './refund-reconcile';
import { RefundSettler } from './refund-settle';
import { PaymentWebhookController } from './webhook.controller';
import { PaymentsWebhookLimiter } from './webhook.limiter';
import { PaymentWebhookService } from './webhook.service';
import { PaymentWriteBack } from './writeback';

/**
 * Track H: payments. Task 4: install, secrets, the native-operation registry and the resolver O's executor consults.
 * Task 5: the Razorpay operations. Task 6: the Cashfree operations and terminals. Task 7: the webhook receiver (verification, status machine, write-back). Task 8: the reconcile job. Task 9: the read endpoints and bindings.
 */
@Module({
  imports: [LedgerModule, IntegrationsModule, WorkspaceModule, TenantModule, AccessModule, TablesModule, RowsModule, SecretsModule],
  controllers: [PaymentInstallController, CashfreeTerminalsController, PaymentWebhookController, PaymentsController],
  providers: [PaymentsService, PaymentNativeResolver, PaymentInstallService, RazorpayOperations, RazorpayRefunds, CashfreeOperations, CashfreeTerminalsService, PaymentsWebhookLimiter, PaymentWebhookService, PaymentWriteBack, PaymentStatusApplier, PaymentLedger, PaymentReconcileJob, RefundReconciler, RefundSettler, LedgerBackfill],
  exports: [PaymentInstallService],
})
export class PaymentsModule implements OnModuleInit {
  constructor(
    private readonly composite: CompositeNativeResolver,
    private readonly resolver: PaymentNativeResolver,
  ) {}

  onModuleInit(): void {
    this.composite.add(this.resolver, 0);
  }
}
