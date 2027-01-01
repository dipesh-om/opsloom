import type { TypeSchema } from '@wb/types';
import { functionContentHash, precheckFunctionVersion } from './publish';
import type { FunctionPool } from './pool';

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const content = { inputSchema: obj, outputSchema: obj, code: '(i) => ({})', tests: [{ name: 'empty', input: {}, expect: {} }] };

describe('[functions] content hash of a prechecked publish', () => {
  it('is stable for the same content whatever the key order, and changes with any part of it', () => {
    const h = functionContentHash(content);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(functionContentHash({ tests: content.tests, code: content.code, outputSchema: content.outputSchema, inputSchema: content.inputSchema })).toBe(h);
    expect(functionContentHash({ ...content, code: '(i) => ({ a: 1 })' })).not.toBe(h);
    expect(functionContentHash({ ...content, tests: [] })).not.toBe(h);
    expect(functionContentHash({ ...content, outputSchema: { ...obj, properties: { a: { type: 'string', 'x-wb-type': 'text' } } } })).not.toBe(h);
  });

  it('a report carries the hash of the content it was produced for', async () => {
    const pool = { run: async () => ({ ok: true, output: {}, durationMs: 1 }) } as unknown as FunctionPool;
    const r = await precheckFunctionVersion(content, pool, '2026-10-16T00:00:00.000Z');
    expect(r.contentHash).toBe(functionContentHash(content));
  });
});
