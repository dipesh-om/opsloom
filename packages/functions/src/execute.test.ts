import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TypeSchema } from '@wb/types';
import { expect } from './test-expect.ts';
import { executeFunction, inProcessHost } from './index.ts';
import type { FunctionHost } from './index.ts';

/** Test-only: a generous cpu limit so a loaded box cannot turn a slow success into function_timeout. */
const roomy = (host: FunctionHost = inProcessHost()): FunctionHost => ({
  run: (r) => host.run({ ...r, limits: { cpuMs: 10_000, ...r.limits } }),
  close: () => host.close(),
});

const NOW = '2026-09-27T10:00:00.000Z';

describe('[functions] schema-checked execution', () => {
  const num = { type: 'object', 'x-wb-type': 'object', properties: { n: { type: 'number', 'x-wb-type': 'number' } }, required: ['n'] } as TypeSchema;
  test('input violating inputSchema is not run', async () => {
    const r = await executeFunction({ functionKey: 'f', code: '() => { throw new Error("ran") }', input: { n: 'x' }, inputSchema: num, outputSchema: num, now: NOW }, inProcessHost());
    expect(r).toMatchObject({ ok: false, error: { code: 'type_mismatch' } }); assert.match(r.error!.message, /function:f input.*n: number/);
  });
  test('output violating outputSchema is type_mismatch at the output boundary', async () => {
    const r = await executeFunction({ functionKey: 'f', code: '() => ({ n: "7" })', input: { n: 1 }, inputSchema: num, outputSchema: num, now: NOW }, roomy());
    assert.match(r.error!.message, /function:f output/);
  });

  // Additional cases beyond the plan snippet.
  test('a valid call returns the output and a duration', async () => {
    const r = await executeFunction({ functionKey: 'double', code: '(i) => ({ n: i.n * 2 })', input: { n: 21 }, inputSchema: num, outputSchema: num, now: NOW }, inProcessHost());
    expect(r).toMatchObject({ ok: true, output: { n: 42 } });
    assert.equal(typeof r.durationMs, 'number');
    assert.ok(r.durationMs >= 0);
  });
  test('the message lists every path: expected pair, including missing and nested fields', async () => {
    const schema = {
      type: 'object', 'x-wb-type': 'object', required: ['name', 'lines'],
      properties: {
        name: { type: 'string', 'x-wb-type': 'text' },
        lines: { type: 'array', 'x-wb-type': 'list', items: { type: 'object', 'x-wb-type': 'object', properties: { qty: { type: 'number', 'x-wb-type': 'number' } }, required: ['qty'] } },
      },
    } as TypeSchema;
    const r = await executeFunction({ functionKey: 'k', code: '() => ({})', input: { lines: [{ qty: 1 }, { qty: 'two' }] }, inputSchema: schema, outputSchema: schema, now: NOW }, inProcessHost());
    expect(r).toMatchObject({ ok: false, error: { code: 'type_mismatch' } });
    assert.match(r.error!.message, /^function:k input: /);
    assert.match(r.error!.message, /name: text/);
    assert.match(r.error!.message, /lines\.1\.qty: number/);
    assert.ok(!r.ok);
  });
  test('an input failure never reaches the host', async () => {
    let calls = 0;
    const host: FunctionHost = { run: async () => { calls++; return { ok: true, output: { n: 1 }, durationMs: 0 }; }, close: async () => {} };
    const r = await executeFunction({ functionKey: 'f', code: '() => ({ n: 1 })', input: {}, inputSchema: num, outputSchema: num, now: NOW }, host);
    expect(r.error?.code).toBe('type_mismatch');
    assert.match(r.error!.message, /n: number/);
    expect(calls).toBe(0);
  });
  test('sandbox failures pass through unchanged and skip output validation', async () => {
    const r = await executeFunction({ functionKey: 'f', code: '() => { throw new Error("boom") }', input: { n: 1 }, inputSchema: num, outputSchema: num, now: NOW }, inProcessHost());
    expect(r).toMatchObject({ ok: false, error: { code: 'function_error', message: 'boom' } });
  });
  test('a host that throws gives function_error, not a rejection', async () => {
    const host: FunctionHost = { run: async () => { throw new Error('host down'); }, close: async () => {} };
    const r = await executeFunction({ functionKey: 'f', code: '() => ({ n: 1 })', input: { n: 1 }, inputSchema: num, outputSchema: num, now: NOW }, host);
    expect(r).toMatchObject({ ok: false, error: { code: 'function_error' } });
  });
});
