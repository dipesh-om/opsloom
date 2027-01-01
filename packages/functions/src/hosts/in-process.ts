// Runs sandbox calls on the calling thread (tests, tools). Runs are synchronous inside the WASM module, so a call
// blocks this thread for up to its CPU budget, and a native built-in that ignores the deadline blocks it for longer:
// servers and browsers use the worker hosts, whose hard timeout is the backstop.
import { runFunction } from '../sandbox.ts';
import type { FunctionHost } from '../protocol.ts';

export function inProcessHost(): FunctionHost {
  return {
    run: (req) => runFunction(req),
    close: async () => {},
  };
}
