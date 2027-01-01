import type { TenantContext } from '../../common/request-context';

/** D rebinds this token with its own run-read rule. */
export const RUN_READ_ACCESS = Symbol('RUN_READ_ACCESS');

export interface RunReadAccess {
  canRead(ctx: TenantContext, runId: string): Promise<boolean>;
}

/**
 * (Task 18b, D) How D rebinds `RUN_READ_ACCESS`: `IntegrationsModule` provides the token as this object, which fails closed
 * (`canRead` throws "not bound") until an implementation `bind`s itself (D's `EngineModule`, in `onModuleInit`; bound exactly once).
 * Neither module imports the other's providers back, and a test that overrides the token still wins.
 */
export class RunReadAccessBinding implements RunReadAccess {
  #impl: RunReadAccess | null = null;

  bind(impl: RunReadAccess): void {
    if (this.#impl !== null) throw new Error('RUN_READ_ACCESS is already bound: it is bound exactly once');
    this.#impl = impl;
  }

  isBound(): boolean {
    return this.#impl !== null;
  }

  canRead(ctx: TenantContext, runId: string): Promise<boolean> {
    if (this.#impl === null) return Promise.reject(new Error('RUN_READ_ACCESS is not bound'));
    return this.#impl.canRead(ctx, runId);
  }
}
