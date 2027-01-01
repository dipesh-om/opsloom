import { basename, extname } from 'node:path';
import { parse } from 'yaml';
import { KitAssertionError } from './redact.ts';

export interface FixtureFile {
  table: string;
  keyColumn: string;
  rows: { key: string; values: Record<string, unknown> }[];
}

const NAME_RE = /^\d+-([a-z][a-z0-9_]*)\.(yaml|yml|csv)$/;
const isLink = (v: unknown): v is { $link: string } => typeof v === 'object' && v !== null && typeof (v as { $link?: unknown }).$link === 'string';

/** `<table>/<rowKey>`; the row key may not contain `/`. */
export function splitLink(link: string): [string, string] {
  const parts = link.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new KitAssertionError('unknown_row', { row: link, reason: 'bad_link' });
  return [parts[0], parts[1]];
}

/** A CSV line split on commas; double quotes group a field and `""` is a quote. */
function csvRows(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  if (quoted) throw new Error('unterminated quote');
  row.push(cell);
  if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}

/** `tests/fixtures/<nn>-<table>.yaml|.csv`. YAML is `{ key: <keyColumn>, rows: [{...}] }`; CSV has a header row whose first column is the key column. */
export function parseFixtureFile(path: string, text: string): FixtureFile {
  const m = NAME_RE.exec(basename(path));
  if (!m) throw new KitAssertionError('wb_failed', { step: 'fixture_name', file: basename(path) });
  const table = m[1]!;
  let keyColumn: string;
  let records: Record<string, unknown>[];
  try {
    if (extname(path) === '.csv') {
      const [header, ...body] = csvRows(text);
      if (!header?.[0]) throw new Error('header');
      if (new Set(header).size !== header.length) throw new Error('duplicate header');
      keyColumn = header[0];
      // a blank cell is an absent value, not an empty string
      records = body.map((cells) => Object.fromEntries(header.flatMap((h, i) => ((cells[i] ?? '') === '' && i > 0 ? [] : [[h, cells[i] ?? '']]))));
    } else {
      const doc = parse(text) as { key?: unknown; rows?: unknown } | null;
      if (typeof doc?.key !== 'string' || !Array.isArray(doc.rows)) throw new Error('shape');
      keyColumn = doc.key;
      records = doc.rows as Record<string, unknown>[];
    }
  } catch {
    // the parser's message can carry file text
    throw new KitAssertionError('wb_failed', { step: 'fixture_parse', file: basename(path) });
  }

  const rows: FixtureFile['rows'] = [];
  const seen = new Set<string>();
  for (const values of records) {
    const key = values?.[keyColumn];
    if (typeof key !== 'string' && typeof key !== 'number') throw new KitAssertionError('field_mismatch', { table, column: keyColumn, reason: 'missing_key' });
    const k = String(key);
    if (seen.has(k)) throw new KitAssertionError('field_mismatch', { table, row: k, reason: 'duplicate_key' });
    seen.add(k);
    rows.push({ key: k, values });
  }
  // a link inside this file must point at a row above it; links to other tables are checked when they load
  const loaded = new Set<string>();
  for (const r of rows) {
    for (const v of Object.values(r.values)) {
      if (!isLink(v)) {
        if (JSON.stringify(v)?.includes('"$link"')) throw new KitAssertionError('field_mismatch', { table, row: r.key, reason: 'nested_link' });
        continue;
      }
      const [t, k] = splitLink(v.$link);
      if (t === table && seen.has(k) && !loaded.has(k)) throw new KitAssertionError('unknown_row', { table: t, row: `${t}/${k}`, reason: 'link_to_later_row' });
    }
    loaded.add(r.key);
  }
  return { table, keyColumn, rows };
}
