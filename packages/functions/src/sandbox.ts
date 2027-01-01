// QuickJS/WASM sandbox for Functions (spec §2.8.2, plan Track L Task 1). One fresh runtime + context per call,
// disposed afterwards; the WASM module itself is loaded once per process. Runs unchanged on the server
// (worker_threads) and in the browser (Web Worker), so no Node-only APIs here.
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC } from 'quickjs-emscripten';
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from 'quickjs-emscripten';
import { FUNCTION_LIMITS } from '@wb/types';
import { formatBytes, fromOutputJson, toInputJson, utf8Length } from './marshal.ts';
import { PRELUDE_SOURCE } from './prelude.ts';

export type SandboxLimits = { cpuMs: number; memoryBytes: number; stackBytes: number; outputBytes: number };

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = Object.freeze({
  cpuMs: FUNCTION_LIMITS.cpuMs,
  memoryBytes: FUNCTION_LIMITS.memoryBytes,
  stackBytes: 512 * 1024,
  outputBytes: 1_048_576,
});

export type SandboxRequest = {
  code: string;
  input: unknown;
  /** ISO instant: the call's clock (feeds `h.date.now()`, Task 2). */
  now: string;
  limits?: Partial<SandboxLimits>;
};

export type SandboxErrorCode = 'function_error' | 'function_timeout';

/** `error.infra`: set by a host when it, not the function, failed (worker that cannot start or boot, closed host; not a timeout or crash while running the call). */
export type SandboxResult =
  | { ok: true; output: unknown; durationMs: number }
  | { ok: false; error: { code: SandboxErrorCode; message: string; infra?: true }; durationMs: number };

/**
 * VM source evaluated before the user's code: it evaluates to `(now: string) => h`, installs the deep-frozen helper
 * library `h` on the global and removes the VM's non-determinism (`Math.random`, the clock, the host timezone); its
 * return value is passed as the second argument to the user's function. See `prelude.ts`.
 */
export const SANDBOX_PRELUDE_SOURCE: string = PRELUDE_SOURCE;

/**
 * The runner is evaluated first, capturing `JSON.parse`/`JSON.stringify` before any user code runs, so a function
 * that replaces them cannot influence marshalling. Returns the output JSON text, or a number tag:
 * 1 = the result is a promise/thenable, 2 = the output is longer than the limit (in UTF-16 units, a lower bound).
 */
const RUNNER_SOURCE = `"use strict";
(function (parse, stringify) {
  return function (fn, inputJson, h, maxLength) {
    var out = fn(parse(inputJson), h);
    if (out !== null && (typeof out === 'object' || typeof out === 'function') && typeof out.then === 'function') return 1;
    var json = stringify(out);
    if (json === undefined) return 'null';
    if (json.length > maxLength) return 2;
    return json;
  };
})(JSON.parse, JSON.stringify)`;

// Interrupt backstop for the prelude, which is our own deterministic code (the user's budget starts after it). It is wall-clock,
// so on a starved box a fixed 1 s fired before any user code ran and was reported as the user's own cpuMs timeout; it is never
// below the caller's cpuMs, so a caller that grants a roomy budget gets a roomy prelude too.
const PRELUDE_BACKSTOP_MS = 1000;

// WASM page size and the Emscripten build's initial heap (INITIAL_MEMORY = 16 MiB), in pages.
const WASM_PAGE = 65_536;
const INITIAL_PAGES = 256;

/**
 * One QuickJS WASM module per process (per memory cap), loaded once and reused; every call gets a fresh runtime.
 *
 * Why not `getQuickJS()`: QuickJS's `JS_SetMemoryLimit` cannot account allocation sizes under Emscripten
 * (`malloc_usable_size` is unavailable, so only a per-allocation overhead is counted), which lets a function grow
 * the WASM heap to 2 GB. We instantiate the module over our own `WebAssembly.Memory` whose `maximum` is the initial
 * heap plus `memoryBytes`; since runs are synchronous there is one live runtime per module, so the cap is the
 * per-call memory limit and allocation fails with QuickJS's "out of memory" instead. `setMemoryLimit` stays on as
 * a per-allocation cap.
 */
const modules = new Map<number, Promise<QuickJSWASMModule>>();
function loadQuickJS(memoryBytes: number): Promise<QuickJSWASMModule> {
  let module = modules.get(memoryBytes);
  if (!module) {
    const wasmMemory = new WebAssembly.Memory({
      initial: INITIAL_PAGES,
      maximum: INITIAL_PAGES + Math.ceil(memoryBytes / WASM_PAGE),
    });
    module = newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmMemory }));
    module.catch(() => modules.delete(memoryBytes));
    modules.set(memoryBytes, module);
  }
  return module;
}

/**
 * A failure raised by the WASM module itself (e.g. the host's native stack overflowing inside QuickJS before its own
 * stack check fires) can leave the module's C state inconsistent, so the module is dropped and reloaded next call.
 */
function discardModule(memoryBytes: number): void {
  modules.delete(memoryBytes);
}

