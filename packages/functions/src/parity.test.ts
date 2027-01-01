import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { expect } from './test-expect.ts';
import { createWorkerHost, executeFunction, inProcessHost } from './index.ts';
import data from './cases.json' with { type: 'json' };
import type { FunctionHost, ParityCase, SandboxRequest, WorkerLike } from './index.ts';
import { createNodeFunctionHost } from './hosts/node.ts';

// JSON imports are typed structurally (strings, not the TypeSchema literals); the shape is checked below.
const cases = data as unknown as ParityCase[];
const NOW = '2026-09-27T10:00:00.000Z';
/** Test-only: runs every request with a larger cpu limit than the production default. */
const GENEROUS_CPU_MS = 30_000;
const withLimits = (host: FunctionHost, cpuMs: number): FunctionHost => ({
  run: (r) => host.run({ ...r, limits: { cpuMs, ...r.limits } }),
  close: () => host.close(),
});
const req = (code: string): SandboxRequest => ({ code, input: {}, now: NOW });

/** A scripted WorkerLike: `answer` decides per request whether (and what) to reply. */
function stubSpawner(answer: (m: { id: number; req: SandboxRequest }, w: Stub) => void) {
  const spawned: Stub[] = [];
  const spawn = (): WorkerLike => {
    const w = new Stub(answer);
    spawned.push(w);
    return w;
  };
  return { spawn, spawned };
}
class Stub implements WorkerLike {
  received: { id: number; req: SandboxRequest }[] = [];
  terminated = false;
  private message?: (m: unknown) => void;
  private error?: (e: unknown) => void;
  private answer: (m: { id: number; req: SandboxRequest }, w: Stub) => void;
  constructor(answer: (m: { id: number; req: SandboxRequest }, w: Stub) => void) { this.answer = answer; }
  postMessage(m: unknown) {
    const msg = m as { id: number; req: SandboxRequest };
    this.received.push(msg);
    this.answer(msg, this);
  }
  onMessage(cb: (m: unknown) => void) { this.message = cb; }
  onError(cb: (e: unknown) => void) { this.error = cb; }
  terminate() { this.terminated = true; }
  reply(id: number, output: unknown) { this.message?.({ id, res: { ok: true, output, durationMs: 1 } }); }
  crash(e: unknown) { this.error?.(e); }
}

describe('[functions] browser/server parity', () => {
  test('cases.json has at least 30 well-formed cases with unique names', () => {
    assert.ok(cases.length >= 30, `${cases.length} cases`);
    assert.equal(new Set(cases.map((c) => c.name)).size, cases.length);
    for (const c of cases) {
      assert.equal(typeof c.code, 'string', c.name);
      assert.ok(c.expect.ok === true || ['function_error', 'function_timeout', 'type_mismatch'].includes(c.expect.code), c.name);
    }
  });
  for (const hostName of ['in-process', 'worker_threads'] as const) {
    test(`every case in cases.json matches on ${hostName}`, async () => {
      // Cases that expect a result get a generous cpu limit (and worker hard timeout) so a loaded box cannot turn a
      // slow success into function_timeout; the cases that expect function_timeout keep the production defaults.
      const make = (generous: boolean) => {
        if (hostName === 'in-process') return generous ? withLimits(inProcessHost(), GENEROUS_CPU_MS) : inProcessHost();
        return generous
          ? withLimits(createNodeFunctionHost({ size: 2, hardTimeoutMs: GENEROUS_CPU_MS * 2 }), GENEROUS_CPU_MS)
          : createNodeFunctionHost({ size: 2 });
      };
      const hosts = { generous: make(true), strict: make(false) };
      try {
        for (const c of cases) {
          const expectTimeout = !c.expect.ok && c.expect.code === 'function_timeout';
          const r = await executeFunction({ functionKey: c.name, ...c }, expectTimeout ? hosts.strict : hosts.generous);
          if (c.expect.ok) assert.deepEqual(r.output, c.expect.output, `${c.name}: ${JSON.stringify(r)}`);
          else assert.equal(r.error?.code, c.expect.code, `${c.name}: ${JSON.stringify(r)}`);
        }
      } finally {
        await hosts.generous.close();
        await hosts.strict.close();
      }
    });
  }
  test('a worker that never answers is replaced and reports function_timeout', async () => {
    // The first worker ignores everything; its replacement answers.
    const { spawn, spawned } = stubSpawner((m, w) => {
      if (spawned.indexOf(w) > 0) queueMicrotask(() => w.reply(m.id, 'fresh'));
    });
    const host = createWorkerHost(spawn, { size: 1, hardTimeoutMs: 50 });
    const t0 = performance.now();
    const r = await host.run(req('() => 1'));
    expect(r).toMatchObject({ ok: false, error: { code: 'function_timeout' } });
    // the rule's own fault (it never returned), not the host's: not infrastructure
    assert.equal((r as { error: { infra?: boolean } }).error.infra, undefined);
    assert.ok(performance.now() - t0 < 1000);
    expect(spawned[0]!.terminated).toBe(true);
    expect(await host.run(req('() => 1'))).toMatchObject({ ok: true, output: 'fresh' });
    expect(spawned.length).toBe(2);
    await host.close();
  });
});

