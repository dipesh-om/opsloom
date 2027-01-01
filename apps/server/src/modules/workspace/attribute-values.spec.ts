import type { AttributeDefinitionDTO } from '@wb/types';
import { PlatformError } from '../../common/errors';
import { validateAttributes } from './attribute-values';

describe('[tenancy] typed member attributes', () => {
  const defs = [
    { key: 'region', type: 'select', options: [{ value: 'south', label: 'South' }] },
    { key: 'level', type: 'number' },
    { key: 'since', type: 'date' },
    { key: 'teams', type: 'multi_select', options: [{ value: 'a', label: 'A' }] },
  ] as AttributeDefinitionDTO[];

  test('accepts typed values', () =>
    expect(validateAttributes(defs, { region: 'south', level: 3, since: '2026-01-31', teams: ['a'] })).toEqual({
      region: 'south',
      level: 3,
      since: '2026-01-31',
      teams: ['a'],
    }));

  const BOSS = '0190A000-0000-7000-8000-0000000000B1';
  test('member: a user id, stored lower-case', () => {
    const d = [{ key: 'reports_to', type: 'member', options: null, source: null }] as AttributeDefinitionDTO[];
    expect(validateAttributes(d, { reports_to: BOSS })).toEqual({ reports_to: BOSS.toLowerCase() });
    for (const bad of ['boss', 3, ['x']])
      expect(() => validateAttributes(d, { reports_to: bad })).toThrow(expect.objectContaining({ code: 'bad_attributes' }));
  });

  test.each([
    [{ ghost: 1 }, 'ghost'],
    [{ region: 'north' }, 'region'],
    [{ level: '3' }, 'level'],
    [{ since: '31/01/2026' }, 'since'],
    [{ teams: 'a' }, 'teams'],
  ])('refuses %j', (v, key) => {
    try {
      validateAttributes(defs, v);
      throw new Error('no throw');
    } catch (e) {
      expect((e as PlatformError).code).toBe('bad_attributes');
      expect(Object.keys((e as { details: { errors: Record<string, string> } }).details.errors)).toEqual([key]);
    }
  });

  const more = [
    { key: 'note', type: 'text' },
    { key: 'on', type: 'boolean' },
    { key: 'level', type: 'number' },
    { key: 'since', type: 'date' },
    { key: 'teams', type: 'multi_select', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
  ] as AttributeDefinitionDTO[];

  test('text ≤ 500, boolean, finite numbers, real calendar dates, multi_select of known distinct values', () => {
    expect(validateAttributes(more, { note: 'x'.repeat(500), on: false, level: -1.5, since: '2024-02-29', teams: [] })).toEqual({
      note: 'x'.repeat(500),
      on: false,
      level: -1.5,
      since: '2024-02-29',
      teams: [],
    });
    const errorsOf = (v: Record<string, unknown>): string[] => {
      try {
        validateAttributes(more, v);
        return [];
      } catch (e) {
        return Object.keys((e as { details: { errors: Record<string, string> } }).details.errors).sort();
      }
    };
    expect(errorsOf({ note: 'x'.repeat(501) })).toEqual(['note']);
    expect(errorsOf({ on: 'true' })).toEqual(['on']);
    expect(errorsOf({ level: Number.POSITIVE_INFINITY })).toEqual(['level']);
    expect(errorsOf({ since: '2026-02-30' })).toEqual(['since']);
    expect(errorsOf({ teams: ['a', 'c'] })).toEqual(['teams']);
    expect(errorsOf({ teams: ['a', 'a'] })).toEqual(['teams']);
    // every failing key is reported at once
    expect(errorsOf({ note: 1, on: 1, ghost: 1 })).toEqual(['ghost', 'note', 'on']);
  });

  test('null clears a value (removed from the result); an empty object is valid', () => {
    expect(validateAttributes(more, {})).toEqual({});
    expect(validateAttributes(more, { note: null, on: true })).toEqual({ on: true });
  });
});

describe('[tenancy] table-sourced attribute values (shape)', () => {
  const src = { table: '0190a000-0000-7000-8000-0000000000c1', labelColumn: 'name' };
  const defs = [
    { key: 'hub', type: 'select', options: null, source: src },
    { key: 'hubs', type: 'multi_select', options: null, source: src },
  ] as AttributeDefinitionDTO[];
  const id = '0190A000-0000-7000-8000-0000000000B1';
  const id2 = '0190a000-0000-7000-8000-0000000000b2';

  test('accepts uuid strings and lower-cases them', () =>
    expect(validateAttributes(defs, { hub: id, hubs: [id, id2] })).toEqual({ hub: id.toLowerCase(), hubs: [id.toLowerCase(), id2] }));

  test.each([
    [{ hub: 'north' }, 'hub'],
    [{ hub: 5 }, 'hub'],
    [{ hub: [id] }, 'hub'],
    [{ hubs: id }, 'hubs'],
    [{ hubs: ['x'] }, 'hubs'],
    [{ hubs: [id, id.toLowerCase()] }, 'hubs'],
  ])('refuses %j', (v, key) => {
    try {
      validateAttributes(defs, v);
      throw new Error('no throw');
    } catch (e) {
      expect((e as PlatformError).code).toBe('bad_attributes');
      expect(Object.keys((e as { details: { errors: Record<string, string> } }).details.errors)).toEqual([key]);
    }
  });

  test('null clears', () => expect(validateAttributes(defs, { hub: null })).toEqual({}));
});