class SandboxFailure extends Error {
  readonly code: SandboxErrorCode;
  constructor(code: SandboxErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function errorMessage(dumped: unknown): string {
  if (typeof dumped === 'string') return dumped;
  if (dumped !== null && typeof dumped === 'object' && typeof (dumped as { message?: unknown }).message === 'string') {
    return (dumped as { message: string }).message;
  }
  try {
    const json = JSON.stringify(dumped);
    if (json !== undefined) return json;
  } catch {
    // fall through
  }
  return String(dumped);
}

export async function runFunction(req: SandboxRequest): Promise<SandboxResult> {
  const limits: SandboxLimits = { ...DEFAULT_SANDBOX_LIMITS, ...req.limits };
  const QuickJS = await loadQuickJS(limits.memoryBytes);
  const started = performance.now();
  const durationMs = () => Math.round((performance.now() - started) * 1000) / 1000;

  let inputJson: string;
  try {
    inputJson = toInputJson(req.input);
  } catch (e) {
    return { ok: false, error: { code: 'function_error', message: `Input is not JSON: ${e instanceof Error ? e.message : String(e)}` }, durationMs: durationMs() };
  }
  let interrupted = false;
  let vmBroken = false;
  const runtime = QuickJS.newRuntime();
  let context: QuickJSContext | undefined;
  const handles: QuickJSHandle[] = [];
  try {
    runtime.setMemoryLimit(limits.memoryBytes);
    runtime.setMaxStackSize(limits.stackBytes);
    // The prelude (helpers + lockdown, a few ms of parsing) runs under a generous backstop; the user's `cpuMs`
    // budget starts when their code is evaluated, so the prelude's cost never eats into it.
    let deadline = Date.now() + Math.max(PRELUDE_BACKSTOP_MS, limits.cpuMs);
    runtime.setInterruptHandler(() => {
      if (Date.now() > deadline) interrupted = true;
      return interrupted;
    });
    // No module loader is installed and nothing is injected into the global object except `h` (by the prelude):
    // `import()` rejects and the VM sees only the ECMAScript intrinsics.
    const ctx = (context = runtime.newContext());

    const failure = (err: QuickJSHandle): SandboxFailure => {
      handles.push(err);
      const message = interrupted ? '' : errorMessage(ctx.dump(err));
      // Re-checked after the dump: an error's getters run in the VM and can themselves hit the deadline.
      if (interrupted) return new SandboxFailure('function_timeout', `Function exceeded ${limits.cpuMs} ms`);
      return new SandboxFailure('function_error', message);
    };
    const evaluate = (source: string, filename: string): QuickJSHandle => {
      const r = ctx.evalCode(source, filename, { type: 'global', strict: true });
      if (r.error) throw failure(r.error);
      handles.push(r.value);
      return r.value;
    };

    const runner = evaluate(RUNNER_SOURCE, 'runner.js');
    const prelude = evaluate(SANDBOX_PRELUDE_SOURCE, 'prelude.js');
    const nowHandle = ctx.newString(req.now);
    handles.push(nowHandle);
    const h = ctx.callFunction(prelude, ctx.undefined, nowHandle);
    if (h.error) throw failure(h.error);
    handles.push(h.value);

    deadline = Date.now() + limits.cpuMs;
    const fn = evaluate(`"use strict"; (${req.code}\n)`, 'function.js');
    if (ctx.typeof(fn) !== 'function') throw new SandboxFailure('function_error', 'Code must evaluate to a function');

    const inputHandle = ctx.newString(inputJson);
    const maxHandle = ctx.newNumber(limits.outputBytes);
    handles.push(inputHandle, maxHandle);
    const called = ctx.callFunction(runner, ctx.undefined, fn, inputHandle, h.value, maxHandle);
    if (called.error) throw failure(called.error);
    handles.push(called.value);

    const tooLarge = () => new SandboxFailure('function_error', `Output is larger than ${formatBytes(limits.outputBytes)}`);
    if (ctx.typeof(called.value) === 'number') {
      const tag = ctx.getNumber(called.value);
      if (tag === 1) throw new SandboxFailure('function_error', 'Functions must be synchronous');
      throw tooLarge();
    }
    const json = ctx.getString(called.value);
    if (utf8Length(json) > limits.outputBytes) throw tooLarge();
    return { ok: true, output: fromOutputJson(json), durationMs: durationMs() };
  } catch (e) {
    if (e instanceof SandboxFailure) return { ok: false, error: { code: e.code, message: e.message }, durationMs: durationMs() };
    // The WASM module failed outright (host stack overflow inside QuickJS, a WASM trap): don't touch it again.
    vmBroken = true;
    discardModule(limits.memoryBytes);
    if (interrupted) return { ok: false, error: { code: 'function_timeout', message: `Function exceeded ${limits.cpuMs} ms` }, durationMs: durationMs() };
    // Host engines word their own stack overflow differently (V8, SpiderMonkey, JSC), so report QuickJS's wording.
    const message = e instanceof RangeError ? 'Maximum call stack size exceeded' : e instanceof Error ? e.message : String(e);
    return { ok: false, error: { code: 'function_error', message }, durationMs: durationMs() };
  } finally {
    if (!vmBroken) disposeAll(handles, context, runtime);
  }
}

function disposeAll(handles: QuickJSHandle[], context: QuickJSContext | undefined, runtime: QuickJSRuntime): void {
  try {
    for (const handle of handles.reverse()) if (handle.alive) handle.dispose();
    context?.dispose();
    runtime.dispose();
  } catch {
    // Disposal must never mask the call's result.
  }
}