describe('[functions] worker hosts', () => {
  test('a fixed pool runs one call per worker and queues the rest FIFO', async () => {
    const pending: { w: Stub; id: number; code: string }[] = [];
    const { spawn, spawned } = stubSpawner((m, w) => pending.push({ w, id: m.id, code: m.req.code }));
    const host = createWorkerHost(spawn, { size: 2, hardTimeoutMs: 5000 });
    const results = ['a', 'b', 'c', 'd'].map((c) => host.run(req(c)));
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned.length).toBe(2);
    expect(pending.map((p) => p.code)).toEqual(['a', 'b']);
    // Finishing b frees its worker, which takes c (the oldest queued call).
    pending[1]!.w.reply(pending[1]!.id, 'B');
    await new Promise((r) => setTimeout(r, 10));
    expect(pending.map((p) => p.code)).toEqual(['a', 'b', 'c']);
    expect(pending[2]!.w).toBe(pending[1]!.w);
    pending[0]!.w.reply(pending[0]!.id, 'A');
    await new Promise((r) => setTimeout(r, 10));
    pending[2]!.w.reply(pending[2]!.id, 'C');
    pending[3]!.w.reply(pending[3]!.id, 'D');
    expect((await Promise.all(results)).map((r) => (r.ok ? r.output : r.error.code))).toEqual(['A', 'B', 'C', 'D']);
    expect(spawned.length).toBe(2);
    await host.close();
  });
  test('stale and unknown replies are ignored', async () => {
    const { spawn } = stubSpawner((m, w) => queueMicrotask(() => { w.reply(m.id + 100, 'wrong'); (w as any).message?.('junk'); w.reply(m.id, 'right'); }));
    const host = createWorkerHost(spawn, { size: 1, hardTimeoutMs: 1000 });
    expect(await host.run(req('x'))).toMatchObject({ ok: true, output: 'right' });
    await host.close();
  });
  test('a crashed worker is replaced and its call is a function_error', async () => {
    const { spawn, spawned } = stubSpawner((m, w) => {
      if (spawned.indexOf(w) === 0) queueMicrotask(() => w.crash(new Error('segfault')));
      else queueMicrotask(() => w.reply(m.id, 'ok'));
    });
    const host = createWorkerHost(spawn, { size: 1, hardTimeoutMs: 1000 });
    const crashed = await host.run(req('x'));
    expect(crashed).toMatchObject({ ok: false, error: { code: 'function_error' } });
    // a worker that dies running the call (OOM, crash) is the rule's fault, not infrastructure
    assert.equal((crashed as { error: { infra?: boolean } }).error.infra, undefined);
    expect(spawned[0]!.terminated).toBe(true);
    expect(await host.run(req('x'))).toMatchObject({ ok: true, output: 'ok' });
    await host.close();
  });
  test('a worker that dies while idle is not respawned until the next call', async () => {
    const { spawn, spawned } = stubSpawner((m, w) => queueMicrotask(() => w.reply(m.id, 'ok')));
    const host = createWorkerHost(spawn, { size: 1, hardTimeoutMs: 1000 });
    expect(await host.run(req('x'))).toMatchObject({ ok: true, output: 'ok' });
    spawned[0]!.crash(new Error('boot fail'));
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned.length).toBe(1);
    expect(spawned[0]!.terminated).toBe(true);
    expect(await host.run(req('x'))).toMatchObject({ ok: true, output: 'ok' });
    expect(spawned.length).toBe(2);
    await host.close();
  });
  test('close() terminates every worker and settles in-flight and queued calls', async () => {
    const { spawn, spawned } = stubSpawner(() => {});
    const host = createWorkerHost(spawn, { size: 1, hardTimeoutMs: 60_000 });
    const calls = [host.run(req('a')), host.run(req('b'))];
    await new Promise((r) => setTimeout(r, 5));
    await host.close();
    for (const r of await Promise.all(calls)) expect(r).toMatchObject({ ok: false, error: { code: 'function_error' } });
    expect(spawned.every((w) => w.terminated)).toBe(true);
    expect(await host.run(req('c'))).toMatchObject({ ok: false, error: { code: 'function_error' } });
  });
  test('[functions] a runaway call is bounded by hardTimeoutMs on worker_threads and the next call succeeds', async () => {
    const host = createNodeFunctionHost({ size: 1 });
    try {
      // Warm the worker so boot time is not part of the measurement.
      expect(await host.run(req('() => 1'))).toMatchObject({ ok: true, output: 1 });
      // Interruptible: the sandbox's own 100 ms budget.
      const loop = await host.run(req('() => { while (true) {} }'));
      expect(loop).toMatchObject({ ok: false, error: { code: 'function_timeout' } });
      // Native: a naive substring search QuickJS never interrupts; only the hard timeout (1000 ms) ends it.
      const t0 = performance.now();
      const native = await host.run(req('() => { const s = "a".repeat(1e6); return s.indexOf("a".repeat(5e5) + "b"); }'));
      const elapsed = performance.now() - t0;
      expect(native).toMatchObject({ ok: false, error: { code: 'function_timeout' } });
      assert.ok(elapsed >= 900 && elapsed < 2500, `${elapsed} ms`);
      expect(await host.run(req('(i, h) => h.math.round(1.005, 2)'))).toMatchObject({ ok: true, output: 1.01 });
    } finally {
      await host.close();
    }
  });
});
