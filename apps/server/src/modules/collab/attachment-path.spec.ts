import { uuidv7 } from '@wb/types';
import { assertRowFolder, attachmentPath, objectFileName } from './attachment-path';

const WS = uuidv7();
const T = uuidv7();
const R = uuidv7();
const OTHER = uuidv7();
const OTHER_WS = uuidv7();
const U = '0199e0aa-1111-7222-8333-444455556666';

describe('[collab] attachment paths', () => {
  test('path shape and safe name', () =>
    expect(attachmentPath(WS, T, R, 'Quote (final)/v2.pdf')).toMatch(new RegExp(`^${WS}/${T}/${R}/[0-9a-f-]{36}-Quote--final--v2\\.pdf$`)));

  test('a generated path passes and is returned unchanged; objectFileName gives the file part', () => {
    const p = attachmentPath(WS, T, R, 'q.pdf');
    expect(assertRowFolder(p, WS, T, R)).toBe(p);
    expect(objectFileName(p)).toBe('q.pdf');
  });

  test.each([
    ['other row', `${WS}/${T}/${OTHER}/${U}-x.pdf`],
    ['other table', `${WS}/${OTHER}/${R}/${U}-x.pdf`],
    ['other workspace', `${OTHER_WS}/${T}/${R}/${U}-x.pdf`],
    ['dotdot', `${WS}/${T}/${R}/../${OTHER}/${U}-x.pdf`],
    ['dotdot in object', `${WS}/${T}/${R}/${U}-..x.pdf`],
    ['encoded dotdot', `${WS}/${T}/${R}/%2e%2e/x.pdf`],
    ['encoded dotdot slash', `${WS}/${T}/${R}/%2e%2e%2f${OTHER}%2f${U}-x.pdf`],
    ['encoded slash swaps row', `${WS}/${T}/${R}%2f..%2f${OTHER}/${U}-x.pdf`],
    ['double-encoded dotdot', `${WS}/${T}/${R}/%252e%252e/${U}-x.pdf`],
    ['double-encoded slash', `${WS}/${T}/${R}/${U}-a%252fb.pdf`],
    ['single-encoded percent object', `${WS}/${T}/${R}/${U}-a%2fb.pdf`],
    ['extra segment', `${WS}/${T}/${R}/a/${U}-b.pdf`],
    ['backslash', `${WS}/${T}/${R}/${U}-a\\b.pdf`],
    ['encoded backslash', `${WS}/${T}/${R}/${U}-a%5cb.pdf`],
    ['fullwidth solidus', `${WS}/${T}/${R}/${U}-a／b.pdf`],
    ['fullwidth reverse solidus', `${WS}/${T}/${R}/${U}-a＼b.pdf`],
    ['division slash', `${WS}/${T}/${R}/${U}-a∕b.pdf`],
    ['big solidus', `${WS}/${T}/${R}/${U}-a⧸b.pdf`],
    ['two dot leader', `${WS}/${T}/${R}/${U}-‥.pdf`],
    ['fullwidth dots', `${WS}/${T}/${R}/．．/x.pdf`],
    ['encoded unicode slash', `${WS}/${T}/${R}/${U}-a%EF%BC%8Fb.pdf`],
    ['NUL', `${WS}/${T}/${R}/${U}-a\u0000.pdf`],
    ['encoded NUL', `${WS}/${T}/${R}/${U}-a%00.pdf`],
    ['newline', `${WS}/${T}/${R}/${U}-a\n.pdf`],
    ['double slash', `${WS}/${T}/${R}//${U}-x.pdf`],
    ['trailing slash', `${WS}/${T}/${R}/${U}-x.pdf/`],
    ['leading slash', `/${WS}/${T}/${R}/${U}-x.pdf`],
    ['no uuid prefix', `${WS}/${T}/${R}/x.pdf`],
    ['upper-case ids', `${WS.toUpperCase()}/${T}/${R}/${U}-x.pdf`],
    ['folder only', `${WS}/${T}/${R}/`],
    ['malformed escape', `${WS}/${T}/${R}/${U}-%E0%A4%A.pdf`],
  ])('[security] bad_path: %s', (_n, p) => expect(() => assertRowFolder(p, WS, T, R)).toThrow(expect.objectContaining({ code: 'bad_path' })));
});
