import { Semaphore } from './semaphore';

describe('[integrations] Semaphore', () => {
  test('never runs more than its permits at once, and runs the rest in order', async () => {
    const s = new Semaphore(2);
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const gates: (() => void)[] = [];
    const task = (i: number) =>
      s.run(async () => {
        order.push(i);
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((r) => gates.push(r));
        active--;
      });
    const all = [0, 1, 2, 3].map(task);
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual([0, 1]);
    gates.shift()!();
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual([0, 1, 2]);
    while (gates.length || active) {
      gates.shift()?.();
      await new Promise((r) => setImmediate(r));
    }
    await Promise.all(all);
    expect(order).toEqual([0, 1, 2, 3]);
    expect(peak).toBe(2);
  });

  test('a failing task releases its permit', async () => {
    const s = new Semaphore(1);
    await expect(s.run(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(s.run(async () => 'ok')).resolves.toBe('ok');
  });

  test('refuses fewer than one permit', () => {
    expect(() => new Semaphore(0)).toThrow();
  });

  test('a task aborted while waiting leaves the queue, never runs, and does not take a permit from the next', async () => {
    const s = new Semaphore(1);
    let release: () => void = () => undefined;
    const holder = s.run(() => new Promise<void>((r) => (release = r)));
    const ac = new AbortController();
    const ran: string[] = [];
    const aborted = s.run(async () => void ran.push('aborted'), ac.signal);
    const next = s.run(async () => void ran.push('next'));
    await new Promise((r) => setImmediate(r));
    ac.abort(new Error('stop'));
    await expect(aborted).rejects.toThrow('stop');
    release();
    await holder;
    await next;
    expect(ran).toEqual(['next']);
    await expect(s.run(async () => 'free')).resolves.toBe('free');
  });

  test('an already aborted signal rejects without running', async () => {
    const s = new Semaphore(1);
    await expect(s.run(async () => 'x', AbortSignal.abort(new Error('gone')))).rejects.toThrow('gone');
  });

  test('a failing task with others queued hands the permit on', async () => {
    const s = new Semaphore(1);
    const first = s.run(async () => Promise.reject(new Error('boom')));
    const second = s.run(async () => 'ok');
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('ok');
  });
});
