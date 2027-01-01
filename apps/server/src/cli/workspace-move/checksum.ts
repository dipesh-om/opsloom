// The checksum of a table's rows and the tolerant json reader the user mapper shares. A row is the text of `to_jsonb(t)`: Node never parses
// a number, timestamp or json value, it keeps each scalar's text as the database wrote it, so microseconds and numeric precision survive.
import { createHash } from 'node:crypto';
import { MoveError } from './errors';

const MAX_DEPTH = 64;

/** A parsed json value whose scalars are kept as their own text (a string with its quotes, a number as written, true, false, null). */
export type JsonNode = { k: 'raw'; text: string } | { k: 'arr'; items: JsonNode[] } | { k: 'obj'; entries: { key: string; keyText: string; value: JsonNode }[] };

/** Reads one json text into a tree that can be written back unchanged. Throws on anything that is not json. */
export function parseJsonText(text: string): JsonNode {
  let i = 0;
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++;
  };
  const str = (): string => {
    const start = i;
    i++; // the opening quote
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) throw new MoveError('row_unparsable', 'unterminated string in the json row');
    i++;
    return text.slice(start, i);
  };
  const value = (depth: number): JsonNode => {
    if (depth > MAX_DEPTH) throw new MoveError('row_too_deep', 'json row nested too deep');
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const entries: { key: string; keyText: string; value: JsonNode }[] = [];
      ws();
      if (text[i] === '}') {
        i++;
        return { k: 'obj', entries };
      }
      for (;;) {
        ws();
        if (text[i] !== '"') throw new MoveError('row_unparsable', 'expected a key in the json row');
        const keyText = str();
        const key = JSON.parse(keyText) as string;
        ws();
        if (text[i++] !== ':') throw new MoveError('row_unparsable', 'expected : in the json row');
        entries.push({ key, keyText, value: value(depth + 1) });
        ws();
        const d = text[i++];
        if (d === '}') return { k: 'obj', entries };
        if (d !== ',') throw new MoveError('row_unparsable', 'expected , or } in the json row');
      }
    }
    if (c === '[') {
      i++;
      const items: JsonNode[] = [];
      ws();
      if (text[i] === ']') {
        i++;
        return { k: 'arr', items };
      }
      for (;;) {
        items.push(value(depth + 1));
        ws();
        const d = text[i++];
        if (d === ']') return { k: 'arr', items };
        if (d !== ',') throw new MoveError('row_unparsable', 'expected , or ] in the json row');
      }
    }
    if (c === '"') return { k: 'raw', text: str() };
    const start = i;
    while (i < text.length && !',}] \t\n\r'.includes(text[i]!)) i++;
    const token = text.slice(start, i);
    if (!/^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null)$/.test(token)) throw new MoveError('row_unparsable', 'unexpected token in the json row');
    return { k: 'raw', text: token };
  };
  const root = value(0);
  ws();
  if (i < text.length) throw new MoveError('row_unparsable', 'text after the json object');
  return root;
}

/** Writes a tree back as compact json; `sort` orders the keys of every object (a canonical form), otherwise the order is kept. */
export function writeJsonText(node: JsonNode, sort = false): string {
  if (node.k === 'raw') return node.text;
  if (node.k === 'arr') return `[${node.items.map((n) => writeJsonText(n, sort)).join(',')}]`;
  const entries = sort ? [...node.entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) : node.entries;
  return `{${entries.map((e) => `${e.keyText}:${writeJsonText(e.value, sort)}`).join(',')}}`;
}

/** The canonical text of a row: keys sorted at every depth, no white space, scalars as the database wrote them; `skip` columns left out. */
export function canonicalRow(text: string, skip: string[] = []): string {
  const root = parseJsonText(text);
  if (root.k !== 'obj') throw new MoveError('row_not_object', 'row is not a json object');
  const kept: JsonNode = skip.length === 0 ? root : { k: 'obj', entries: root.entries.filter((e) => !skip.includes(e.key)) };
  return writeJsonText(kept, true);
}

/** The running count and sha256 of rows given in primary-key order: one canonical row per line (a line cannot hold a raw newline, json escapes it). */
export class TableHasher {
  private readonly h = createHash('sha256');
  private n = 0;
  private readonly digests: string[] = [];
  /**
   * `unordered`: the checksum does not depend on the order of the rows (the sha256 of the sorted row digests, so it is not the manifest's). A table whose
   * primary key holds a mapped user id comes back from the target in another order than the file's.
   */
  constructor(
    private readonly noChecksum: string[] = [],
    private readonly unordered = false,
  ) {}
  add(row: string): void {
    const text = canonicalRow(row, this.noChecksum);
    if (this.unordered) this.digests.push(createHash('sha256').update(text).digest('hex'));
    else {
      this.h.update(text);
      this.h.update('\n');
    }
    this.n++;
  }
  done(): { count: number; sha256: string } {
    if (this.unordered) return { count: this.n, sha256: createHash('sha256').update(this.digests.sort().join('\n')).digest('hex') };
    return { count: this.n, sha256: this.h.digest('hex') };
  }
}

/** The count and sha256 of rows given in primary-key order. */
export function tableChecksum(rows: Iterable<string>, noChecksum: string[] = []): { count: number; sha256: string } {
  const t = new TableHasher(noChecksum);
  for (const r of rows) t.add(r);
  return t.done();
}
