import { TableHasher, canonicalRow, tableChecksum } from './checksum';

describe('[tenancy] checksum', () => {
  it('is stable across key order and white space', () => {
    expect(canonicalRow('{"b": 1, "a": {"y": 2, "x": [3, 4]}}')).toBe(canonicalRow('{"a":{"x":[3,4],"y":2},"b":1}'));
  });
  it('changes with one byte', () => {
    expect(tableChecksum(['{"a":"x"}']).sha256).not.toBe(tableChecksum(['{"a":"y"}']).sha256);
  });
  it('keeps the microseconds of a timestamp text and the precision of a number', () => {
    const a = '{"at":"2026-11-20T10:00:00.123456+00:00","n":12345678901234567890.123456789}';
    const b = '{"at":"2026-11-20T10:00:00.123457+00:00","n":12345678901234567890.123456789}';
    const c = '{"at":"2026-11-20T10:00:00.123456+00:00","n":12345678901234567890.123456780}';
    expect(tableChecksum([a]).sha256).not.toBe(tableChecksum([b]).sha256);
    expect(tableChecksum([a]).sha256).not.toBe(tableChecksum([c]).sha256);
    expect(canonicalRow(a)).toContain('12345678901234567890.123456789');
  });
  it('depends on the order of the rows and counts them', () => {
    const x = tableChecksum(['{"id":1}', '{"id":2}']);
    expect(x.count).toBe(2);
    expect(x.sha256).not.toBe(tableChecksum(['{"id":2}', '{"id":1}']).sha256);
  });
  it('refuses a row with anything after the object, so two rows cannot pass as one', () => {
    expect(() => tableChecksum(['{"a":"1"}{"b":"2"}'])).toThrow('after the json object');
  });
  it('ignores noChecksum columns and nothing else', () => {
    const a = tableChecksum(['{"id":1,"seen":"t1","v":"x"}'], ['seen']).sha256;
    expect(tableChecksum(['{"id":1,"seen":"t2","v":"x"}'], ['seen']).sha256).toBe(a);
    expect(tableChecksum(['{"id":1,"seen":"t1","v":"y"}'], ['seen']).sha256).not.toBe(a);
  });
  it('keeps escapes in strings as written, and refuses text that is not a json object', () => {
    expect(canonicalRow('{"a":"q\\"uote\\n"}')).toBe('{"a":"q\\"uote\\n"}');
    expect(() => canonicalRow('[1]')).toThrow('not a json object');
    expect(() => canonicalRow('{"a":')).toThrow();
  });
  it('keeps the key text as written, escapes included', () => {
    expect(canonicalRow('{"\\u00e9":1}')).toBe('{"\\u00e9":1}');
  });
  it('is the same for an empty table every time', () => {
    expect(tableChecksum([])).toEqual({ count: 0, sha256: tableChecksum([]).sha256 });
  });
});

describe('[tenancy] TableHasher', () => {
  it('gives what tableChecksum gives for the same rows, one at a time', () => {
    const rows = ['{"b":1,"a":2}', '{"a":3,"b":4,"skip":"x"}'];
    const h = new TableHasher(['skip']);
    rows.forEach((r) => h.add(r));
    expect(h.done()).toEqual(tableChecksum(rows, ['skip']));
  });
  it('counts no rows as the checksum of nothing', () => {
    expect(new TableHasher().done()).toEqual({ count: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
  });
});

describe('[tenancy] TableHasher without an order', () => {
  const rows = ['{"a":1,"id":"x"}', '{"a":2,"id":"y"}', '{"a":3,"id":"z"}'];
  const sum = (list: string[], unordered: boolean) => {
    const h = new TableHasher([], unordered);
    for (const r of list) h.add(r);
    return h.done();
  };
  it('gives the same sum for the rows in any order, and the ordered sum does not', () => {
    expect(sum(rows, true)).toEqual(sum([...rows].reverse(), true));
    expect(sum(rows, false)).not.toEqual(sum([...rows].reverse(), false));
  });
  it('still tells a changed row and a missing row apart', () => {
    expect(sum(rows, true).sha256).not.toBe(sum([rows[0]!, rows[1]!, '{"a":4,"id":"z"}'], true).sha256);
    expect(sum(rows.slice(1), true).count).toBe(2);
  });
});
