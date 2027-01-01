import { mayFire } from './may-fire';

const t = (over: Partial<{ key: string; isAutomatic: boolean; systemOnly: boolean }> = {}) => ({ key: 'approve', isAutomatic: false, systemOnly: false, ...over });

describe('[engine] mayFire', () => {
  test('a user may fire an ordinary transition, never a system_only one', () => {
    expect(mayFire('user', t())).toEqual({ ok: true });
    // a user may hand-fire an automatic one (human decision 1 Oct 2026); access, checks and the audit are the pipeline's job
    expect(mayFire('user', t({ isAutomatic: true }))).toEqual({ ok: true });
    expect(mayFire('user', t({ isAutomatic: true, systemOnly: true })).ok).toBe(false);
    expect(mayFire('user', t({ systemOnly: true }))).toEqual({ ok: false, message: 'Only the system runs this transition' });
    // a granted key is irrelevant to users
    expect(mayFire('user', t({ systemOnly: true }), 'approve').ok).toBe(false);
  });

  test('automatic fires only transitions flagged automatic (system_only or not)', () => {
    expect(mayFire('automatic', t()).ok).toBe(false);
    expect(mayFire('automatic', t({ isAutomatic: true })).ok).toBe(true);
    expect(mayFire('automatic', t({ isAutomatic: true, systemOnly: true })).ok).toBe(true);
    expect(mayFire('automatic', t({ systemOnly: true })).ok).toBe(false);
  });

  test.each(['signal', 'timer', 'fallback'] as const)('%s fires only the key it is granted', (trigger) => {
    expect(mayFire(trigger, t(), 'approve').ok).toBe(true);
    expect(mayFire(trigger, t({ systemOnly: true }), 'approve').ok).toBe(true);
    expect(mayFire(trigger, t(), 'reject').ok).toBe(false);
    expect(mayFire(trigger, t(), null).ok).toBe(false);
    expect(mayFire(trigger, t()).ok).toBe(false);
    // an automatic flag grants nothing to these triggers
    expect(mayFire(trigger, t({ isAutomatic: true })).ok).toBe(false);
  });

  test('effect fires only a system_only transition, whatever its other flags', () => {
    expect(mayFire('effect', t({ systemOnly: true })).ok).toBe(true);
    expect(mayFire('effect', t({ systemOnly: true, isAutomatic: true })).ok).toBe(true);
    expect(mayFire('effect', t()).ok).toBe(false);
    expect(mayFire('effect', t({ isAutomatic: true }), 'approve').ok).toBe(false);
  });

  test('an unknown trigger fires nothing', () => {
    expect(mayFire('cron' as never, t({ isAutomatic: true }), 'approve').ok).toBe(false);
  });
});
