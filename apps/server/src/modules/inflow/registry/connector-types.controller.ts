import { Controller, Get } from '@nestjs/common';
import { type InflowConnectorManifest, InflowConnectorManifestSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { requireUserActor } from '../../tenant/tenant.service';
import { InflowRegistry } from './registry';

@Controller('v1/inflow')
export class ConnectorTypesController {
  constructor(private readonly registry: InflowRegistry) {}

  /**
   * GET /v1/inflow/connector-types (02 §3 InflowModule): signed in → InflowConnectorManifest[], by key. A global
   * catalogue (no workspace), served from the manifests registered in code.
   */
  @Get('connector-types')
  @Contract({ response: z.array(InflowConnectorManifestSchema) })
  list(): InflowConnectorManifest[] {
    requireUserActor();
    return this.registry.manifests();
  }
}
