import type { Readable } from 'node:stream';

/**
 * Track E Task 12: the streaming CSV reader behind `inflow.csv_chunk`. It reads ONE chunk of records from a byte
 * offset, so an import of any size never holds more than a chunk in memory, and tells the caller the byte offset
 * the next chunk starts at.
 *
 * Real-world files (Review Focus #4): a UTF-8 BOM, CRLF or LF, quoted newlines, `;`/tab/`|` delimiters, blank or
 * duplicate headers and trailing empty lines all import without shifting columns. A record whose field count differs
 * from the header count is a row error (never padded or truncated), and so is a record with a stray quote. Messages
 * are built here from the fault's kind only: they never quote the file's content, so they are safe to store and log.
 */

export type CsvDelimiter = ',' | ';' | '\t' | '|';

interface CsvRowError {
  /** The file line the record STARTS on (1-based, absolute; only line feeds count, so a quoted CRLF is one line). */
  line: number;
  reason: string;
}

export interface CsvChunk {
  records: Record<string, string>[];
  /** `lines[i]` is the file line (1-based, absolute) `records[i]` starts on, for error references. */
  lines: number[];
  rowErrors: CsvRowError[];
  /** The byte offset the next chunk starts at, or null when the file is read to its end. */
  nextOffset: number | null;
  /** The column names, or null when none were fixed yet (a chunk that stopped on a budget before any record). */
  headers: string[] | null;
  /** The line count consumed so far (pass as `startLine` with `nextOffset`). */
  nextLine: number;
  /**
   * Set when the rest of the file cannot be parsed reliably (a quote that never closes, a record over `MAX_RECORD_BYTES`):
   * `nextOffset` is null, the records before the fault are in `records`, and the run should fail with this text.
   */
  fatal: string | null;
}

export interface ReadCsvChunkOptions {
  /** Byte offset of `stream` in the file (0, or the previous chunk's `nextOffset`). */
  offset: number;
  /** The normalised headers (from the first chunk); null at offset 0. */
  headers: string[] | null;
  delimiter: string;
  hasHeader: boolean;
  /** Data records per chunk (`INFLOW_LIMITS.csvChunkRows`, 5000). */
  maxRows: number;
  /** Lines consumed before `offset` (default 0), so row errors carry absolute line numbers. */
  startLine?: number;
  /** A chunk ends once it has consumed this many bytes (default `MAX_CHUNK_BYTES`), however few rows that is. */
  maxChunkBytes?: number;
  /** Budgets that end a chunk early (default `BLANK_SCAN_LINES`, `BLANK_SCAN_BYTES`, `EMPTY_SCAN_BUDGET`); tunable for tests. */
  blankScanLines?: number;
  blankScanBytes?: number;
  emptyScanBudget?: number;
}

/** Default cap on the bytes one chunk consumes: 5,000 rows of up to 1 MiB each must not be held in memory at once. */
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
/** A record with more fields than this ends the file (`fatal`): nothing real has that many columns. */
export const MAX_FIELDS = 20_000;
/** A chunk stops after this many blank lines or this many bytes of them, so a file of nothing but line ends is not one long job. */
const BLANK_SCAN_LINES = 100_000;
const BLANK_SCAN_BYTES = 32 * 1024 * 1024;

/** A record may not exceed this: a quote left open would otherwise swallow the rest of the file into one field. */
const MAX_RECORD_BYTES = 1024 * 1024;

/** Trim, strip a BOM, blank → `column_<n>` (1-based position), duplicates → `name_2`, `name_3` (H reuses this for Sheets). */
export function normalizeHeaders(raw: string[]): string[] {
  const used = new Set<string>();
  const seen = new Map<string, number>();
  return raw.map((h, i) => {
    let base = h.replace(/^﻿/, '').trim();
    if (base === '') base = `column_${i + 1}`;
    let name = base;
    let n = seen.get(base) ?? 1;
    while (used.has(name)) {
      n += 1;
      name = `${base}_${n}`;
    }
    seen.set(base, n);
    used.add(name);
    return name;
  });
}

/** The delimiter that splits `firstLine` into most fields outside quotes; `,` on a tie or when none occurs. */
export function detectDelimiter(firstLine: string): CsvDelimiter {
  const line = firstLine.replace(/^﻿/, '');
  const counts: Record<CsvDelimiter, number> = { ',': 0, ';': 0, '\t': 0, '|': 0 };
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch in counts) counts[ch as CsvDelimiter] += 1;
  }
  let best: CsvDelimiter = ',';
  for (const d of [';', '\t', '|'] as const) if (counts[d] > counts[best]) best = d;
  return best;
}

