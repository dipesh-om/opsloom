import { isSlug, slugCandidate, slugify } from './slug';

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('[tenancy] slugs', () => {
  test.each([
    ['Acme Operations', 'acme-operations'],
    ['  Ünïcode & Co. ', 'unicode-co'],
    ['!!!', 'workspace'],
    ['x'.repeat(80), 'x'.repeat(48)],
  ])('%s → %s', (n, s) => expect(slugify(n)).toBe(s));

  test('a name that slugifies to a UUID shape never yields a UUID-shaped slug', () => {
    const s = slugify('0190F2A4-1B2C-7D3E-8F40-A1B2C3D4E5F6');
    expect(s).not.toMatch(UUID_SHAPE);
    expect(isSlug(s)).toBe(true);
  });

  test('a slug cut at 48 never ends with a dash', () => {
    expect(slugify(`${'a'.repeat(47)} b`)).toBe('a'.repeat(47));
  });

  test('candidates: base, base-2, base-3 … always within 48 characters', () => {
    expect(slugCandidate('acme', 1)).toBe('acme');
    expect(slugCandidate('acme', 2)).toBe('acme-2');
    const long = slugCandidate('x'.repeat(48), 12);
    expect(long).toBe(`${'x'.repeat(45)}-12`);
    expect(isSlug(long)).toBe(true);
  });

  test('isSlug: 1–48 [a-z0-9-], not UUID-shaped', () => {
    expect(isSlug('ok-slug-1')).toBe(true);
    expect(isSlug('')).toBe(false);
    expect(isSlug('Upper')).toBe(false);
    expect(isSlug('x'.repeat(49))).toBe(false);
    expect(isSlug('0190f2a4-1b2c-7d3e-8f40-a1b2c3d4e5f6')).toBe(false);
  });
});
