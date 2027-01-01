import { type CellValue, type ColumnDTO, type FormatContext } from '@wb/types';
import { behaviourOf, type CompareFamily } from './column-behaviour';

// CSV cells and lines (track-b-query.md Task 11). Pure: no Nest, no I/O.
//
// Encoding: each cell's text comes from the column type's descriptor (`csv.encode`, raw text: dates ISO, checkbox
// true/false, multi_select `a; b`, link title, member name, file names). This module adds the two things the
// descriptor leaves to B: the formula-injection guard (`csvCell`) and RFC 4180 quoting (`csvLine`).
//
// Formula-injection guard (Review Focus 5): a text-like cell starting with `=`, `+`, `-`, `@`, TAB or CR is prefixed
// with `'` so a spreadsheet shows it as text instead of evaluating it. The guard is decided by the descriptor's
// storage family, never by the type name: cells of a numeric, boolean, date or timestamp family hold real values
// (`-5` is a number, not a formula), so they are left alone as long as the text really is a plain number (a registered
// type of a value family whose encoder returns anything else is guarded like text); every other family (text, arrays,
// uuid-backed member and link cells rendered as names/titles, files rendered as names) is free user text and is
// guarded. Consequence: a text cell "-5" IS exported as "'-5" (the price of not trusting a spreadsheet's number
// sniffing). Beyond the plan's list the guard also covers LF, leading whitespace before a trigger (spreadsheets that
// trim cells on import) and the fullwidth forms ＝ ＋ － ＠ (IME input some spreadsheets read as operators). The file
// has no BOM (plan: BOM-free UTF-8).

type Family = CompareFamily;

/** Families whose cells are typed values rendered by the descriptor (numbers, booleans, ISO dates): not guarded while the text is a plain value. */
const VALUE_FAMILIES: ReadonlySet<Family> = new Set(['numeric', 'boolean', 'date', 'timestamptz']);

const FORMULA_TRIGGER = /^[\s\u3000]*[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/u;

/** A plain decimal number as `String(n)` renders it: the only value-family text left unguarded. */
const PLAIN_NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

/** Free text (header labels, ids) with the guard applied. */
export function csvText(text: string): string {
  return FORMULA_TRIGGER.test(text) ? `'${text}` : text;
}

/**
 * One cell's text, guarded but not yet quoted (`csvLine` quotes). Null and empty are ''. Per-type text comes from
 * `behaviourOf(column).csv.encode`.
 */
export function csvCell(column: ColumnDTO, value: CellValue, ctx?: FormatContext): string {
  const d = behaviourOf(column);
  const text = d.csv.encode(column, value, ctx);
  if (VALUE_FAMILIES.has(d.storage.compare) && (PLAIN_NUMBER.test(text) || !FORMULA_TRIGGER.test(text))) return text;
  return csvText(text);
}

const NEEDS_QUOTES = /[",\r\n]/;

function quote(cell: string): string {
  return NEEDS_QUOTES.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

/** RFC 4180: cells joined by `,`, quoted when they hold `"`, `,`, CR or LF (`"` doubled), terminated by CRLF. */
export function csvLine(cells: readonly string[]): string {
  return `${cells.map(quote).join(',')}\r\n`;
}
