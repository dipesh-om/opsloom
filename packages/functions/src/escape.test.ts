import { describe, test } from 'node:test';
import { expect } from './test-expect.ts';
import { runFunction } from './index.ts';

describe('[functions] sandbox escapes', () => {
  const globalsOf = async (expr: string): Promise<any> =>
    ((await runFunction({ code: `() => ${expr}`, input: {}, now: '2026-09-27T00:00:00Z' })) as { output?: unknown }).output;
  test('no network, timers, host modules or host globals', async () => {
    expect(await globalsOf('[typeof fetch, typeof XMLHttpRequest, typeof setTimeout, typeof require, typeof process, typeof WebAssembly, typeof console]'))
      .toEqual(Array(7).fill('undefined'));
  });
  test('constructor tricks reach only the VM global', async () => {
    (globalThis as any).__hostMarker = 1;
    expect(await globalsOf('typeof (function(){}).constructor("return this")().__hostMarker')).toBe('undefined');
  });
  test('prototype pollution inside the VM does not leak to the host or the next call', async () => {
    await globalsOf('(Object.prototype.polluted = 1, 1)');
    expect(({} as any).polluted).toBeUndefined(); expect(await globalsOf('({}).polluted === undefined')).toBe(true);
  });
  test('dynamic import rejects', async () => expect((await runFunction({ code: '() => import("fs")', input: {}, now: '2026-09-27T00:00:00Z' })).ok).toBe(false));

  // Additional cases beyond the plan snippet.
  test('no std/os modules or extra host globals', async () => {
    expect(await globalsOf('[typeof std, typeof os, typeof scriptArgs, typeof print, typeof setInterval, typeof queueMicrotask]'))
      .toEqual(Array(6).fill('undefined'));
  });
  test('static import syntax is a function_error', async () => {
    const r = await runFunction({ code: 'import fs from "fs"', input: {}, now: '2026-09-27T00:00:00Z' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('function_error');
  });
});
