import type { AccessLevel } from '@wb/types';
import type { ResolvedAccess } from '@wb/types';
import { assertReadable, assertViewable, isHidden, isVisible, levelOf } from './access-scope';

// The one fail-closed column rule: every reader-visibility check in rows/query and views/ goes through it.
describe('[query] levelOf / isHidden / isVisible', () => {
  const columns: Record<string, AccessLevel> = { a: 'edit', b: 'read', c: 'hidden' };

  test('listed keys return their level', () => {
    expect([levelOf(columns, 'a'), levelOf(columns, 'b'), levelOf(columns, 'c')]).toEqual(['edit', 'read', 'hidden']);
  });

  test('a key missing from the map is hidden (fail closed)', () => {
    expect(levelOf(columns, 'zzz')).toBe('hidden');
    expect(isHidden(columns, 'zzz')).toBe(true);
    expect(isVisible(columns, 'zzz')).toBe(false);
  });

  test.each(['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'])('inherited key %s is hidden, never Object.prototype.%s', (key) => {
    expect(levelOf(columns, key)).toBe('hidden');
    expect(isVisible(columns, key)).toBe(false);
  });

  test('an OWN key with a prototype-ish name uses its own level', () => {
    const own = JSON.parse('{"constructor":"read","__proto__":"edit"}') as Record<string, AccessLevel>;
    expect(levelOf(own, 'constructor')).toBe('read');
    expect(levelOf(own, '__proto__')).toBe('edit');
  });

  test('hidden is hidden; read and edit are visible', () => {
    expect([isHidden(columns, 'c'), isVisible(columns, 'c')]).toEqual([true, false]);
    expect([isHidden(columns, 'b'), isVisible(columns, 'b')]).toEqual([false, true]);
    expect([isHidden(columns, 'a'), isVisible(columns, 'a')]).toEqual([false, true]);
  });
});

describe('[query] assertViewable / assertReadable', () => {
  const access = (actions: string[]) => ({ actions }) as unknown as ResolvedAccess;
  test('a table without view is not_found (no existence leak); with view it passes', () => {
    expect(() => assertViewable(access([]))).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(() => assertViewable(access(['export']))).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(() => assertViewable(access(['view']))).not.toThrow();
  });
  test('a viewable table without export is still 403 missing_permission t:export', () => {
    expect(() => assertReadable(access(['view']), 'export')).toThrow(expect.objectContaining({ code: 'missing_permission', details: { permission: 't:export' } }));
  });
});
