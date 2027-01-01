// Worker entry for both hosts (plan Track L Task 3): a module Web Worker (`self`) in the browser and a
// `worker_threads` worker (`parentPort`) on the server. Receives `WorkerRequest`s, replies `WorkerResponse`s.
// No static Node imports, so browser bundlers can ship this file unchanged; `process.getBuiltinModule` (Node ≥ 22.3)
// reaches `worker_threads` synchronously on the server.
import { runFunction } from '../sandbox.ts';
import type { SandboxResult } from '../sandbox.ts';
import { isWorkerRequest } from '../protocol.ts';
import type { WorkerReady, WorkerResponse } from '../protocol.ts';

type Port = { postMessage(m: unknown): void };

// Loads and compiles the WASM module and runs the prelude once, then announces readiness (`WorkerReady`).
const WARM_UP = { code: '() => 0', input: null, now: '1970-01-01T00:00:00.000Z' };
function announceReady(port: Port): void {
  const ready: WorkerReady = { ready: true };
  void runFunction(WARM_UP).catch(() => {}).then(() => port.postMessage(ready));
}

async function handle(m: unknown, port: Port): Promise<void> {
  if (!isWorkerRequest(m)) return;
  let res: SandboxResult;
  try {
    res = await runFunction(m.req);
  } catch (e) {
    res = { ok: false, error: { code: 'function_error', message: e instanceof Error ? e.message : String(e) }, durationMs: 0 };
  }
  const reply: WorkerResponse = { id: m.id, res };
  port.postMessage(reply);
}

type NodeWorkerThreads = { parentPort: { on(ev: 'message', cb: (m: unknown) => void): void; postMessage(m: unknown): void } | null };
const nodeProcess = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
const threads = typeof nodeProcess?.getBuiltinModule === 'function'
  ? (nodeProcess.getBuiltinModule('node:worker_threads') as NodeWorkerThreads | undefined)
  : undefined;

if (threads?.parentPort) {
  const port = threads.parentPort;
  port.on('message', (m) => void handle(m, port));
  announceReady(port);
} else {
  const scope = globalThis as unknown as { addEventListener(ev: 'message', cb: (e: { data: unknown }) => void): void } & Port;
  scope.addEventListener('message', (e) => void handle(e.data, scope));
  announceReady(scope);
}
