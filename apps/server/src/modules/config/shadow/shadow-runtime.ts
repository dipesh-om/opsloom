import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { FunctionHost } from '@wb/functions';
import { FunctionPool } from '../../functions/pool';

/**
 * The function sandbox a plan check runs functions in. Checks are plain objects (no injection), so the pool the server already runs is handed to them here once,
 * when the config module starts. A check that needs it and finds none reports `could_not_check` (fail closed).
 */
let host: FunctionHost | null = null;
export const functionHost = (): FunctionHost | null => host;
/** For tests and the module below. */
export function setFunctionHost(h: FunctionHost | null): void {
  host = h;
}

@Injectable()
export class ShadowRuntime implements OnModuleDestroy {
  readonly #pool: FunctionHost;
  constructor(pool: FunctionPool) {
    this.#pool = pool as unknown as FunctionHost;
    setFunctionHost(this.#pool);
  }

  /** The pool is being destroyed: a later check must find no sandbox (fail closed), not re-create workers on a destroyed app. Only when the handle is still this pool's. */
  onModuleDestroy(): void {
    if (host === this.#pool) setFunctionHost(null);
  }
}
