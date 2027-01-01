import { Module } from '@nestjs/common';
import { BREAK_GLASS_METHOD_CHECK } from '../platform/break-glass';
import { TenantGuard } from './tenant.guard';
import { TenantService } from './tenant.service';

/** TenantService and TenantGuard (registered globally by AppModule, right after JwtGuard). DbModule is global. */
@Module({
  providers: [TenantService, TenantGuard, { provide: BREAK_GLASS_METHOD_CHECK, useValue: true }],
  exports: [TenantService, TenantGuard],
})
export class TenantModule {}
