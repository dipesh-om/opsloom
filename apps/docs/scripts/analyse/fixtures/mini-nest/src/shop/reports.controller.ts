import { Controller, Get, Post } from '@nestjs/common';
import { Public, RequireAnyPermission, RequirePermission, TenantWorkspace } from '../decorators.ts';
import { LedgerService } from './ledger.service.ts';

@Controller('v1/reports')
@TenantWorkspace()
export class ReportsController {
  constructor(private readonly ledger: LedgerService) {}

  @Get('summary')
  @RequirePermission('manage_reports')
  summary() {
    return this.ledger.post({});
  }

  @Get('health')
  @Public()
  health() {
    return 'ok';
  }

  @Get('export')
  @RequireAnyPermission('manage_reports', 'export_reports')
  exportAll() {
    return this.ledger.post({});
  }

  @Post('close')
  @RequirePermission('manage_reports')
  @RequirePermission('manage_reports')
  close() {
    return this.ledger.post({});
  }
}
