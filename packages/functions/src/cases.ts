// The shape of the browser/server parity case file (`cases.json`, loaded by parity.test.ts) (plan Track L Task 3; Review Focus 5): every case runs through the in-process
// host, the worker_threads host (parity.test.ts) and a Chromium Web Worker (scripts/e2e/tests/functions/parity.e2e.ts).
// Expectations are hand-derived; a case that fails on one host only is a divergence to fix in the sandbox or helpers.
import type { TypeSchema } from '@wb/types';

export type ParityCase = {
  name: string;
  code: string;
  input: unknown;
  inputSchema: TypeSchema;
  outputSchema: TypeSchema;
  now: string;
  expect: { ok: true; output: unknown } | { ok: false; code: 'function_error' | 'function_timeout' | 'type_mismatch' };
};
