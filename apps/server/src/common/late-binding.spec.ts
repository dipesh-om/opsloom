import { LateBinding } from './late-binding';

describe('[engine] LateBinding', () => {
  it('answers the fallback until bound, then the bound value', () => {
    const b = new LateBinding<string>('X');
    expect(b.isBound()).toBe(false);
    expect(b.impl).toBeNull();
    expect(b.get('fallback')).toBe('fallback');
    b.bind('real');
    expect(b.isBound()).toBe(true);
    expect(b.get('fallback')).toBe('real');
    expect(b.impl).toBe('real');
  });

  it('is bound exactly once: a second bind throws', () => {
    const b = new LateBinding<number>('THING');
    b.bind(1);
    expect(() => b.bind(2)).toThrow('THING is already bound: it is bound exactly once');
    expect(b.get(0)).toBe(1);
  });
});
