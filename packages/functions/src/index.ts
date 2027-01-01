// @wb/functions: QuickJS/WASM sandbox for Functions (spec §2.8.2; 02-interfaces §1, §5).
// Browser-safe: the worker_threads host is `@wb/functions/node`, the Web Worker host `@wb/functions/browser`,
// the parity cases `src/cases.json` (shape: `ParityCase` in `src/cases.ts`).
export { runFunction, DEFAULT_SANDBOX_LIMITS, SANDBOX_PRELUDE_SOURCE } from './sandbox.ts';
export type { SandboxRequest, SandboxLimits, SandboxResult, SandboxErrorCode } from './sandbox.ts';
export { stripPrototypeKeys } from './marshal.ts';
export { createHelpers, HELPERS_SOURCE } from './helpers/create-helpers.ts';
export type { Helpers } from './helpers/create-helpers.ts';
export { HELPERS_DTS } from './helpers/helpers-dts.ts';
export { executeFunction, typeMismatchMessage } from './execute.ts';
export type { ExecuteFunctionRequest } from './execute.ts';
export { isWorkerReady, isWorkerRequest, isWorkerResponse } from './protocol.ts';
export type { FunctionHost, WorkerReady, WorkerRequest, WorkerResponse } from './protocol.ts';
export { inProcessHost } from './hosts/in-process.ts';
export { createWorkerHost, DEFAULT_HARD_TIMEOUT_MS } from './hosts/worker-host.ts';
export type { WorkerHostOptions, WorkerLike } from './hosts/worker-host.ts';
export type { ParityCase } from './cases.ts';
export { firstDiff, runTests } from './tests.ts';
