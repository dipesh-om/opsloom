import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { ENV, type Env } from '../../../config/env';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import type { NativeOperation, NativeOperationResolver, NativePack } from '../native-operation.port';
import { NativeOperationRegistry } from '../payments/native-operations';

export const VENDOR_PROVIDERS = ['nest', 'digio', 'chatwoot', 'uber', 'ocr'] as const;
export type VendorProvider = (typeof VENDOR_PROVIDERS)[number];

/**
 * The pinned base URL of a vendor pack: from the environment configuration only, never from stored data. A vendor with no
 * base configured has no URL (empty string); `packOf` refuses such a pack with `not_ready`, so a call never reaches an
 * address nobody pinned. Each later task (Digio, Chatwoot, Uber) adds its own variable to `Env` and a case here.
 */
export function vendorBaseUrl(env: Pick<Env, 'NEST_API_BASE' | 'OCR_API_BASE' | 'UBER_API_BASE'>, provider: VendorProvider, _environment: string): string {
  if (provider === 'nest') return env.NEST_API_BASE ?? '';
  if (provider === 'ocr') return env.OCR_API_BASE ?? '';
  if (provider === 'uber') return env.UBER_API_BASE ?? '';
  return '';
}

/** CE-I3: what the executor consults for the vendor packs (rows of `vendor_connectors`); added to the composite after payments. */
@Injectable()
export class VendorNativeResolver implements NativeOperationResolver {
  constructor(
    private readonly registry: NativeOperationRegistry,
    @Inject(ENV) private readonly env: Env,
  ) {}

  isBound(): boolean {
    return true;
  }

  async packOf(tx: Transaction<DB>, ws: string, connectorId: string): Promise<NativePack | null> {
    const r = await tx.selectFrom('vendor_connectors').select(['provider', 'environment']).where('workspace_id', '=', ws).where('connector_id', '=', connectorId).executeTakeFirst();
    if (!r) return null;
    const baseUrl = vendorBaseUrl(this.env, r.provider as VendorProvider, r.environment);
    if (!baseUrl) throw new PlatformError('not_ready', 'This connector is not configured on this server');
    return { provider: r.provider, environment: r.environment, baseUrl };
  }

  resolve(pack: NativePack, operationKey: string): NativeOperation | null {
    return this.registry.get(pack.provider, operationKey);
  }
}
