import { mapLimit } from './map-limit';

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('[engine] mapLimit', () => {
  test('results keep the order of the items even when later items finish first', async () => {
    const out = await mapLimit([30, 10, 20, 0, 5], 3, async (ms) => {
      for (let i = 0; i < ms; i++) await tick();
      return ms * 2;
    });
    expect(out).toEqual([60, 20, 40, 0, 10]);
  });

  test('never more than `limit` calls run at once, and every item runs once', async () => {
    let running = 0;
    let peak = 0;
    const seen: number[] = [];
    await mapLimit(Array.from({ length: 23 }, (_, i) => i), 4, async (i) => {
      running++;
      peak = Math.max(peak, running);
      seen.push(i);
      for (let k = 0; k < (i % 5) + 1; k++) await tick();
      running--;
    });
    expect(peak).toBe(4);
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 23 }, (_, i) => i));
  });

  test('a rejection rejects the call', async () => {
    await expect(mapLimit([1, 2, 3], 2, async (i) => {
      if (i === 2) throw new Error('two');
      return i;
    })).rejects.toThrow('two');
  });

  test('an empty list and a limit above the length are fine', async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([]);
    expect(await mapLimit(['a'], 10, async (x) => x.toUpperCase())).toEqual(['A']);
  });
});
