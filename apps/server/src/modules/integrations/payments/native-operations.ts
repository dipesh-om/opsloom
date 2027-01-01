import { Inject, Injectable } from '@nestjs/common';
import type { PaymentProvider } from '@wb/types';
import type { Transaction } from 'kysely';
import { ENV, type Env } from '../../../config/env';
import type { DB } from '../../../db/schema.generated';
import { seededReadOnly } from './seeded-operations';
import type { NativeOperation, NativeOperationResolver, NativePack } from '../native-operation.port';

/**
 * Track H Task 4: the registry of native operations. Tasks 5-6 `register` the Razorpay and Cashfree operations from their
 * own modules; nothing else can add one (a pack connector's operation rows are descriptive, the code lives here).
 */
@Injectable()
export class NativeOperationRegistry {
  readonly #ops = new Map<string, NativeOperation>();

  register(op: NativeOperation): void {
    const k = `${op.provider}.${op.key}`;
    if (this.#ops.has(k)) throw new Error(`native operation ${k} is already registered`);
    const seeded = seededReadOnly(op.provider, op.key);
    if (seeded !== undefined && seeded !== op.readOnly) throw new Error(`native operation ${k} declares readOnly=${op.readOnly} but its seeded row says ${seeded}`);
    this.#ops.set(k, op);
  }

  /** For tests (and module teardown). */
  unregister(provider: string, key: string): void {
    this.#ops.delete(`${provider}.${key}`);
  }

  get(provider: string, key: string): NativeOperation | null {
    return this.#ops.get(`${provider}.${key}`) ?? null;
  }
}

/** The pinned base URL of a provider and environment: from the environment configuration only, never from stored data. */
export function packBaseUrl(env: Pick<Env, 'RAZORPAY_API_BASE' | 'CASHFREE_API_BASE' | 'CASHFREE_SANDBOX_API_BASE'>, provider: PaymentProvider, environment: string): string {
  if (provider === 'razorpay') return env.RAZORPAY_API_BASE;
  return environment === 'live' ? env.CASHFREE_API_BASE : env.CASHFREE_SANDBOX_API_BASE;
}

/** What `IntegrationsService` consults (bound into `NativeOperationBinding` by `PaymentsModule`). */
@Injectable()
export class PaymentNativeResolver implements NativeOperationResolver {
  isBound(): boolean {
    return true;
  }

  constructor(
    private readonly registry: NativeOperationRegistry,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async packOf(tx: Transaction<DB>, ws: string, connectorId: string): Promise<NativePack | null> {
    const r = await tx
      .selectFrom('payment_connectors')
      .select(['provider', 'environment'])
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .executeTakeFirst();
    if (!r) return null;
    return { provider: r.provider, environment: r.environment, baseUrl: packBaseUrl(this.env, r.provider as PaymentProvider, r.environment) };
  }

  resolve(pack: NativePack, operationKey: string): NativeOperation | null {
    return this.registry.get(pack.provider, operationKey);
  }
}
