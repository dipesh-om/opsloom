import { Readable } from 'node:stream';
import { parse as parseSync } from 'csv-parse/sync';
import { type CsvChunk, detectDelimiter, MAX_FIELDS, normalizeHeaders, readCsvChunk, type ReadCsvChunkOptions } from './csv-reader';

const chunkOf = (buf: Buffer, offset: number, o: { headers: string[] | null; delimiter: string; hasHeader?: boolean; maxRows: number; startLine?: number }): Promise<CsvChunk> =>
  readCsvChunk(Readable.from(pieces(buf.subarray(offset))), { offset, hasHeader: true, ...o });

/** A network stream delivers pieces, not one buffer: 16 KiB at a time. */
function* pieces(buf: Buffer): Generator<Buffer> {
  for (let i = 0; i < buf.length; i += 16384) yield buf.subarray(i, i + 16384);
}

function* piecesOf(buf: Buffer, n: number): Generator<Buffer> {
  for (let i = 0; i < buf.length; i += n) yield buf.subarray(i, i + n);
}

/** Reads a whole file the way the worker does: chunk by chunk from `nextOffset`. */
async function readAll(csv: string, o: { delimiter?: string; hasHeader?: boolean; maxRows: number }): Promise<{ chunks: CsvChunk[]; records: Record<string, string>[] }> {
  const buf = Buffer.from(csv);
  const delimiter = o.delimiter ?? detectDelimiter(csv.split('\n')[0]!);
  const chunks: CsvChunk[] = [];
  let offset = 0;
  let headers: string[] | null = null;
  let startLine = 0;
  for (;;) {
    const c = await chunkOf(buf, offset, { headers, delimiter, hasHeader: o.hasHeader ?? true, maxRows: o.maxRows, startLine });
    chunks.push(c);
    headers = c.headers;
    startLine = c.nextLine;
    if (c.nextOffset === null) break;
    offset = c.nextOffset;
  }
  return { chunks, records: chunks.flatMap((c) => c.records) };
}

