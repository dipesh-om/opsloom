import { forwardRef, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CollabModule } from '../collab/collab.module';
import { TablesModule } from '../tables/tables.module';
import { AttributesController } from './attributes.controller';
import { AttributesService } from './attributes.service';
import { AuditDeniedInterceptor } from './audit-denied.interceptor';
import { BrandingHostController } from './branding-host.controller';
import { BrandingHostService, systemTxtResolver } from './branding-host.service';
import { AuditController } from './audit.controller';
import { AuditExportConsumer } from './audit-export.consumer';
import { AuditExportJobsService } from './audit-export-jobs.service';
import { AUDIT_EXPORT_STORAGE, DbAuditExportStorage } from './audit-export-storage';
import { AuditExportService } from './audit-export.service';
import { AuditService } from './audit.service';
import { InvitationsController } from './invitations.controller';
import { InvitationsService } from './invitations.service';
import { InviteMailer } from './invite-mailer';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';
import { PermissionService } from './permission.service';
import { PermissionsController } from './permissions.controller';
import { ProfileController } from './profile.controller';
import { ProfileService } from './profile.service';
import { RequirePermissionInterceptor } from './require-permission';
import { RolesController } from './roles.controller';
import { RolesService } from './roles.service';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

/**
 * Wave 0 reads (02 §3 W0) plus K's workspace writes, members, domain join, own profile, audit log, permission checks
 * denied-operation audit, invitations, roles and attribute definitions.
 */
@Module({
  imports: [forwardRef(() => TablesModule), forwardRef(() => CollabModule)],
  controllers: [
    // MembersController (GET /v1/workspaces/joinable, a literal route) is registered before WorkspacesController
    // (GET /v1/workspaces/:ws, a param route): Nest/Express match same-method routes in registration order, not by
    // specificity, so joinable must come first or /joinable would resolve as :ws='joinable'.
    MembersController,
    WorkspacesController,
    ProfileController,
    PermissionsController,
    AuditController,
    InvitationsController,
    RolesController,
    AttributesController,
    BrandingHostController,
  ],
  providers: [
    BrandingHostService,
    systemTxtResolver,
    WorkspacesService,
    MembersService,
    ProfileService,
    InvitationsService,
    InviteMailer,
    AuditService,
    AuditExportService,
    AuditExportJobsService,
    AuditExportConsumer,
    { provide: AUDIT_EXPORT_STORAGE, useClass: DbAuditExportStorage },
    PermissionService,
    RolesService,
    AttributesService,
    RequirePermissionInterceptor,
    AuditDeniedInterceptor,
    // Global, so @AuditDenied works on any controller and wraps route-level interceptors (@RequirePermission).
    { provide: APP_INTERCEPTOR, useExisting: AuditDeniedInterceptor },
  ],
  exports: [WorkspacesService, MembersService, AuditService, PermissionService, RolesService, AttributesService, RequirePermissionInterceptor],
})
export class WorkspaceModule {}
