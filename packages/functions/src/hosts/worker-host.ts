// A fixed pool of workers behind `FunctionHost` (plan Track L Task 3), shared by the browser and Node hosts.
//
// - At most `size` workers, spawned on demand; one call per worker at a time; further calls wait in a FIFO queue.
// - The sandbox interrupts interruptible code after its CPU budget, but native built-ins (a naive `indexOf` over a
//   megabyte string, …) never check the deadline. So a worker that has not replied within `hardTimeoutMs` of receiving
//   a call is terminated and replaced, and the call resolves `function_timeout`. A worker that crashes (`onError`) is
//   replaced too and its call resolves `function_error`; one that crashes while idle is only respawned by the next call.
// - With `readySignal`, workers announce `{ready: true}` once loaded (see `worker/entry.ts`); a call's hard timeout
//   then starts when its worker is ready, so worker start-up (module loading, WASM compilation) is not billed to the
//   function. A worker that is not ready within `bootTimeoutMs` is replaced and its call resolves `function_error`.
// - `close()` terminates every worker and resolves in-flight and queued calls (and later calls) with `function_error`.
import type { SandboxRequest, SandboxResult } from '../sandbox.ts';
import { isWorkerReady, isWorkerResponse } from '../protocol.ts';
import type { FunctionHost, WorkerRequest } from '../protocol.ts';

export type WorkerLike = {
  postMessage(m: unknown): void;
  onMessage(cb: (m: unknown) => void): void;
  terminate(): void | Promise<unknown>;
  /** Optional: the worker failed (uncaught error, unexpected exit). */
  onError?(cb: (e: unknown) => void): void;
};

export type WorkerHostOptions = {
  size: number;
  hardTimeoutMs: number;
  /** Workers post `{ready: true}` when loaded; the hard timeout starts then. Default false. */
  readySignal?: boolean;
  /** With `readySignal`: how long a worker may take to become ready. Default 15000. */
  bootTimeoutMs?: number;
  /** How long a call may wait in the queue for a free worker before it fails as an infrastructure error. Default 30000. */
  queueTimeoutMs?: number;
};

export const DEFAULT_HARD_TIMEOUT_MS = 1000;
const DEFAULT_BOOT_TIMEOUT_MS = 15_000;
const DEFAULT_QUEUE_TIMEOUT_MS = 30_000;

type Call = { req: SandboxRequest; resolve: (r: SandboxResult) => void; queuedAt: number; queueTimer?: ReturnType<typeof setTimeout> };
type Slot = {
  worker: WorkerLike;
  ready: boolean;
  current: { id: number; call: Call; startedAt: number } | null;
  timer: ReturnType<typeof setTimeout> | null;
};

/** `infra`: the host failed (a worker could not be started or did not boot, or the host is closed), not the function. A hard timeout or a worker crash while running the call is the function's own fault (a runaway loop, an out-of-memory) and is not `infra`. */
const failure = (code: 'function_error' | 'function_timeout', message: string, durationMs = 0, infra = false): SandboxResult =>
  ({ ok: false, error: infra ? { code, message, infra: true } : { code, message }, durationMs: Math.round(durationMs * 1000) / 1000 });

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : typeof e === 'string' ? e : 'unknown error';
}

