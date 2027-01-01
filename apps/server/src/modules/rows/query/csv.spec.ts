import type { ColumnDTO, ColumnType } from '@wb/types';
import { parseCsv } from '../../../../test/support/csv-parse';
import { csvCell, csvLine, csvText } from './csv';

// track-b-query.md Task 11: RFC 4180 quoting and the CSV formula-injection guard (Review Focus 5).

const col = (type: ColumnType, extra: Partial<ColumnDTO> = {}): ColumnDTO =>
  ({ id: 'c1', tableId: 't1', key: type, label: type, type, position: 1, required: false, unique: false, defaultValue: null, options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: 'ready', ...extra }) as ColumnDTO;

const textCol = col('text');
const numberCol = col('number');

describe('[query] csv cells', () => {
  test('quotes commas, quotes and newlines (RFC 4180)', () => expect(csvLine(['a,b', 'say "hi"', 'x\ny'])).toBe('"a,b","say ""hi""","x\ny"\r\n'));
  test('plain cells stay unquoted, the line ends CRLF', () => expect(csvLine(['a', 'b c', ''])).toBe('a,b c,\r\n'));
  test('a lone CR forces quoting', () => expect(csvLine(['a\rb'])).toBe('"a\rb"\r\n'));
  test('an empty line of one empty cell is a bare CRLF', () => expect(csvLine([''])).toBe('\r\n'));
  test('no cells is a bare CRLF', () => expect(csvLine([])).toBe('\r\n'));

  test.each(['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx'])('formula-looking %j is prefixed with an apostrophe', (s) => {
    expect(csvCell(textCol, s)).toBe(`'${s}`);
    expect(csvCell(textCol, s).startsWith("'")).toBe(true);
  });
  test('the prefix survives quoting and the round trip', () => {
    const line = csvLine([csvCell(textCol, '=HYPERLINK("http://x","a,b")'), csvCell(textCol, '\rcmd')]);
    expect(parseCsv(line)).toEqual([['\'=HYPERLINK("http://x","a,b")', "'\rcmd"]]);
  });
  test('values that merely contain a trigger character inside are untouched', () => {
    for (const s of ['a=1', 'a+b', 'a-b', 'a@b.c', 'x\ty', "'=1", ' x', '|x', '%x', 'x=cmd|']) expect(csvCell(textCol, s)).toBe(s);
  });
  test.each([' =1+1', '  @x', '\u3000=1', '\n=1', '\t=1', '\r\n=1', '＝1+1', '＋1', '－1', '＠SUM(A1)', "=cmd|' /C calc'!A0", '-2+3+cmd|\' /C calc\'!A0'])(
    'bypass attempt %j is guarded',
    (s) => expect(csvCell(textCol, s)).toBe(`'${s}`),
  );
  test('a DDE payload inside a quoted cell keeps the prefix inside the quotes', () => {
    const line = csvLine([csvCell(textCol, '=cmd|\' /C calc\'!A0,x')]);
    expect(line).toBe(`"'=cmd|' /C calc'!A0,x"\r\n`);
  });
  test('a value-family encoder that returns non-numeric text is still guarded (registered types)', () => {
    // number cells are rendered by String(n); anything formula-like from a value family is guarded all the same
    expect(csvCell(numberCol, '=1+1' as never)).toBe("'=1+1");
    expect(csvCell(numberCol, -0.5)).toBe('-0.5');
    expect(csvCell(numberCol, -1e21)).toBe('-1e+21');
  });
  test('a location exports its summary text; a point starting with a minus is guarded like any text cell', () => {
    const loc = col('location');
    const v = { lat: 12.971599, lng: 77.594566, accuracy: 15, captured_at: '2026-10-16T10:00:00.000Z' };
    expect(csvCell(loc, v as never)).toBe('12.971599, 77.594566 (±15 m)');
    expect(csvCell(loc, { ...v, lat: -33.8688, lng: -70.5 } as never)).toBe("'-33.868800, -70.500000 (±15 m)");
  });
  test('negative numbers in number columns are not prefixed', () => {
    expect(csvCell(numberCol, -5)).toBe('-5');
    expect(csvCell(col('currency'), -12.5)).toBe('-12.5');
    expect(csvCell(numberCol, 3)).toBe('3');
  });
  test('the guard follows the storage family, not the type name: dates, datetimes and checkboxes are never prefixed', () => {
    expect(csvCell(col('date'), '2026-09-21')).toBe('2026-09-21');
    expect(csvCell(col('datetime'), '2026-09-26T20:00:00.000Z')).toBe('2026-09-26T20:00:00.000Z');
    expect(csvCell(col('checkbox'), false)).toBe('false');
    expect(csvCell(col('checkbox'), true)).toBe('true');
  });
  test('text-like types are guarded: single_select, email, url, phone, long_text', () => {
    for (const t of ['single_select', 'email', 'url', 'phone', 'long_text'] as const) expect(csvCell(col(t), '=x')).toBe("'=x");
  });
  test('multi_select joins with "; " and guards the joined text', () => {
    expect(csvCell(col('multi_select'), ['x', 'y'])).toBe('x; y');
    expect(csvCell(col('multi_select'), ['=a', 'b'])).toBe("'=a; b");
  });
  test('link → title (else id); file → names; member → name from the context (else id)', () => {
    expect(csvCell(col('link'), { id: 'i1', title: 'V1 Acme' })).toBe('V1 Acme');
    expect(csvCell(col('link'), { id: 'i1', title: null })).toBe('i1');
    expect(csvCell(col('link'), { id: 'i1', title: '=evil' })).toBe("'=evil");
    expect(csvCell(col('file'), [{ path: 'p', name: 'a.pdf', size: 1, mime: 'application/pdf' }, { path: 'q', name: 'b.png', size: 1, mime: 'image/png' }])).toBe('a.pdf; b.png');
    expect(csvCell(col('member'), 'u1', { members: new Map([['u1', 'Ada Lovelace']]) })).toBe('Ada Lovelace');
    expect(csvCell(col('member'), 'u2', { members: new Map() })).toBe('u2');
    expect(csvCell(col('member'), 'u1', { members: new Map([['u1', '+evil']]) })).toBe("'+evil");
  });
  test('null and empty are the empty string', () => {
    expect(csvCell(textCol, null)).toBe('');
    expect(csvCell(textCol, '')).toBe('');
    expect(csvCell(numberCol, null)).toBe('');
    expect(csvCell(col('multi_select'), [])).toBe('');
  });
  test('unicode passes through untouched (no BOM, no escaping)', () => {
    expect(csvCell(textCol, 'Zoë 日本語 🚀')).toBe('Zoë 日本語 🚀');
    expect(csvLine(['Zoë', 'ｅｎ,ｄａｓｈ'])).toBe('Zoë,"ｅｎ,ｄａｓｈ"\r\n');
  });
  test('csvText guards free text (header labels) without a column', () => {
    expect(csvText('=Name')).toBe("'=Name");
    expect(csvText('Name')).toBe('Name');
  });
  test('very long values round trip', () => {
    const big = `${'x,"y"\n'.repeat(50_000)}end`;
    expect(parseCsv(csvLine([csvCell(textCol, big), 'z']))).toEqual([[big, 'z']]);
    const long = '=' + 'a'.repeat(1_000_000);
    expect(csvCell(textCol, long)).toHaveLength(1_000_002);
  });
  test('round trip of nasty cells through csvLine and the parser', () => {
    const cells = ['', 'a', 'b,c', 'say "hi"', 'l1\r\nl2', 'l1\nl2', '""', ',', '"'];
    expect(parseCsv(csvLine(cells))).toEqual([cells]);
  });
});
