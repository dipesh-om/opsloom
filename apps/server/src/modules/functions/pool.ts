import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { SandboxRequest, SandboxResult } from '@wb/functions';
import { createNodeFunctionHost } from '@wb/functions/node';

type FunctionHost = ReturnType<typeof createNodeFunctionHost>;

/**
 * `worker_threads` reconstructs a `postMessage`d value in the receiving thread's native realm. Under plain Node this
 * is the caller's own realm (confirmed: a script-level repro of `pool.run` + `@wb/types`' `validate` round-trips
 * cleanly), but Jest's `node` test environment runs each test file in its own `vm` context, and the reconstructed
 * object's `Object.prototype` there can differ from the one `validate()` compares against — a real function's plain
 * `{...}` output then fails `x-wb-type: object` as "Expected object" purely because of the test sandbox, not the
 * value. A JSON round trip inside this module's own realm rebuilds the value with whatever intrinsics are ambient
 * here (Jest's sandbox, or Node's real ones in production), which always match `validate()`'s. Cheap (the value is
 * already JSON-safe and ≤ 1 MB) and a no-op in production.
 */
function ownRealm<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/**
 * The server's function worker pool (Track L Task 5): a `worker_threads` host from `@wb/functions/node` (fixed size,
 * FIFO, one call per worker; a worker that overruns its hard timeout is terminated and replaced, so a runaway call never
 * blocks the pool or the event loop). Workers start on the first call (an API process that never runs a function spawns
 * none) and are terminated when the module is destroyed.
 */
@Injectable()
export class FunctionPool implements OnModuleDestroy {
  #host: FunctionHost | null = null;

  constructor(private readonly opts: { size?: number } = {}) {}

  async run(req: SandboxRequest): Promise<SandboxResult> {
    this.#host ??= createNodeFunctionHost(this.opts);
    const res = await this.#host.run(req);
    return res.ok ? { ...res, output: ownRealm(res.output) } : res;
  }

  /** Alias of `onModuleDestroy` so `FunctionPool` satisfies `@wb/functions`' `FunctionHost` (Track L Task 6's `runTests`). */
  close(): Promise<void> {
    return this.onModuleDestroy();
  }

  async onModuleDestroy(): Promise<void> {
    const host = this.#host;
    this.#host = null;
    await host?.close();
  }
}
