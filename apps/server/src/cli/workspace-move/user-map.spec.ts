import { tableChecksum } from './checksum';
import { scrubSecrets } from './scrub';
import { buildUserMap, mapRowText, specOf, userIdsOf } from './user-map';

const A = '0190a000-0000-7000-8000-00000000000a';
const B = '0190a000-0000-7000-8000-00000000000b';
const C = '0190a000-0000-7000-8000-00000000000c';
const D = '0190a000-0000-7000-8000-00000000000d';
const GONE = '0190a000-0000-7000-8000-0000000000ff';

describe('[tenancy] buildUserMap', () => {
  it('maps source to target and refuses two sources mapped to one target', () => {
    expect(buildUserMap([[A, C]]).get(A)).toBe(C);
    expect(() => buildUserMap([[A, C], [B, C]])).toThrow('two source users map to one target user');
  });
  it('refuses a person created with an id that another source person is mapped to', () => {
    expect(() => buildUserMap([[A, A], [B, A]])).toThrow('two source users map to one target user');
  });
  it('refuses one source mapped twice to different targets', () => {
    expect(() => buildUserMap([[A, C], [A, D]])).toThrow('one source user is mapped to two targets');
  });
  it('reads ids in any letter case', () => {
    const m = buildUserMap([[A.toUpperCase(), C.toUpperCase()]]);
    expect(mapRowText(`{"created_by":"${A}"}`, { userColumns: ['created_by'], jsonPaths: [] }, m).text).toBe(`{"created_by":"${C}"}`);
    expect(() => buildUserMap([[A.toUpperCase(), C], [B, C.toUpperCase()]])).toThrow('two source users');
  });
  it('refuses with a fixed message that holds no id', () => {
    for (const pairs of [[[A, C], [B, C]], [[A, C], [A, D]]] as [string, string][][]) {
      let message = '';
      try {
        buildUserMap(pairs);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe('');
      for (const id of [A, B, C, D]) expect(message.toLowerCase()).not.toContain(id.toLowerCase());
    }
  });
  it('maps an upper-case id at a user column, in an array and at a json path, and counts it', () => {
    const m = buildUserMap([[A, C]]);
    const spec = { userColumns: ['created_by'], jsonPaths: [{ column: 'attributes', path: ['*'] }] };
    const r = mapRowText(`{"created_by":"${A.toUpperCase()}","attributes":{"boss":"${A.toUpperCase()}"}}`, spec, m);
    expect(r.text).toBe(`{"created_by":"${C}","attributes":{"boss":"${C}"}}`);
    expect(r.mapped).toBe(2);
    expect(mapRowText(`{"attributes":{"boss":"${GONE.toUpperCase()}"}}`, spec, m).kept).toBe(1);
  });
  it('leaves an upper-case id as written when the map is the identity, so the checksum still matches', () => {
    const m = buildUserMap([[A, A]]);
    const text = `{"attributes":{"boss":"${A.toUpperCase()}"}}`;
    const r = mapRowText(text, { userColumns: [], jsonPaths: [{ column: 'attributes', path: ['*'] }] }, m);
    expect(r.text).toBe(text);
    expect(r.mapped).toBe(0);
  });
});

describe('[tenancy] mapRowText', () => {
  const spec = { userColumns: ['created_by', 'mentions'], jsonPaths: [{ column: 'attributes', path: ['*'] }, { column: 'actor', path: ['id'] }] };
  const map = buildUserMap([[A, C], [B, B]]);

  it('rewrites a plain user column', () => {
    const r = mapRowText(`{"id":"1","created_by":"${A}"}`, spec, map);
    expect(r.text).toBe(`{"id":"1","created_by":"${C}"}`);
    expect(r.mapped).toBe(1);
  });
  it('rewrites a uuid[] column element by element', () => {
    expect(mapRowText(`{"mentions":["${A}","${B}","${GONE}"]}`, spec, map).text).toBe(`{"mentions":["${C}","${B}","${GONE}"]}`);
  });
  it('rewrites a json path: every value for *, one key for a name, only a uuid that is a key of the map', () => {
    expect(mapRowText(`{"attributes":{"reports_to":"${A}","team":"sales","n":3}}`, spec, map).text).toBe(`{"attributes":{"reports_to":"${C}","team":"sales","n":3}}`);
    expect(mapRowText(`{"actor":{"id":"${A}","roles":["${A}"]}}`, spec, map).text).toBe(`{"actor":{"id":"${C}","roles":["${A}"]}}`);
  });
  it('rewrites a member cell named by the caller', () => {
    expect(mapRowText(`{"c_ab12":"${A}","c_other":"${A}"}`, { userColumns: ['c_ab12'], jsonPaths: [] }, map).text).toBe(`{"c_ab12":"${C}","c_other":"${A}"}`);
  });
  it('keeps an unknown id and a null, and counts them apart', () => {
    const r = mapRowText(`{"created_by":"${GONE}","mentions":null}`, spec, map);
    expect(r.text).toBe(`{"created_by":"${GONE}","mentions":null}`);
    expect(r).toMatchObject({ mapped: 0, kept: 1 });
  });
  it('leaves everything else byte for byte (timestamps, numbers, key order)', () => {
    const text = `{"z":12345678901234567890.123456789,"at":"2026-11-20T10:00:00.123456+00:00","created_by":"${A}"}`;
    expect(mapRowText(text, spec, map).text).toBe(text.replace(A, C));
  });
  it('does not touch a column that is not listed', () => {
    const text = `{"owner":"${A}"}`;
    expect(mapRowText(text, spec, map).text).toBe(text);
  });
  it('with the identity map the mapped checksum equals the source checksum', () => {
    const rows = [`{"id":"1","created_by":"${A}","attributes":{"m":"${B}"}}`, `{"id":"2","created_by":"${B}","mentions":["${A}"]}`];
    const identity = buildUserMap([[A, A], [B, B]]);
    const mapped = rows.map((r) => mapRowText(r, spec, identity).text);
    expect(tableChecksum(mapped)).toEqual(tableChecksum(rows));
    expect(mapRowText(rows[0]!, spec, identity).mapped).toBe(0);
  });
  it('with a different target the mapped checksum differs, and equals the checksum of rows written with the target id', () => {
    const rows = [`{"id":"1","created_by":"${A}"}`];
    const mapped = rows.map((r) => mapRowText(r, spec, map).text);
    expect(tableChecksum(mapped).sha256).not.toBe(tableChecksum(rows).sha256);
    expect(tableChecksum(mapped)).toEqual(tableChecksum([`{"id":"1","created_by":"${C}"}`]));
  });
});

describe('[tenancy] refusals carry a stable code', () => {
  const codeOf = (fn: () => unknown): string | undefined => {
    try {
      fn();
    } catch (e) {
      return (e as { code?: string }).code;
    }
    return undefined;
  };
  it('gives each refusal its own code', () => {
    expect(codeOf(() => buildUserMap([[A, C], [A, D]]))).toBe('user_map_one_to_many');
    expect(codeOf(() => buildUserMap([[A, C], [B, C]]))).toBe('user_map_many_to_one');
    expect(codeOf(() => mapRowText('[]', { userColumns: [], jsonPaths: [] }, new Map()))).toBe('row_not_object');
    expect(codeOf(() => mapRowText('{"a":', { userColumns: [], jsonPaths: [] }, new Map()))).toBe('row_unparsable');
    expect(codeOf(() => specOf('public.nope'))).toBe('table_not_included');
    expect(codeOf(() => scrubSecrets(Array.from({ length: 40 }).reduce<unknown>((v) => ({ a: v }), {})))).toBe('json_too_deep');
  });
});

describe('[tenancy] userIdsOf', () => {
  const A = '11111111-1111-1111-1111-111111111111';
  const B = '22222222-2222-2222-2222-222222222222';
  it('lists the ids at the user columns, in an array column too, and nothing else', () => {
    const row = JSON.stringify({ id: '33333333-3333-3333-3333-333333333333', created_by: A, other: B, mentions: [A, B.toUpperCase()] });
    expect(userIdsOf(row, { userColumns: ['created_by', 'mentions'], jsonPaths: [] }).sort()).toEqual([A, A, B]);
  });
  it('lists the ids at a json path', () => {
    const row = JSON.stringify({ config: { first: { user: A }, second: { user: B }, note: A } });
    expect(userIdsOf(row, { userColumns: [], jsonPaths: [{ column: 'config', path: ['*', 'user'] }] }).sort()).toEqual([A, B]);
  });
  it('gives none for a null column', () => {
    expect(userIdsOf('{"created_by":null}', { userColumns: ['created_by'], jsonPaths: [] })).toEqual([]);
  });
});
