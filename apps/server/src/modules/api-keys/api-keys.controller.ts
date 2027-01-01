import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type ApiKeyDTO,
  ApiKeyDTOSchema,
  type CreatedApiKeyDTO,
  CreatedApiKeyDTOSchema,
  CreateApiKeyRequestSchema,
  type RevokeApiKeyRequest,
  RevokeApiKeyRequestSchema,
  type RotatedApiKeySigningSecretDTO,
  RotatedApiKeySigningSecretDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { ApiKeysService } from './api-keys.service';

/** Per-client API keys (FF4). workspace owner or admin on every route (not a permission: custom roles cannot hold it); user sessions only (no `@ApiKeyScope`, so a key cannot reach them). */
@Controller('v1/workspaces/:ws/api-keys')
export class ApiKeysController {
  constructor(private readonly keys: ApiKeysService) {}

  /** POST: create a key → 201 with the full `key`, shown this once */
  @Contract({ body: CreateApiKeyRequestSchema, response: CreatedApiKeyDTOSchema, status: 201 })
  @Post()
  @TenantWorkspace()
  @RateLimit('api-keys', { capacity: 60, refillPerMinute: 60, perCaller: true })
  create(@Body(new ZodValidationPipe(CreateApiKeyRequestSchema)) body: z.output<typeof CreateApiKeyRequestSchema>): Promise<CreatedApiKeyDTO> {
    return this.keys.create(tenantContext(), body);
  }

  /** GET: the workspace's keys, newest first (never the secret, the key, the hash or the signing secret) */
  @Contract({ response: z.array(ApiKeyDTOSchema) })
  @Get()
  @TenantWorkspace()
  list(): Promise<ApiKeyDTO[]> {
    return this.keys.list(tenantContext());
  }

  /** POST :id/rotate-signing-secret: a new HMAC signing secret, shown this once; the old one stops working → 200 (404 unknown, 409 revoked). No request body. */
  @Contract({ response: RotatedApiKeySigningSecretDTOSchema, status: 200 })
  @Post(':id/rotate-signing-secret')
  @HttpCode(200)
  @TenantWorkspace()
  @RateLimit('api-keys', { capacity: 60, refillPerMinute: 60, perCaller: true })
  rotateSigningSecret(@Param('id') id: string): Promise<RotatedApiKeySigningSecretDTO> {
    return this.keys.rotateSigningSecret(tenantContext(), id);
  }

  /** POST :id/revoke: revoke for good, with a reason → 200 with the key (404 unknown, 409 already revoked) */
  @Contract({ body: RevokeApiKeyRequestSchema, response: ApiKeyDTOSchema, status: 200 })
  @Post(':id/revoke')
  @HttpCode(200)
  @TenantWorkspace()
  @RateLimit('api-keys', { capacity: 60, refillPerMinute: 60, perCaller: true })
  revoke(@Param('id') id: string, @Body(new ZodValidationPipe(RevokeApiKeyRequestSchema)) body: RevokeApiKeyRequest): Promise<ApiKeyDTO> {
    return this.keys.revoke(tenantContext(), id, body);
  }
}
