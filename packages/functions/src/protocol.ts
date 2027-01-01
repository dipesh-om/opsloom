// Worker protocol shared by the browser (Web Worker) and server (worker_threads) hosts (plan Track L Task 3).
// One request in flight per worker; the id pairs a reply with its request so a late reply from a replaced
// (timed-out) worker can never settle a newer call.
import type { SandboxRequest, SandboxResult } from './sandbox.ts';

export type WorkerRequest = { id: number; req: SandboxRequest };
export type WorkerResponse = { id: number; res: SandboxResult };
/** Posted once by a worker when it has loaded (and warmed) the sandbox; hosts may start hard timeouts from it. */
export type WorkerReady = { ready: true };

/** Where sandbox calls run: in this thread, or on a pool of workers. `run` never rejects for a function's own failure. */
export interface FunctionHost {
  run(req: SandboxRequest): Promise<SandboxResult>;
  close(): Promise<void>;
}

export function isWorkerRequest(m: unknown): m is WorkerRequest {
  return m !== null && typeof m === 'object' && typeof (m as WorkerRequest).id === 'number'
    && (m as WorkerRequest).req !== null && typeof (m as WorkerRequest).req === 'object';
}

export function isWorkerResponse(m: unknown): m is WorkerResponse {
  if (m === null || typeof m !== 'object') return false;
  const { id, res } = m as WorkerResponse;
  return typeof id === 'number' && res !== null && typeof res === 'object' && typeof res.ok === 'boolean';
}

export function isWorkerReady(m: unknown): m is WorkerReady {
  return m !== null && typeof m === 'object' && (m as WorkerReady).ready === true;
}
