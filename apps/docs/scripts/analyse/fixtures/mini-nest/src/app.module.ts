import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ShopModule } from './shop/shop.module.ts';
import { JobsModule } from './jobs.module.ts';
import { AuthGuard } from './shop/auth.guard.ts';
import { RoleGuard } from './shop/role.guard.ts';

@Module({
  imports: [ShopModule, JobsModule.forRoot()],
  providers: [
    { provide: APP_GUARD, useExisting: AuthGuard },
    { provide: APP_GUARD, useClass: RoleGuard },
  ],
})
export class AppModule {}
