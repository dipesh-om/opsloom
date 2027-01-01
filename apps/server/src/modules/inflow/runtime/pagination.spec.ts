import type { StreamManifest } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { firstPage, nextPage, pageRequest, parseLinkHeader, type PageState } from './pagination';

type Res = Parameters<typeof nextPage>[2];
const res = (r: Partial<Res>): Res => ({
  body: null,
  headers: {},
  recordCount: 0,
  requestUrl: 'https://api.x.io/items',
  ...r,
});

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof PlatformError ? e.code : `not a PlatformError: ${String(e)}`;
  }
  return undefined;
};

describe('[inflow] pagination strategies', () => {
  test('page: starts at 1, advances while a full page returns, stops on a short page', () => {
    const p = { kind: 'page', param: 'page', sizeParam: 'size' } as const;
    expect(pageRequest(p, firstPage(p), 100).query).toEqual({ page: '1', size: '100' });
    expect(nextPage(p, { pageNo: 0, token: 1 }, res({ recordCount: 100 }), 100)).toEqual({ pageNo: 1, token: 2 });
    expect(nextPage(p, { pageNo: 1, token: 2 }, res({ recordCount: 37 }), 100)).toBeNull();
    expect(nextPage(p, { pageNo: 1, token: 2 }, res({ recordCount: 0 }), 100)).toBeNull();
  });

  test('offset: offset grows by the record count; stops on an empty page', () => {
    const p = { kind: 'offset', param: 'offset', sizeParam: 'limit' } as const;
    const s0 = firstPage(p);
    expect(s0).toEqual({ pageNo: 0, token: 0 });
    expect(pageRequest(p, s0, 100).query).toEqual({ offset: '0', limit: '100' });
    const s1 = nextPage(p, s0, res({ recordCount: 100 }), 100);
    expect(s1).toEqual({ pageNo: 1, token: 100 });
    expect(pageRequest(p, s1 as PageState, 100).query).toEqual({ offset: '100', limit: '100' });
    expect(nextPage(p, s1 as PageState, res({ recordCount: 0 }), 100)).toBeNull();
  });

  test('cursor: next token read from cursorPath; null, "" or a repeated token stops', () => {
    const p = { kind: 'cursor', param: 'cursor', cursorPath: '$.meta.next' } as const;
    expect(firstPage(p)).toEqual({ pageNo: 0, token: null });
    expect(pageRequest(p, firstPage(p), 50).query).toEqual({});
    expect(pageRequest(p, { pageNo: 1, token: 'abc' }, 50).query).toEqual({ cursor: 'abc' });
    expect(nextPage(p, { pageNo: 0, token: null }, res({ body: { meta: { next: 'abc' } }, recordCount: 5 }), 50)).toEqual({ pageNo: 1, token: 'abc' });
    expect(nextPage(p, { pageNo: 1, token: 'abc' }, res({ body: { meta: { next: 'abc' } }, recordCount: 5 }), 50)).toBeNull();
    expect(nextPage(p, { pageNo: 1, token: 'abc' }, res({ body: { meta: { next: null } }, recordCount: 5 }), 50)).toBeNull();
    expect(nextPage(p, { pageNo: 1, token: 'abc' }, res({ body: { meta: { next: '' } }, recordCount: 5 }), 50)).toBeNull();
    expect(nextPage(p, { pageNo: 1, token: 'abc' }, res({ body: { meta: {} }, recordCount: 5 }), 50)).toBeNull();
    // numeric tokens survive; a non-scalar token stops rather than being stringified
    expect(nextPage(p, { pageNo: 1, token: 'abc' }, res({ body: { meta: { next: 42 } }, recordCount: 5 }), 50)).toEqual({ pageNo: 2, token: 42 });
    expect(nextPage(p, { pageNo: 1, token: 'abc' }, res({ body: { meta: { next: { id: 1 } } }, recordCount: 5 }), 50)).toBeNull();
  });

  test('link_header: follows rel="next", resolves relative URLs against the request URL', () => {
    const h = { link: '</items?page=3>; rel="next", </items?page=1>; rel="prev"' };
    expect(nextPage({ kind: 'link_header' }, { pageNo: 1, token: null }, res({ headers: h, requestUrl: 'https://api.x.io/items?page=2', recordCount: 10 }), 10))
      .toEqual({ pageNo: 2, token: 'https://api.x.io/items?page=3' });
    // the next URL is requested verbatim
    expect(pageRequest({ kind: 'link_header' }, { pageNo: 2, token: 'https://api.x.io/items?page=3' }, 10)).toEqual({
      query: {},
      url: 'https://api.x.io/items?page=3',
    });
  });

  test('link_header: a next URL on another origin stops pagination', () => {
    const at = (link: string) =>
      nextPage({ kind: 'link_header' }, { pageNo: 1, token: null }, res({ headers: { Link: link }, requestUrl: 'https://api.x.io/items?page=2', recordCount: 10 }), 10);
    expect(at('<https://evil.io/items?page=3>; rel="next"')).toBeNull();
    expect(at('<http://api.x.io/items?page=3>; rel="next"')).toBeNull(); // scheme downgrade is another origin
    expect(at('<https://api.x.io:8443/items?page=3>; rel="next"')).toBeNull(); // so is another port
    expect(at('<//evil.io/items>; rel=next')).toBeNull(); // protocol-relative
    expect(at('<javascript:alert(1)>; rel=next')).toBeNull();
    expect(at('<https://user:pw@api.x.io/items?page=3>; rel=next')).toBeNull(); // same origin, but userinfo
    expect(at('<https://api.x.io@evil.io/items>; rel=next')).toBeNull();
    expect(at('<\\\\evil.io/items>; rel=next')).toBeNull(); // backslashes act as slashes in http(s) URLs
  });

  test('link_header: RFC 8288 parsing — rel lists, unquoted rel, case, commas inside URIs, no next', () => {
    const at = (link: string | undefined, requestUrl = 'https://api.x.io/items?page=2') =>
      nextPage({ kind: 'link_header' }, { pageNo: 1, token: null }, res({ headers: link === undefined ? {} : { LINK: link }, requestUrl, recordCount: 10 }), 10);
    expect(at('<https://api.x.io/a?x=1,2;y=3>; rel="prev next"')).toEqual({ pageNo: 2, token: 'https://api.x.io/a?x=1,2;y=3' });
    expect(at('<https://api.x.io/b>;rel=NEXT')).toEqual({ pageNo: 2, token: 'https://api.x.io/b' });
    expect(at('<https://api.x.io/c>; title="a, b; rel=next"; rel="last"')).toBeNull(); // rel inside a quoted title does not count
    expect(at('<https://api.x.io/d>; rel="last"; rel="next"')).toBeNull(); // only the first rel param counts
    expect(at('<https://api.x.io/e>; rel="nextpage"')).toBeNull();
    expect(at('')).toBeNull();
    expect(at(undefined)).toBeNull();
    expect(at('garbage without brackets')).toBeNull();
    // a next link pointing at the page just fetched stops (no infinite loop)
    expect(at('<https://api.x.io/items?page=2>; rel="next"')).toBeNull();
  });

  test('parseLinkHeader handles quoted-string escapes and multiple links', () => {
    expect(parseLinkHeader('<a>; rel="next"; title="x \\"y\\", z", <b>; rel=prev')).toEqual([
      { uri: 'a', params: { rel: 'next', title: 'x "y", z' } },
      { uri: 'b', params: { rel: 'prev' } },
    ]);
  });

  test('none: always one page', () => {
    expect(firstPage({ kind: 'none' })).toEqual({ pageNo: 0, token: null });
    expect(pageRequest({ kind: 'none' }, { pageNo: 0, token: null }, 100)).toEqual({ query: {} });
    expect(nextPage({ kind: 'none' }, { pageNo: 0, token: null }, res({ recordCount: 500 }), 100)).toBeNull();
  });

  test('misconfiguration throws invalid_config', () => {
    expect(codeOf(() => pageRequest({ kind: 'page' }, { pageNo: 0, token: 1 }, 10))).toBe('invalid_config');
    expect(codeOf(() => nextPage({ kind: 'cursor', param: 'c' }, { pageNo: 0, token: null }, res({}), 10))).toBe('invalid_config');
    expect(codeOf(() => pageRequest({ kind: 'page', param: 'p' }, { pageNo: 0, token: 1 }, 0))).toBe('invalid_config');
    expect(codeOf(() => pageRequest({ kind: 'page', param: 'p' }, { pageNo: 0, token: 'x' }, 10))).toBe('invalid_config');
    expect(codeOf(() => firstPage({ kind: 'token' } as unknown as StreamManifest['pagination']))).toBe('invalid_config');
  });
});