type FaultCode = 'INVALID_OPENING_QUOTE' | 'CSV_INVALID_CLOSING_QUOTE' | 'CSV_QUOTE_NOT_CLOSED' | 'CSV_MAX_RECORD_SIZE' | 'CSV_TOO_MANY_FIELDS' | 'CSV_NUL';

/** Faults that reject one row; every other fault ends the file. */
const ROW_FAULTS = new Set<FaultCode>(['INVALID_OPENING_QUOTE', 'CSV_INVALID_CLOSING_QUOTE', 'CSV_NUL']);

/** Human text per fault; never the file's content. */
function reasonOf(code: FaultCode): string {
  switch (code) {
    case 'INVALID_OPENING_QUOTE':
      return 'A quote appears inside an unquoted field.';
    case 'CSV_INVALID_CLOSING_QUOTE':
      return 'A quoted field is followed by text before the next delimiter.';
    case 'CSV_QUOTE_NOT_CLOSED':
      return 'A quoted field is never closed.';
    case 'CSV_MAX_RECORD_SIZE':
      return 'A record is larger than 1 MiB (probably an unclosed quote).';
    case 'CSV_TOO_MANY_FIELDS':
      return `A record has more than ${MAX_FIELDS} fields.`;
    case 'CSV_NUL':
      return 'A field contains a NUL character.';
  }
}

/** A chunk stops after this many all-empty records, so a file of nothing but `,,,` is not read to its end in one chunk. */
const EMPTY_SCAN_BUDGET = 100_000;

const QUOTE = 0x22;
const LF = 0x0a;
const CR = 0x0d;
const BOM = [0xef, 0xbb, 0xbf];

/**
 * Reads up to `maxRows` data records from `stream` (which starts at byte `offset` of the file). At offset 0 the first
 * record is the header row (`hasHeader`) or defines `column_1..n` (no header). Records are objects keyed by the
 * normalised headers. A row is a data record or a row the reader rejects (a stray quote, a wrong field count): both
 * count toward `maxRows`. `nextOffset` is `offset + bytes consumed` through the last row of the chunk, and null when
 * the file ends there (a look-ahead of one row decides, so a file ending exactly on a chunk boundary yields no empty
 * chunk). Blank lines and rows whose fields are all empty are skipped. The stream is destroyed once the chunk is read.
 *
 * The reader is its own tokenizer (RFC 4180 with `\n` and `\r\n` line ends, a quote opens a field only at its start,
 * `""` escapes a quote; a lone `\r` is data), so every position it reports is exact and it holds one record at most.
 * Row errors (the row is skipped, its neighbours import): a stray quote inside an unquoted field, a closing quote
 * followed by other text (the row ends at its next line feed), a NUL character (Postgres cannot store one; UTF-16 input
 * therefore fails its first row). Fatal (the file ends there): a quote that never closes, a record over
 * `MAX_RECORD_BYTES` or with over `MAX_FIELDS` fields. Invalid UTF-8 becomes U+FFFD. Line numbers are the line a record
 * starts on (only line feeds count). A chunk also ends after `maxChunkBytes` or a long run of blank lines, with a
 * `nextOffset`, so no chunk is unbounded in memory or time.
 */
