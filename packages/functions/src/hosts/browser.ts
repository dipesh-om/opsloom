// Browser host (plan Track L Task 3): one module Web Worker running `worker/entry.ts`, behind the same pool logic
// as the server (hard timeout → terminate and respawn). Bundlers that understand
// `new Worker(new URL(…, import.meta.url), {type: 'module'})` (webpack 5, Vite, esbuild with a worker entry point)
// emit the worker as its own chunk; the QuickJS variant loads `emscripten-module.wasm` relative to that chunk.
import type { FunctionHost } from '../protocol.ts';
import { createWorkerHost, DEFAULT_HARD_TIMEOUT_MS } from './worker-host.ts';
import type { WorkerLike } from './worker-host.ts';

export type BrowserFunctionHostOptions = { hardTimeoutMs?: number };

export function createBrowserFunctionHost(opts: BrowserFunctionHostOptions = {}): FunctionHost {
  const spawn = (): WorkerLike => {
    const worker = new Worker(new URL('../worker/entry.ts', import.meta.url), { type: 'module' });
    return {
      postMessage: (m) => worker.postMessage(m),
      onMessage: (cb) => worker.addEventListener('message', (e) => cb(e.data)),
      onError: (cb) => {
        worker.addEventListener('error', (e) => {
          e.preventDefault();
          cb(new Error(e.message || 'worker error'));
        });
        worker.addEventListener('messageerror', () => cb(new Error('worker message could not be deserialised')));
      },
      terminate: () => worker.terminate(),
    };
  };
  return createWorkerHost(spawn, { size: 1, hardTimeoutMs: opts.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS, readySignal: true });
}
