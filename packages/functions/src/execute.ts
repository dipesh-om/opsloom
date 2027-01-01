// Schema-checked execution (plan Track L Task 3; D13): the input is validated against `inputSchema` before the
// function runs and the output against `outputSchema` after it, so every function boundary fails as `type_mismatch`
// naming the boundary (`function:<key> input` / `function:<key> output`) and each `path: expected` pair.
import { validate } from '@wb/types';
import type { RunFunctionResult, TypeIssue, TypeSchema } from '@wb/types';
import type { FunctionHost } from './protocol.ts';

export type ExecuteFunctionRequest = {
  functionKey: string;
  code: string;
  input: unknown;
  inputSchema: TypeSchema;
  outputSchema: TypeSchema;
  /** ISO instant: the call's clock (`h.date.now()`). */
  now: string;
};

/** `function:f input: n: number (Expected number); lines.0.qty: number (Required)`; the root path reads `(root)`. */
export function typeMismatchMessage(boundary: string, issues: TypeIssue[]): string {
  return `${boundary}: ${issues.map((i) => `${i.path === '' ? '(root)' : i.path}: ${i.expected} (${i.message})`).join('; ')}`;
}

const elapsed = (started: number) => Math.round((performance.now() - started) * 1000) / 1000;

export async function executeFunction(req: ExecuteFunctionRequest, host: FunctionHost): Promise<RunFunctionResult> {
  const started = performance.now();
  const inputBoundary = `function:${req.functionKey} input`;
  const checkedInput = validate(req.inputSchema, req.input, { boundary: inputBoundary });
  if (!checkedInput.ok) {
    return { ok: false, error: { code: 'type_mismatch', message: typeMismatchMessage(inputBoundary, checkedInput.issues) }, durationMs: elapsed(started) };
  }

  let res;
  try {
    res = await host.run({ code: req.code, input: req.input, now: req.now });
  } catch (e) {
    return { ok: false, error: { code: 'function_error', message: e instanceof Error ? e.message : String(e) }, durationMs: elapsed(started) };
  }
  if (!res.ok) return { ok: false, error: res.error, durationMs: res.durationMs };

  const outputBoundary = `function:${req.functionKey} output`;
  const checkedOutput = validate(req.outputSchema, res.output, { boundary: outputBoundary });
  if (!checkedOutput.ok) {
    return { ok: false, error: { code: 'type_mismatch', message: typeMismatchMessage(outputBoundary, checkedOutput.issues) }, durationMs: res.durationMs };
  }
  return { ok: true, output: res.output, durationMs: res.durationMs };
}