describe('[inflow] CSV reader', () => {
  test('real-world CSV quirks import without shifting columns', async () => {
    const csv = '﻿Name;Amount;;Name\r\n"Acme\r\nLtd";12,5;x;dup\r\nBeta;3;;b\r\n\r\n\r\n';
    const c = await readCsvChunk(Readable.from(csv), { offset: 0, headers: null, delimiter: detectDelimiter(csv.split('\n')[0]!), hasHeader: true, maxRows: 5000 });
    expect(c.headers).toEqual(['Name', 'Amount', 'column_3', 'Name_2']);
    expect(c.records).toEqual([
      { Name: 'Acme\r\nLtd', Amount: '12,5', column_3: 'x', Name_2: 'dup' },
      { Name: 'Beta', Amount: '3', column_3: '', Name_2: 'b' },
    ]);
    expect(c.rowErrors).toEqual([]);
    expect(c.nextOffset).toBeNull();
  });

  test('a row with the wrong field count is a row error, neighbours unaffected', async () => {
    const csv = 'a,b,c\n1,2,3\n4,5\n6,7,8,9\n10,11,12\n';
    const { records, chunks } = await readAll(csv, { maxRows: 5000 });
    expect(records).toEqual([
      { a: '1', b: '2', c: '3' },
      { a: '10', b: '11', c: '12' },
    ]);
    expect(chunks[0]!.rowErrors).toEqual([
      { line: 3, reason: 'Expected 3 fields, found 2.' },
      { line: 4, reason: 'Expected 3 fields, found 4.' },
    ]);
  });

  test('chunks of 5000 resume exactly at nextOffset (no row lost or repeated across 12,345 rows)', async () => {
    // multi-byte text and CRLF: the byte offsets must count bytes, not characters
    const csv = ['id;label', ...Array.from({ length: 12_345 }, (_, i) => `${i};ü${i}€`)].join('\r\n') + '\r\n';
    const { chunks, records } = await readAll(csv, { maxRows: 5000 });
    expect(chunks.map((c) => c.records.length)).toEqual([5000, 5000, 2345]);
    expect(records.map((r) => r.id)).toEqual(Array.from({ length: 12_345 }, (_, i) => String(i)));
    expect(records[12_344]).toEqual({ id: '12344', label: 'ü12344€' });
    expect(chunks.slice(0, 2).every((c) => c.nextOffset !== null)).toBe(true);
    expect(chunks[2]!.nextOffset).toBeNull();
  });

  test('a file ending exactly on a chunk boundary (and trailing blank lines) yields no empty extra chunk', async () => {
    const { chunks } = await readAll('a\n1\n2\n3\n4\n\n\n', { maxRows: 2 });
    expect(chunks.map((c) => c.records.length)).toEqual([2, 2]);
    expect(chunks[1]!.nextOffset).toBeNull();
  });

  test('tab and pipe delimiters detected', () => {
    expect(detectDelimiter('a\tb\tc')).toBe('\t');
    expect(detectDelimiter('a|b|c,d')).toBe('|');
    expect(detectDelimiter('a;b;c')).toBe(';');
    expect(detectDelimiter('a,b,c')).toBe(',');
    expect(detectDelimiter('﻿"x;y";z;w')).toBe(';'); // BOM ignored, quoted delimiters not counted
    expect(detectDelimiter('single')).toBe(',');
  });

  test('headerless file uses column_1..n', async () => {
    const { records, chunks } = await readAll('1,two,3\n4,five,6\n', { delimiter: ',', hasHeader: false, maxRows: 5000 });
    expect(chunks[0]!.headers).toEqual(['column_1', 'column_2', 'column_3']);
    expect(records).toEqual([
      { column_1: '1', column_2: 'two', column_3: '3' },
      { column_1: '4', column_2: 'five', column_3: '6' },
    ]);
  });

  test('normalizeHeaders: trim, BOM, blank and duplicate names never collide', () => {
    expect(normalizeHeaders(['﻿ Name ', '', 'Name', 'Name', 'Name_2', ' '])).toEqual(['Name', 'column_2', 'Name_2', 'Name_3', 'Name_2_2', 'column_6']);
  });

  test('rows of only empty fields are skipped, and line numbers are absolute across chunks', async () => {
    const csv = 'a,b\n1,2\n,\n3\n4,5\n6\n';
    const { chunks, records } = await readAll(csv, { maxRows: 2 });
    expect(records).toEqual([
      { a: '1', b: '2' },
      { a: '4', b: '5' },
    ]);
    expect(chunks.flatMap((c) => c.rowErrors)).toEqual([
      { line: 4, reason: 'Expected 2 fields, found 1.' },
      { line: 6, reason: 'Expected 2 fields, found 1.' },
    ]);
  });

  test('a stray quote inside a field is one row error; the rows around it import', async () => {
    const { records, chunks } = await readAll('a,b\n1,2\nx"y,3\n4,5\n', { maxRows: 5000 });
    expect(records).toEqual([
      { a: '1', b: '2' },
      { a: '4', b: '5' },
    ]);
    expect(chunks[0]!.rowErrors).toHaveLength(1);
    expect(chunks[0]!.rowErrors[0]!.reason).toBe('A quote appears inside an unquoted field.');
    expect(chunks[0]!.fatal).toBeNull();
  });

  test('a quote that never closes ends the file with a fatal error and keeps the rows before it; the message never quotes the file', async () => {
    const secret = 'TOP-SECRET-CELL';
    const csv = `a,b\n1,2\n3,"${secret}\n5,6\n7,8\n`;
    const { chunks, records } = await readAll(csv, { maxRows: 5000 });
    expect(records).toEqual([{ a: '1', b: '2' }]);
    const last = chunks[chunks.length - 1]!;
    expect(last.nextOffset).toBeNull();
    expect(last.fatal).toMatch(/never closed/);
    expect(JSON.stringify(chunks.map((c) => [c.fatal, c.rowErrors]))).not.toContain(secret);
  });

  test('a parse fault after the chunk boundary is reported once, by the chunk that owns it', async () => {
    const csv = 'a,b\n1,2\n3,4\nx"y,5\n6,7\n';
    const { chunks } = await readAll(csv, { maxRows: 2 });
    expect(chunks.flatMap((c) => c.rowErrors)).toHaveLength(1);
    expect(chunks.flatMap((c) => c.records)).toHaveLength(3);
  });

  test('an empty file and a header-only file read as no records', async () => {
    expect((await readAll('', { delimiter: ',', maxRows: 5000 })).records).toEqual([]);
    const h = await readAll('a,b\n', { delimiter: ',', maxRows: 5000 });
    expect(h.records).toEqual([]);
    expect(h.chunks[0]!.headers).toEqual(['a', 'b']);
  });
  test('parse-error rows count toward the chunk limit: 100,000 bad lines yield at most maxRows errors and a resumable offset', async () => {
    const bad = 'x"y,1\n'.repeat(100_000);
    const buf = Buffer.from(`a,b\n${bad}1,2\n`);
    const first = await chunkOf(buf, 0, { headers: null, delimiter: ',', maxRows: 5 });
    // headers come from the first chunk; the following chunks are all bad lines, five at a time, then the good row
    let c = first;
    let offset = c.nextOffset;
    const errors = [...c.rowErrors];
    expect(errors.length).toBeLessThanOrEqual(5);
    const offsets = [0];
    let rounds = 0;
    while (offset !== null && rounds < 200) {
      offsets.push(offset);
      const prevLine: number = c.nextLine;
      c = await chunkOf(buf, offset, { headers: first.headers, delimiter: ',', maxRows: 5, startLine: prevLine });
      expect(c.rowErrors.length + c.records.length).toBeLessThanOrEqual(5);
      errors.push(...c.rowErrors);
      if (c.rowErrors.length > 0) expect(c.nextLine).toBe(c.rowErrors[c.rowErrors.length - 1]!.line); // lines consumed so far
      offset = c.nextOffset;
      rounds += 1;
    }
    expect(first.nextOffset).not.toBeNull();
    expect(offsets.every((o, i) => i === 0 || o > offsets[i - 1]!)).toBe(true); // strictly increasing
    const lines = errors.map((e) => e.line);
    expect(lines).toEqual(Array.from({ length: lines.length }, (_, i) => i + 2)); // consecutive, none twice, none lost
    expect(lines.length).toBeGreaterThan(5);
  }, 60_000);

  test('a run of bad lines reads no further than a chunk needs (the stored errors are capped)', async () => {
    const buf = Buffer.from('x"y,1\n'.repeat(20_000) + '1,2\n');
    const c = await chunkOf(buf, 0, { headers: ['a', 'b'], delimiter: ',', hasHeader: false, maxRows: 5, startLine: 1 });
    expect(c.rowErrors).toHaveLength(5);
    expect(c.nextOffset).not.toBeNull();
    expect(c.nextOffset).toBeLessThan(buf.length / 10); // it stopped long before the end: a measure of the bytes read, not of the clock
  }, 60_000);

  test('a fault beyond an unrecoverable fault is not counted; a fatal fault past the chunk waits for its chunk', async () => {
    const csv = 'a,b\n1,2\n3,"never\n5,6\n';
    const { chunks } = await readAll(csv, { maxRows: 5000 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.fatal).toMatch(/never closed/);
    expect(chunks[0]!.rowErrors).toHaveLength(1); // the unclosed quote only
    // a fatal fault the chunk never reaches is not reported by that chunk
    const late = await readAll('a,b\n1,2\n3,4\n5,"never\n', { maxRows: 2 });
    expect(late.chunks[0]!.fatal).toBeNull();
    expect(late.chunks[0]!.nextOffset).not.toBeNull();
    expect(late.chunks[late.chunks.length - 1]!.fatal).toMatch(/never closed/);
    expect(late.records).toEqual([{ a: '1', b: '2' }, { a: '3', b: '4' }]);
  });

  test('records carry their file line', async () => {
    const { chunks } = await readAll('a,b\n1,2\n\n3,4\n', { maxRows: 5000 });
    expect(chunks[0]!.lines).toEqual([2, 4]);
  });

  test('columns named __proto__ and constructor keep their data', async () => {
    const { records } = await readAll('__proto__,constructor,x\np,c,1\n', { maxRows: 5000 });
    expect(Object.keys(records[0]!)).toEqual(['__proto__', 'constructor', 'x']);
    expect(Object.getOwnPropertyDescriptor(records[0]!, '__proto__')?.value).toBe('p');
    expect(Object.getPrototypeOf(records[0]!)).toBeNull();
    expect(JSON.parse(JSON.stringify(records[0]))).toBeDefined();
  });

  test('chunking never changes what is read: seeded random files, maxRows 1/2/3/7, odd and large pieces', async () => {
    let seed = 12345;
    const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    const readWhole = async (buf: Buffer, maxRows: number, piece: number, hasHeader: boolean, budgets: Partial<ReadCsvChunkOptions> = {}) => {
      let offset = 0;
      let headers: string[] | null = null;
      let startLine = 0;
      const recs: unknown[] = [];
      const errs: { line: number; reason: string }[] = [];
      let fatal: string | null = null;
      for (let n = 0; ; n++) {
        const c = await readCsvChunk(Readable.from(piecesOf(buf.subarray(offset), piece)), { offset, headers, delimiter: ',', hasHeader, maxRows, startLine, ...budgets });
        if (!c.fatal) expect(c.records.length + c.rowErrors.length).toBeLessThanOrEqual(maxRows); // the row that ends the file is the one extra
        c.records.forEach((r, i) => recs.push([c.lines[i], { ...r }]));
        errs.push(...c.rowErrors);
        if (c.fatal) fatal = c.fatal;
        headers = c.headers;
        startLine = c.nextLine;
        if (c.nextOffset === null) break;
        if (c.nextOffset <= offset || n > 5000) throw new Error(`no progress: ${JSON.stringify({ maxRows, piece, offset, next: c.nextOffset, file: buf.toString() })}`);
        offset = c.nextOffset;
      }
      return { recs, errs, fatal };
    };
    for (let t = 0; t < 40; t++) {
      const nl = rnd() < 0.5 ? '\n' : '\r\n';
      const hasHeader = rnd() < 0.8;
      let text = (rnd() < 0.4 ? '\uFEFF' : '') + (hasHeader ? 'a,b' + nl : '');
      const n = 1 + Math.floor(rnd() * 14);
      for (let i = 0; i < n; i++) {
        const r = rnd();
        if (r < 0.2) text += `x"y,${i}${nl}`;
        else if (r < 0.3) text += nl;
        else if (r < 0.38) text += `é€${i},1,2${nl}`;
        else if (r < 0.46) text += `"q${nl}${i}",ü${i}${nl}`;
        else if (r < 0.56) text += `x"y,"z${nl}${i}"${nl}`; // a bad record spanning two lines
        else if (r < 0.62) text += `a"b,c"d,${i}${nl}`; // quotes in the middle of two fields
        else if (r < 0.68) text += `l\ro${i},${i}${nl}`; // a lone CR inside a field
        else if (r < 0.72) text += `${pick(['"x" ,1', '"y"\rz,2', '"w"q,3'])}${nl}`; // text after a closing quote
        else if (r < 0.75) text += `b\u0000d,${i}${nl}`; // a NUL
        else text += `é€${i},ü${i}${nl}`;
      }
      if (rnd() < 0.3) text = text.slice(0, -nl.length);
      if (rnd() < 0.2) text += 'x"y,9'; // a bad line at EOF with no newline
      const buf = Buffer.from(text);
      const whole = await readWhole(buf, 100_000, 1 << 20, hasHeader);
      const piece = [7, 1, 13, 16384][t % 4]!;
      const budgetSets: Partial<ReadCsvChunkOptions>[] = [{ maxChunkBytes: 1 }, { maxChunkBytes: 2 }, { maxChunkBytes: 5 }, { maxChunkBytes: 23 }, { blankScanLines: 1 }, { blankScanLines: 2 }, { blankScanLines: 3 }, { blankScanBytes: 2 }, { emptyScanBudget: 1 }];
      for (const budgets of budgetSets) {
        for (const maxRows of [1, 3]) {
          const got = await readWhole(buf, maxRows, piece, hasHeader, budgets);
          if (JSON.stringify(got) !== JSON.stringify(whole)) throw new Error(`mismatch at ${JSON.stringify(budgets)}, maxRows ${maxRows}, piece ${piece}, header ${hasHeader}: ${JSON.stringify(text)}\n${JSON.stringify(whole)}\n${JSON.stringify(got)}`);
        }
      }
      for (const maxRows of [1, 2, 3, 7]) {
        const got = await readWhole(buf, maxRows, piece, hasHeader);
        if (JSON.stringify(got) !== JSON.stringify(whole)) throw new Error(`mismatch at maxRows ${maxRows}, piece ${piece}, header ${hasHeader}: ${JSON.stringify(text)}\n${JSON.stringify(whole)}\n${JSON.stringify(got)}`);
      }
    }
  }, 60_000);

  test('a bad record that spans lines is one error and is never reported twice (maxRows 1)', async () => {
    const { chunks } = await readAll('a,b\nx"y,"z\nw"\nok,1\n', { maxRows: 1 });
    expect(chunks.flatMap((c) => c.rowErrors)).toHaveLength(1);
    expect(chunks.flatMap((c) => c.records)).toEqual([{ a: 'ok', b: '1' }]);
  });

  test('a long run of all-empty records is read in bounded chunks, in constant memory', async () => {
    let fed = 0;
    let piecesSeen = 0;
    const piece = Buffer.from(',,,\n'.repeat(16384));
    const TOTAL = 50 * 1024 * 1024;
    function* gen(): Generator<Buffer> {
      for (let n = 0; n < TOTAL; n += piece.length) {
        piecesSeen += 1;
        fed += piece.length;
        yield piece;
      }
    }
    const heapBefore = process.memoryUsage().heapUsed;
    const c = await readCsvChunk(Readable.from(gen()), { offset: 0, headers: ['a', 'b', 'c', 'd'], hasHeader: false, delimiter: ',', maxRows: 5000, startLine: 0 });
    expect(c.records).toEqual([]);
    expect(c.nextOffset).not.toBeNull(); // the chunk stopped on its scan budget, the next one carries on
    expect(c.nextOffset).toBeGreaterThan(0);
    expect(fed).toBeLessThan(TOTAL / 10); // it did not read the file to its end
    expect(piecesSeen).toBeLessThan(200);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(64 * 1024 * 1024);
  }, 60_000);

  test('a chunk that ends on a bad line resumes after it: no repeat, true line numbers (CRLF, multibyte)', async () => {
    const { chunks, records } = await readAll('a,b\r\nx"y,0\r\nx"y,1\r\né€2,ü2', { maxRows: 2 });
    expect(chunks.flatMap((c) => c.rowErrors.map((e) => e.line))).toEqual([2, 3]);
    expect(records).toEqual([{ a: 'é€2', b: 'ü2' }]);
    expect(chunks.flatMap((c) => c.lines)).toEqual([4]);
  });

  const one = async (csv: string, o: { hasHeader?: boolean; maxRows?: number } = {}): Promise<CsvChunk> =>
    readCsvChunk(Readable.from([Buffer.from(csv)]), { offset: 0, headers: null, delimiter: ',', hasHeader: o.hasHeader ?? false, maxRows: o.maxRows ?? 5000 });
  const cells = (c: CsvChunk): string[][] => c.records.map((r) => Object.values(r) as string[]);

  test('hand-written cases: escaped and delimited quotes, trailing delimiter, lone delimiter, padding', async () => {
    expect(cells(await one('"a""b",x\n'))).toEqual([['a"b', 'x']]);
    expect(cells(await one('"a,b",x\n'))).toEqual([['a,b', 'x']]);
    expect(cells(await one('a,\nb,c\n'))).toEqual([['a', ''], ['b', 'c']]); // a trailing delimiter is an empty field
    const comma = await one(',\nx,y\n'); // two empty fields: an empty row, which never fixes the column count
    expect(cells(comma)).toEqual([['x', 'y']]);
    expect(Object.keys(comma.records[0]!)).toEqual(['column_1', 'column_2']);
    // a quote after padding is a stray quote: one row error
    const padded = await one('h1,h2\n "x",1\nok,2\n', { hasHeader: true });
    expect(padded.rowErrors).toEqual([{ line: 2, reason: expect.stringMatching(/quote appears/) }]);
    expect(cells(padded)).toEqual([['ok', '2']]);
  });

  test('a closing quote followed by text rejects that row only (the file goes on), also at a line end', async () => {
    const c = await one('ok,1\n"x" ,1\n"y"\rz,2\n"w"q\nnext,3\nlast,4');
    expect(c.fatal).toBeNull();
    expect(cells(c)).toEqual([['ok', '1'], ['next', '3'], ['last', '4']]);
    expect(c.rowErrors.map((e) => e.line)).toEqual([2, 3, 4]);
    expect(c.rowErrors[0]!.reason).toMatch(/followed by text/);
  });

  test('a NUL byte rejects its row (UTF-16 input fails its first row, never imports garbage)', async () => {
    const c = await one('a,b\nok,1\nb\u0000d,2\nfine,3\n', { hasHeader: true });
    expect(cells(c)).toEqual([['ok', '1'], ['fine', '3']]);
    expect(c.rowErrors).toEqual([{ line: 3, reason: 'A field contains a NUL character.' }]);
    const utf16 = await readCsvChunk(Readable.from([Buffer.from('a,b\n1,2\n', 'utf16le')]), { offset: 0, headers: null, delimiter: ',', hasHeader: true, maxRows: 10 });
    expect(utf16.records).toEqual([]);
    expect(utf16.fatal).toMatch(/first row could not be read/);
  });

  test('a chunk ends at its byte budget: 40 records of about 1 MB span several chunks, each with a nextOffset', async () => {
    const field = 'x'.repeat(900_000);
    const buf = Buffer.from(Array.from({ length: 40 }, (_, i) => `${i},${field}\n`).join(''));
    const first = await readCsvChunk(Readable.from(piecesOf(buf, 65536)), { offset: 0, headers: ['a', 'b'], delimiter: ',', hasHeader: false, maxRows: 5000 });
    expect(first.records.length).toBeGreaterThan(5);
    expect(first.records.length).toBeLessThanOrEqual(19);
    expect(first.nextOffset).not.toBeNull();
    const small = await readCsvChunk(Readable.from(piecesOf(buf, 65536)), { offset: 0, headers: ['a', 'b'], delimiter: ',', hasHeader: false, maxRows: 5000, maxChunkBytes: 2_000_000 });
    expect(small.records).toHaveLength(3);
    expect(small.nextOffset).toBe(3 * (900_000 + 3));
  });

  test('a record with hundreds of thousands of fields is refused, not held in memory', async () => {
    const c = await one(`a,b\n${','.repeat(500_000)}\nok,1\n`, { hasHeader: true });
    expect(c.fatal).toMatch(new RegExp(`more than ${MAX_FIELDS} fields`));
    expect(c.records).toEqual([]);
    expect(c.nextOffset).toBeNull();
  });

  test('a run of blank lines is read in bounded chunks', async () => {
    let fed = 0;
    const piece = Buffer.from('\r\n'.repeat(32768));
    function* gen(): Generator<Buffer> {
      for (let n = 0; n < 200 * 1024 * 1024; n += piece.length) {
        fed += piece.length;
        yield piece;
      }
    }
    const c = await readCsvChunk(Readable.from(gen()), { offset: 0, headers: ['a'], delimiter: ',', hasHeader: false, maxRows: 5000 });
    expect(c.nextOffset).toBeGreaterThan(0);
    expect(fed).toBeLessThan(10 * 1024 * 1024); // bounded by bytes read, which is what a time bound stood in for
  });

  test('an all-empty first row of a headerless file does not fix the column count', async () => {
    const c = await one(',,\nx,y\n');
    expect(Object.keys(c.records[0]!)).toEqual(['column_1', 'column_2']);
  });

  test('records match csv-parse on well-formed files (seeded differential)', async () => {
    let seed = 987;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const cellOf = (): string => {
      const raw = pick(['plain', 'é€ü', 'with,comma', 'with "quote"', 'two\nlines', 'crlf\r\ninside', '', ' padded ', 'a;b', 'x\ty']);
      const needs = /[",\n\r]/.test(raw) ? true : rnd() < 0.3;
      return needs ? `"${raw.replace(/"/g, '""')}"` : raw;
    };
    for (let t = 0; t < 120; t++) {
      const nl = rnd() < 0.5 ? '\n' : '\r\n';
      const width = 1 + Math.floor(rnd() * 4);
      const rows: string[] = [];
      const count = 1 + Math.floor(rnd() * 25);
      for (let r = 0; r < count; r++) {
        if (rnd() < 0.1) rows.push(''); // blank line
        else rows.push(Array.from({ length: width }, cellOf).join(','));
      }
      const text = (rnd() < 0.3 ? '\uFEFF' : '') + rows.join(nl) + (rnd() < 0.8 ? nl : '');
      const expected = (parseSync(text, { bom: true, skip_empty_lines: true, relax_column_count: true, record_delimiter: ['\r\n', '\n'] }) as string[][]).filter((r) => !r.every((f) => f === ''));
      const got = await one(text);
      expect(got.rowErrors).toEqual([]);
      expect(cells(got)).toEqual(expected);
    }
  });

  test('a budget stop before any record leaves the headers null, so the next chunk still finds its header row', async () => {
    const withHeader = Buffer.from('\n\n\n\na,b\n1,2\n');
    const stop = await readCsvChunk(Readable.from([withHeader]), { offset: 0, headers: null, delimiter: ',', hasHeader: true, maxRows: 10, blankScanLines: 2 });
    expect(stop.headers).toBeNull();
    expect(stop.nextOffset).toBe(2);
    const next = await readCsvChunk(Readable.from([withHeader.subarray(stop.nextOffset!)]), { offset: stop.nextOffset!, headers: stop.headers, delimiter: ',', hasHeader: true, maxRows: 10, startLine: stop.nextLine });
    expect(next.headers).toEqual(['a', 'b']);
    expect(next.records).toEqual([{ a: '1', b: '2' }]);

    const headerless = Buffer.from(',,\n,,\n,,\nx,y\n');
    const stop2 = await readCsvChunk(Readable.from([headerless]), { offset: 0, headers: null, delimiter: ',', hasHeader: false, maxRows: 10, emptyScanBudget: 2 });
    expect(stop2.headers).toBeNull();
    expect(stop2.nextOffset).not.toBeNull();
    const next2 = await readCsvChunk(Readable.from([headerless.subarray(stop2.nextOffset!)]), { offset: stop2.nextOffset!, headers: stop2.headers, delimiter: ',', hasHeader: false, maxRows: 10, startLine: stop2.nextLine });
    expect(next2.records).toEqual([{ column_1: 'x', column_2: 'y' }]);
  });

  test('a bad row that hides a quoted newline is one error (the quoted field still closes), and the next row imports', async () => {
    // after the bad closing quote the row is still tokenised, so `"a\nb"` is a quoted field and the row ends after it (a
    // reader that ended the row at the first LF would report a second error for `b"`: acceptable, but it does not happen).
    const c = await one('h1,h2\n"x" ,"a\nb"\nok,1\n', { hasHeader: true });
    expect(c.fatal).toBeNull();
    expect(cells(c)).toEqual([['ok', '1']]);
    expect(c.rowErrors).toHaveLength(1);
  });
});
