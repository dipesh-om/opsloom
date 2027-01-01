import { deriveWorkspaceKey, keyCandidates } from './workspace-key';

const ID = '01900000-0000-7000-8abc-0123456789ab';
const HEX = ID.replace(/-/g, '');

describe('[tenancy] deriveWorkspaceKey', () => {
  test.each([
    ['9lives', 'w_9lives'],
    ['acme', 'acme'],
    ['a--b-', 'a_b'],
    ['pg-x', 'w_pg_x'],
    ['supabase', 'w_supabase'],
    ['pg', 'w_pg'],
    ['pg-2', 'w_pg_2'],
    ['pgx', 'pgx'],
    ['supabase-x', 'w_supabase_x'],
    ['---', 'w_456789ab'],
  ])('%s -> %s', (slug, key) => {
    expect(deriveWorkspaceKey(slug, ID)).toBe(key);
  });

  test('a 48-character slug is cut to 40 and never ends in an underscore', () => {
    const slug = `${'a'.repeat(39)}-${'b'.repeat(8)}`;
    const key = deriveWorkspaceKey(slug, ID);
    expect(key).toBe('a'.repeat(39));
    expect(deriveWorkspaceKey('a'.repeat(48), ID)).toHaveLength(40);
  });

  test('every derived candidate satisfies the check and keeps data_<key> within 63 bytes', () => {
    for (const slug of ['9'.repeat(48), 'pg-' + 'x'.repeat(45), '-', 'a-b', 'pg', 'supabase', 'pg-2', 'supabase-x', 'supabase-' + 'z'.repeat(39)]) {
      for (const k of keyCandidates(slug, ID)) {
        // A JS copy of the DB check (0020 workspaces_key_check).
        expect(/^[a-z][a-z0-9_]{0,57}$/.test(k) && !/^(pg_|supabase_)/.test(k)).toBe(true);
        expect(Buffer.byteLength(`data_${k}`)).toBeLessThanOrEqual(63);
      }
    }
  });
});

describe('[tenancy] keyCandidates', () => {
  test('base, base_2 … base_21, base_<8hex>, w_<32hex>', () => {
    const all = [...keyCandidates('acme', ID)];
    expect(all).toHaveLength(1 + 20 + 2);
    expect(all[0]).toBe('acme');
    expect(all[1]).toBe('acme_2');
    expect(all[20]).toBe('acme_21');
    expect(all[21]).toBe('acme_456789ab');
    expect(all[22]).toBe(`w_${HEX}`);
    expect(all[22]).toHaveLength(34);
  });
});