export function createWorkerHost(spawn: () => WorkerLike, opts: WorkerHostOptions): FunctionHost {
  const size = Math.max(1, Math.floor(opts.size));
  const hardTimeoutMs = opts.hardTimeoutMs;
  const readySignal = opts.readySignal ?? false;
  const bootTimeoutMs = opts.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
  const queueTimeoutMs = opts.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
  const slots: Slot[] = [];
  const queue: Call[] = [];
  let nextId = 0;
  let closed = false;

  const clearTimer = (slot: Slot) => {
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.timer = null;
  };

  const terminate = (w: WorkerLike) => {
    try {
      void Promise.resolve(w.terminate()).catch(() => {});
    } catch {
      // already gone
    }
  };

  /** Starts a new worker in `slot` (or creates the slot); returns false if spawning failed. */
  const start = (slot?: Slot): Slot | null => {
    let worker: WorkerLike;
    try {
      worker = spawn();
    } catch {
      if (slot) slots.splice(slots.indexOf(slot), 1);
      return null;
    }
    const s: Slot = slot ?? { worker, ready: !readySignal, current: null, timer: null };
    s.worker = worker;
    s.ready = !readySignal;
    s.current = null;
    s.timer = null;
    worker.onMessage((m) => {
      if (closed || s.worker !== worker) return; // a replaced worker's late messages are ignored
      if (isWorkerReady(m)) {
        if (s.ready) return;
        s.ready = true;
        if (s.current) armHardTimeout(s);
        return;
      }
      if (!isWorkerResponse(m) || !s.current || m.id !== s.current.id) return;
      const { call } = s.current;
      clearTimer(s);
      s.current = null;
      call.resolve(m.res);
      pump();
    });
    worker.onError?.((e) => {
      if (closed || s.worker !== worker) return;
      replace(s, (call) => failure('function_error', `Function worker failed: ${messageOf(e)}`, performance.now() - call.queuedAt));
    });
    if (!slot) slots.push(s);
    return s;
  };

  /** Terminates the slot's worker, settles its call with `result`, starts a fresh worker and continues the queue. */
  const replace = (slot: Slot, result: (call: Call) => SandboxResult) => {
    clearTimer(slot);
    const current = slot.current;
    slot.current = null;
    terminate(slot.worker);
    // A worker that fails while idle (e.g. it cannot even boot) is not respawned eagerly, or a broken entry would
    // respawn forever; the slot is dropped and the next call spawns a worker on demand.
    if (current) start(slot);
    else slots.splice(slots.indexOf(slot), 1);
    if (current) current.call.resolve(result(current.call));
    pump();
  };

  const armHardTimeout = (slot: Slot) => {
    clearTimer(slot);
    const id = slot.current!.id;
    slot.current!.startedAt = performance.now();
    slot.timer = setTimeout(() => {
      if (!slot.current || slot.current.id !== id) return;
      const startedAt = slot.current.startedAt;
      replace(slot, () => failure('function_timeout', `Function exceeded ${hardTimeoutMs} ms`, performance.now() - startedAt));
    }, hardTimeoutMs);
  };

  const armBootTimeout = (slot: Slot) => {
    clearTimer(slot);
    const id = slot.current!.id;
    slot.timer = setTimeout(() => {
      if (!slot.current || slot.current.id !== id || slot.ready) return;
      replace(slot, () => failure('function_error', `Function worker did not start within ${bootTimeoutMs} ms`, 0, true));
    }, bootTimeoutMs);
  };

  const assign = (slot: Slot, call: Call) => {
    clearTimeout(call.queueTimer);
    const id = ++nextId;
    slot.current = { id, call, startedAt: performance.now() };
    const message: WorkerRequest = { id, req: call.req };
    try {
      slot.worker.postMessage(message);
    } catch (e) {
      // Not structured-cloneable (e.g. a function in the input): the worker never saw it and stays usable.
      slot.current = null;
      call.resolve(failure('function_error', `Input could not be sent to the function worker: ${messageOf(e)}`));
      return;
    }
    if (slot.ready) armHardTimeout(slot);
    else armBootTimeout(slot);
  };

  const pump = () => {
    while (!closed && queue.length > 0) {
      let slot = slots.find((s) => s.current === null);
      if (!slot && slots.length < size) slot = start() ?? undefined;
      if (!slot) {
        if (slots.length === 0) {
          // Could not start any worker: fail the waiting calls rather than leave them pending forever.
          for (const call of queue.splice(0)) {
            clearTimeout(call.queueTimer);
            call.resolve(failure('function_error', 'Function worker could not be started', 0, true));
          }
        }
        return;
      }
      assign(slot, queue.shift()!);
    }
  };

  return {
    run(req) {
      if (closed) return Promise.resolve(failure('function_error', 'Function host is closed', 0, true));
      return new Promise<SandboxResult>((resolve) => {
        const call: Call = { req, resolve, queuedAt: performance.now() };
        // a call that cannot get a worker in time fails clearly (infra) instead of waiting behind a stalled one
        call.queueTimer = setTimeout(() => {
          const at = queue.indexOf(call);
          if (at < 0) return;
          queue.splice(at, 1);
          resolve(failure('function_error', `The call waited more than ${queueTimeoutMs} ms for a function worker`, performance.now() - call.queuedAt, true));
        }, queueTimeoutMs);
        call.queueTimer.unref?.();
        queue.push(call);
        pump();
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      const settled = failure('function_error', 'Function host is closed', 0, true);
      const pending: Promise<unknown>[] = [];
      for (const slot of slots) {
        clearTimer(slot);
        const current = slot.current;
        slot.current = null;
        try {
          pending.push(Promise.resolve(slot.worker.terminate()).catch(() => {}));
        } catch {
          // already gone
        }
        current?.call.resolve(settled);
      }
      for (const call of queue.splice(0)) {
        clearTimeout(call.queueTimer);
        call.resolve(settled);
      }
      slots.length = 0;
      await Promise.all(pending);
    },
  };
}
