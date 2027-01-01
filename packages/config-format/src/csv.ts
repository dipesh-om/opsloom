const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Column types whose cell is a JSON array or object and is written as compact JSON in a CSV. */
const JSON_TYPES = new Set(['multi_select', 'location', 'photo_checklist', 'link']);
const NUMBER_TYPES = new Set(['number', 'currency', 'auto_number']);

/** JSON text with sorted object keys. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => cmp(a, b))
      .map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return stableJson(v);
}

function quote(s: string): string {
  return /[",\n\r]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Rows as CSV: the row key column first, then the other columns alphabetically; LF line ends and a trailing newline. An empty cell is
 * `null` (an empty string and null are not told apart).
 */
export function renderCsv(rows: Record<string, unknown>[], rowKey: string): string {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => c !== rowKey).sort(cmp);
  const header = [rowKey, ...cols];
  const lines = [header, ...rows.map((r) => header.map((c) => cell(r[c])))].map((l) => l.map(quote).join(','));
  return `${lines.join('\n')}\n`;
}

/** Splits CSV text into records of fields (RFC 4180 quoting). Returns an error message for an unterminated quote or a stray quote. */
export function splitCsv(text: string): { records: string[][] } | { error: string } {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let i = 0;
  let quoted = false;
  let atStart = true;
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        const n = text[i];
        if (n !== undefined && n !== ',' && n !== '\n' && n !== '\r') return { error: 'text after a closing quote' };
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"') {
      if (!atStart) return { error: 'a quote inside an unquoted field' };
      quoted = true;
      atStart = false;
      i++;
      continue;
    }
    atStart = false;
    if (c === ',') {
      record.push(field);
      field = '';
      atStart = true;
      i++;
    } else if (c === '\n' || c === '\r') {
      record.push(field);
      records.push(record);
      record = [];
      field = '';
      atStart = true;
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += c;
      i++;
    }
  }
  if (quoted) return { error: 'unterminated quoted field' };
  if (!atStart || field !== '' || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return { records };
}

const STRICT_DECIMAL = /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i;

/** Reads CSV rows back to cell values, using the column types of the table. Returns an error message when the text is not a rectangular CSV or a cell does not read as its column's type. */
export function parseCsv(text: string, types: ReadonlyMap<string, string>): { rows: Record<string, unknown>[] } | { error: string } {
  const split = splitCsv(text.startsWith('\ufeff') ? text.slice(1) : text);
  if ('error' in split) return split;
  const [header, ...body] = split.records;
  if (!header) return { error: 'empty file: a header line is needed' };
  if (new Set(header).size !== header.length) return { error: 'duplicate column in the header' };
  const rows: Record<string, unknown>[] = [];
  for (const [n, rec] of body.entries()) {
    if (rec.length !== header.length) return { error: `line ${n + 2} has ${rec.length} fields, the header has ${header.length}` };
    const row: Record<string, unknown> = {};
    for (const [j, col] of header.entries()) {
      const raw = rec[j]!;
      const type = types.get(col);
      if (raw === '') row[col] = null;
      else if (type !== undefined && NUMBER_TYPES.has(type)) {
        const num = Number(raw);
        if (!STRICT_DECIMAL.test(raw) || !Number.isFinite(num)) return { error: `line ${n + 2}, ${col}: ${JSON.stringify(raw)} is not a number` };
        row[col] = num;
      } else if (type === 'checkbox') {
        if (raw !== 'true' && raw !== 'false') return { error: `line ${n + 2}, ${col}: ${JSON.stringify(raw)} is not true or false` };
        row[col] = raw === 'true';
      } else if (type !== undefined && JSON_TYPES.has(type) && /^[[{]/.test(raw)) {
        try {
          row[col] = JSON.parse(raw);
        } catch {
          return { error: `line ${n + 2}, ${col}: not valid JSON` };
        }
      } else row[col] = raw;
    }
    rows.push(row);
  }
  return { rows };
}
