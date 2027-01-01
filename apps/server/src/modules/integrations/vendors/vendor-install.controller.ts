import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { type SetSecretRequest, SetSecretRequestSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { SecretBodyPipe } from '../connectors.controller';
import { type InstallVendorConnectorBody, InstallVendorConnectorBodySchema, type VendorConnectorDto, VendorConnectorDtoSchema, VendorInstallService } from './vendor-install.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

/** CE-I3/I4: vendor pack connectors (the OCR service first). Every route needs `manage_integrations`; the workspace comes from `:ws`. */
@Controller('v1/workspaces/:ws/vendors/connectors')
export class VendorInstallController {
  constructor(private readonly install: VendorInstallService) {}

  /** POST: install a vendor connector → 201 (the key is never in the answer, only a masked hint) */
  @Contract({ body: InstallVendorConnectorBodySchema, response: VendorConnectorDtoSchema, status: 201 })
  @Post()
  @ConfigWrite()
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(InstallVendorConnectorBodySchema)) body: InstallVendorConnectorBody): Promise<VendorConnectorDto> {
    return this.install.install(tenantContext(), body);
  }

  /** GET: the workspace's vendor connectors (never a secret) */
  @Contract({ response: z.array(VendorConnectorDtoSchema) })
  @Get()
  @TenantWorkspace()
  list(): Promise<VendorConnectorDto[]> {
    return this.install.list(tenantContext());
  }

  /** PUT :id/secret: replace the key (write-only) → 200 {secretHint} */
  @Contract({ body: SetSecretRequestSchema, response: z.object({ secretHint: z.string() }) })
  @Put(':id/secret')
  @ConfigWrite()
  @TenantWorkspace()
  setSecret(@Param('id') id: string, @Body(new SecretBodyPipe()) body: SetSecretRequest): Promise<{ secretHint: string }> {
    return this.install.setSecret(tenantContext(), id, body.secret);
  }

  /** DELETE :id → 204 */
  @Contract({ response: null, status: 204 })
  @Delete(':id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantWorkspace()
  remove(@Param('id') id: string): Promise<void> {
    return this.install.remove(tenantContext(), id);
  }
}
