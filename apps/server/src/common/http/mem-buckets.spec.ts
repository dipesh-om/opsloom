import { MemBuckets } from './mem-buckets';

describe('[security] in-process token buckets', () => {
  test('[security] take spends, refills with time and reports the wait in whole seconds (at least 1)', () => {
    let now = 0;
    const b = new MemBuckets(60, () => now);
    for (let i = 0; i < 60; i++) expect(b.take('k')).toBeNull();
    expect(b.take('k')).toBe(1);
    now += 1000; // one token per second at 60/min
    expect(b.take('k')).toBeNull();
    expect(b.peek('k')).toBe(1);
  });

  test('[security] peek never spends; charge goes negative but no further than one minute of tokens', () => {
    let now = 0;
    const b = new MemBuckets(2, () => now);
    expect(b.peek('k')).toBeNull();
    expect(b.peek('k')).toBeNull();
    for (let i = 0; i < 10; i++) b.charge('k');
    expect(b.peek('k')).toBe(Math.ceil(((1 + 2) * 60) / 2)); // floor of -perMinute tokens
  });

  test('[security] a full map drops idle (refilled) keys first, else the least recently used, and stays bounded', () => {
    let now = 0;
    const b = new MemBuckets(10, () => now, 3);
    b.take('a'); // not refilled yet
    b.peek('b'); // untouched = full = idle
    b.take('c');
    b.take('d'); // full: evicts idle b only
    expect(b.size).toBe(3);
    b.take('e'); // nothing idle: evicts the least recently used (a)
    expect(b.size).toBe(3);
    expect(b.take('a')).toBeNull(); // a is new again, so it starts full
  });
});
