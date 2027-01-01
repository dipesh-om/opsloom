// Server host (plan Track L Task 3): a pool of `worker_threads` workers running `worker/entry.ts`.
//
// Loading: the entry is the TypeScript source, resolved relative to this file (`new URL('../worker/entry.ts',
// import.meta.url)`) and run by Node's own type stripping (Node ≥ 22.18, no flag). This works from ESM and from
// CommonJS compiled by SWC (`import.meta.url` becomes `pathToFileURL(__filename)`, i.e. this source file), e.g. the
// NestJS server under Jest: the worker itself always runs in plain Node, outside the consumer's module system.
// A bundled consumer that moves this file must pass `entry` (a file URL or path of the entry, `.ts` or built `.js`).
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type { FunctionHost } from '../protocol.ts';
import { createWorkerHost, DEFAULT_HARD_TIMEOUT_MS } from './worker-host.ts';
import type { WorkerLike } from './worker-host.ts';

export type NodeFunctionHostOptions = {
  /** Workers in the pool; default `Math.min(4, os.availableParallelism())`. */
  size?: number;
  /** Replies later than this kill and replace the worker (`function_timeout`); default 1000. */
  hardTimeoutMs?: number;
  /** How long a worker may take to announce `ready` (module load + WASM compile); default 15000. The call's own hard timeout starts only after it. */
  bootTimeoutMs?: number;
  /** How long a call may wait for a free worker before it fails as an infrastructure error; default 30000. */
  queueTimeoutMs?: number;
  /** Override the worker entry (file URL or path). */
  entry?: URL | string;
};

const DEFAULT_ENTRY = new URL('../worker/entry.ts', import.meta.url);
// V8 stack for each worker: QuickJS's native recursion (e.g. deeply nested JSON) runs on the host stack; a larger
// stack lets QuickJS's own 512 KB stack check fire first, so host stack overflows (which force a module reload) are rarer.
const STACK_SIZE_MB = 8;

export function createNodeFunctionHost(opts: NodeFunctionHostOptions = {}): FunctionHost {
  const entry = opts.entry ?? DEFAULT_ENTRY;
  const size = opts.size ?? Math.min(4, os.availableParallelism());
  const spawn = (): WorkerLike => {
    const worker = new Worker(entry, { resourceLimits: { stackSizeMb: STACK_SIZE_MB } });
    // Idle workers never keep the process alive; a pending call does (through the host's hard-timeout timer).
    worker.unref();
    return {
      postMessage: (m) => worker.postMessage(m),
      onMessage: (cb) => void worker.on('message', cb),
      onError: (cb) => {
        worker.on('error', cb);
        worker.on('exit', (code) => cb(new Error(`worker exited with code ${code}`)));
      },
      terminate: () => worker.terminate(),
    };
  };
  return createWorkerHost(spawn, { size, hardTimeoutMs: opts.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS, readySignal: true, ...(opts.bootTimeoutMs !== undefined && { bootTimeoutMs: opts.bootTimeoutMs }), ...(opts.queueTimeoutMs !== undefined && { queueTimeoutMs: opts.queueTimeoutMs }) });
}
