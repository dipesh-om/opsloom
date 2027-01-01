import { Module } from '@nestjs/common';
import { JobsModule } from '../jobs.module.ts';
import { OrdersController } from './orders.controller.ts';
import { OrdersService } from './orders.service.ts';
import { StockService } from './stock.service.ts';
import { ShipmentWorker } from './shipment.worker.ts';
import { AuditListener } from './audit.listener.ts';
import { ReportsController } from './reports.controller.ts';
import { LedgerService } from './ledger.service.ts';

@Module({
  imports: [JobsModule],
  controllers: [OrdersController, ReportsController],
  providers: [OrdersService, StockService, ShipmentWorker, AuditListener, LedgerService],
})
export class ShopModule {}
