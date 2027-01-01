import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../../integrations/integrations.module';
import { IntegrationsService } from '../../integrations/integrations.service';
import { RowsModule } from '../../rows/rows.module';
import { TablesModule } from '../../tables/tables.module';
import { FunctionsModule } from '../../functions/functions.module';
import { AccessModule } from '../../access/access.module';
import { runMoveHookProvider } from '../pipeline/run-move';
import { RulesModule } from '../../rules/rules.module';
import { PipelineModule } from '../pipeline/pipeline.module';
import { ConnectorHandler } from './handlers/connector.handler';
import { FanOutRunner } from './fan-out.runner';
import { InvokeHandler } from './handlers/invoke.handler';
import { ActionFailure } from './handlers/on-failure';
import { InvokerRescheduleHandler } from './handlers/invoker-reschedule.handler';
import { NotifyHandler } from './handlers/notify.handler';
import { RowTargetHandler } from './handlers/row-target.handler';
import { WebhookHandler } from './handlers/webhook.handler';
import { EventTypesController } from './event-types.controller';
import { InvokersController } from './invokers.controller';
import { InvokersService } from './invokers.service';
import { Outbox, OutboxRunMoveHook } from './outbox';
import { POST_ACTION_EXECUTOR } from './post-action-executor.port';
import { RowEventsConsumer } from './row-events.consumer';
import { SignalFireAdapter } from './signal-fire.adapter';
import { WebhookController, WebhookService } from './webhook.controller';

/**
 * `AutomationModule` (Task 18b): invokers, emitters, events and post-action handlers: the outbox, the invoker, webhook and
 * event-type controllers, the `invoke`, `webhook`, `notify`, `create_row`, `update_row` and `connector` handlers, and the
 * `row.*` / `rows.upserted` listeners. Imports `PipelineModule` (and, through it, `EngineCoreModule`). The outbox joins `applyMove`
 * through `RUN_MOVE_HOOKS` (order 20), so the pipeline never imports it.
 */
@Module({
  imports: [PipelineModule, TablesModule, AccessModule, FunctionsModule, RowsModule, IntegrationsModule, RulesModule],
  controllers: [InvokersController, EventTypesController, WebhookController],
  providers: [
    Outbox,
    OutboxRunMoveHook,
    runMoveHookProvider(OutboxRunMoveHook),
    // the adapter over `PipelineService.fire` (trigger 'signal') the invoke handler fires signals through
    SignalFireAdapter,
    FanOutRunner,
    InvokeHandler,
    { provide: POST_ACTION_EXECUTOR, useExisting: IntegrationsService },
    ActionFailure,
    ConnectorHandler,
    WebhookHandler,
    NotifyHandler,
    InvokerRescheduleHandler,
    RowTargetHandler,
    InvokersService,
    WebhookService,
    RowEventsConsumer,
  ],
  exports: [Outbox, SignalFireAdapter, InvokersService],
})
export class AutomationModule {}