export async function readCsvChunk(stream: Readable, opts: ReadCsvChunkOptions): Promise<CsvChunk> {
  const DELIM = opts.delimiter.charCodeAt(0);
  const maxChunkBytes = opts.maxChunkBytes ?? MAX_CHUNK_BYTES;
  const blankScanLines = opts.blankScanLines ?? BLANK_SCAN_LINES;
  const blankScanBytes = opts.blankScanBytes ?? BLANK_SCAN_BYTES;
  const emptyScanBudget = opts.emptyScanBudget ?? EMPTY_SCAN_BUDGET;
  const startLine = opts.startLine ?? 0;
  let headers = opts.headers;
  const records: Record<string, string>[] = [];
  const lines: number[] = [];
  const rowErrors: CsvRowError[] = [];
  let taken = 0; // rows of this chunk: data records and rejected rows
  let fatal: string | null = null;
  let more = false;
  let done = false;
  let emptyScanned = 0;
  let sawRecord = false;
  // where the chunk ends: just past the terminator of its last row (bytes relative to `offset`, lines consumed)
  let usedBytes = 0;
  let usedLines = 0;

  // scanner state
  let pos = 0; // bytes read so far (relative to `offset`)
  let lineNo = 0; // line feeds read so far
  let st = 0; // 0 at a field start, 1 in an unquoted field, 2 in a quoted field, 3 just after a quote inside a quoted field
  let pendingCr = false;
  let fields: string[] = [];
  const fbuf = Buffer.allocUnsafe(MAX_RECORD_BYTES + 8);
  let flen = 0;
  let recBytes = 0;
  let recStarted = false;
  let recBad: FaultCode | null = null;
  let recNul = false;
  let recStartLine = 0;
  let blankLines = 0;
  let blankFrom = 0;

  const full = (): boolean => taken >= opts.maxRows;
  const use = (bytes: number, line: number): void => {
    usedBytes = bytes;
    usedLines = line;
    if (bytes >= maxChunkBytes) {
      more = true; // a full chunk by size: the next one carries on (possibly with nothing left)
      done = true;
    }
  };

  /** A row the chunk reaches: `code` set for a rejected row, null for a record. `line` is where it ends. */
  const row = (rec: string[] | null, code: FaultCode | null, startAt: number, endLine: number, endPos: number): void => {
    if (code !== null) {
      const unrecoverable = !ROW_FAULTS.has(code);
      const headerRow = opts.headers === null && !sawRecord;
      if (full() && !headerRow) {
        more = true; // the file goes on after this chunk: the next one meets this row
        done = true;
        return;
      }
      const line = startLine + startAt;
      rowErrors.push({ line, reason: reasonOf(code) });
      if (unrecoverable || headerRow) {
        fatal = `${headerRow ? 'The first row could not be read.' : reasonOf(code)} Line ${line} and the rest of the file were not imported.`;
        done = true;
        return;
      }
      taken += 1;
      use(endPos, endLine);
      return;
    }
    sawRecord = true;
    const record = rec!;
    if (headers === null && !opts.hasHeader && record.every((f) => f === '')) {
      use(endPos, endLine); // an empty first row of a headerless file must not fix the column count
      if (++emptyScanned >= emptyScanBudget) {
        more = true;
        done = true;
      }
      return;
    }
    if (headers === null) {
      // offset 0: the header row, or (no header) the first data record fixes the column names
      headers = normalizeHeaders(opts.hasHeader ? record : record.map(() => ''));
      use(endPos, endLine);
      if (opts.hasHeader) return;
    }
    if (record.every((f) => f === '')) {
      if (!full()) use(endPos, endLine);
      if (++emptyScanned >= emptyScanBudget) {
        more = true; // enough read: the next chunk carries on
        done = true;
      }
      return;
    }
    if (full()) {
      more = true; // look-ahead: the file goes on after this chunk
      done = true;
      return;
    }
    use(endPos, endLine);
    taken += 1;
    if (record.length !== headers.length) {
      rowErrors.push({ line: startLine + startAt, reason: `Expected ${headers.length} fields, found ${record.length}.` });
      return;
    }
    // no prototype: a column named `__proto__` or `constructor` is just a key
    const obj: Record<string, string> = Object.create(null) as Record<string, string>;
    for (let i = 0; i < headers.length; i++) obj[headers[i]!] = record[i]!;
    records.push(obj);
    lines.push(startLine + startAt);
  };

  const endField = (): void => {
    fields.push(fbuf.toString('utf8', 0, flen));
    flen = 0;
  };
  const tooMany = (): boolean => fields.length >= MAX_FIELDS;
  const resetRecord = (): void => {
    fields = [];
    flen = 0;
    st = 0;
    recBytes = 0;
    recStarted = false;
    recBad = null;
    recNul = false;
  };
  /** A line feed ends the record (blank lines are nothing). */
  const endRecord = (): void => {
    if (!recStarted) {
      recBytes = 0; // a blank line
      if (blankLines === 0) blankFrom = pos - 1;
      if (!full()) use(pos, lineNo);
      if (++blankLines >= blankScanLines || pos - blankFrom >= blankScanBytes) {
        use(pos, lineNo);
        more = true;
        done = true;
      }
      return;
    }
    blankLines = 0;
    endField();
    const rec = fields;
    row(rec, recBad ?? (recNul ? 'CSV_NUL' : null), recStartLine, lineNo, pos);
    resetRecord();
  };
  const fault = (code: FaultCode): void => {
    row(null, code, recStartLine, lineNo + 1, pos);
    resetRecord();
  };
  const start = (): void => {
    if (!recStarted) {
      recStarted = true;
      recStartLine = lineNo + 1;
    }
  };

  const scan = (b: Buffer, from: number): void => {
    for (let i = from; i < b.length && !done; i++) {
      const c = b[i]!;
      // `pos` is the index just past this byte once it is handled
      if (pendingCr) {
        pendingCr = false;
        if (c === LF) {
          pos += 1;
          lineNo += 1;
          endRecord();
          continue;
        }
        if (st === 3) recBad ??= 'CSV_INVALID_CLOSING_QUOTE';
        start();
        fbuf[flen++] = CR;
        st = 1;
      }
      pos += 1;
      if (++recBytes > MAX_RECORD_BYTES) {
        start();
        fault('CSV_MAX_RECORD_SIZE');
        return;
      }
      if (c === LF) lineNo += 1;
      else if (c === 0) recNul = true;
      switch (st) {
        case 0:
          if (c === QUOTE) {
            start();
            st = 2;
          } else if (c === DELIM) {
            start();
            endField();
            if (tooMany()) {
              fault('CSV_TOO_MANY_FIELDS');
              return;
            }
          } else if (c === LF) {
            recBytes = 0;
            endRecord();
          } else if (c === CR) {
            pendingCr = true;
          } else {
            start();
            fbuf[flen++] = c;
            st = 1;
          }
          break;
        case 1:
          if (c === DELIM) {
            endField();
            st = 0;
            if (tooMany()) {
              fault('CSV_TOO_MANY_FIELDS');
              return;
            }
          } else if (c === LF) {
            endRecord();
          } else if (c === CR) {
            pendingCr = true;
          } else {
            if (c === QUOTE) recBad ??= 'INVALID_OPENING_QUOTE';
            fbuf[flen++] = c;
          }
          break;
        case 2:
          if (c === QUOTE) st = 3;
          else fbuf[flen++] = c;
          break;
        default: // 3
          if (c === QUOTE) {
            fbuf[flen++] = QUOTE;
            st = 2;
          } else if (c === DELIM) {
            endField();
            st = 0;
            if (tooMany()) {
              fault('CSV_TOO_MANY_FIELDS');
              return;
            }
          } else if (c === LF) {
            endRecord();
          } else if (c === CR) {
            pendingCr = true;
          } else {
            // text after a closing quote: this row is rejected, and it ends where it would have (the next line feed)
            recBad ??= 'CSV_INVALID_CLOSING_QUOTE';
            fbuf[flen++] = c;
            st = 1;
          }
      }
    }
  };

  try {
    // the first bytes are gathered so a BOM split across pieces is still seen
    let head: Buffer[] = [];
    let headLen = 0;
    let first = true;
    const feed = (b: Buffer): void => {
      if (first) {
        first = false;
        if (opts.offset === 0 && b.length >= 3 && b[0] === BOM[0] && b[1] === BOM[1] && b[2] === BOM[2]) {
          pos = 3;
          scan(b, 3);
          return;
        }
      }
      scan(b, 0);
    };
    for await (const piece of stream as AsyncIterable<Buffer | string>) {
      const b = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
      if (first && headLen < 3) {
        head.push(b);
        headLen += b.length;
        if (headLen < 3) continue;
        const all = Buffer.concat(head);
        head = [];
        feed(all);
      } else {
        feed(b);
      }
      if (done) break;
    }
    if (!done && first && headLen > 0) feed(Buffer.concat(head)); // a file shorter than a BOM
    if (!done) {
      // the end of the stream
      if (pendingCr) {
        pendingCr = false;
        if (st === 3) recBad ??= 'CSV_INVALID_CLOSING_QUOTE';
        start();
        fbuf[flen++] = CR;
      }
      if (!done && st === 2) fault('CSV_QUOTE_NOT_CLOSED');
      else if (!done && recStarted) {
        endField();
        const rec = fields;
        row(rec, recBad ?? (recNul ? 'CSV_NUL' : null), recStartLine, lineNo + 1, pos);
        resetRecord();
      }
    }
  } finally {
    stream.destroy();
  }

  rowErrors.sort((x, y) => x.line - y.line);
  return {
    records,
    lines,
    rowErrors,
    nextOffset: fatal === null && more ? opts.offset + usedBytes : null,
    headers,
    nextLine: startLine + usedLines,
    fatal,
  };
}
