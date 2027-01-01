import { createHash } from 'node:crypto';
import type { PackageFiles } from './model.ts';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Which files hold an object, by its `kind:key` id (see `objectId`). A column lives in its table's file, a row in the table's rows file,
 * a state or transition in its workflow's files; a workflow, function, rule, connector or inflow owns its whole folder.
 */
export function objectFiles(id: string): (path: string) => boolean {
  const i = id.indexOf(':');
  if (i < 0) throw new TypeError(`not an object id: ${id}`);
  const kind = id.slice(0, i);
  const key = id.slice(i + 1);
  const first = esc(key.split('.')[0]!);
  const second = esc(key.slice(key.indexOf('.') + 1));
  const re = (source: string): ((path: string) => boolean) => {
    const r = new RegExp(`^${source}$`);
    return (path) => r.test(path);
  };
  switch (kind) {
    case 'table':
    case 'column':
      return re(`tables/${first}/table\\.yaml`);
    case 'tableAccess':
      return re(`tables/${first}/access\\.yaml`);
    case 'view':
      return re(`tables/${first}/views/${second}\\.yaml`);
    case 'rows':
      return re(`tables/${first}/rows\\.(yaml|csv)`);
    case 'workflow':
    case 'state':
      return kind === 'state' ? re(`workflows/${first}/workflow\\.yaml`) : re(`workflows/${first}/.*`);
    case 'transition':
      return re(`workflows/${first}/transitions/${second}\\.yaml`);
    case 'form':
      return re(`forms/${esc(key)}\\.yaml`);
    case 'function':
      return re(`functions/${esc(key)}/.*`);
    case 'rule':
      return re(`rules/${esc(key)}/.*`);
    case 'report':
      return re(`reports/${esc(key)}\\.yaml`);
    case 'connector':
      return re(`connectors/${esc(key)}/.*`);
    case 'operation':
      return re(`connectors/${first}/operations/${second}\\.yaml`);
    case 'inflow':
      return re(`inflows/${esc(key)}/.*`);
    case 'role':
      return re(`workspace/roles/${esc(key)}\\.yaml`);
    case 'attribute':
      return re('workspace/attributes\\.yaml');
    case 'settings':
    case 'module':
      return re('workspace/settings\\.yaml');
    case 'accessTest':
      return re(`tests/access/${esc(key)}\\.yaml`);
    case 'environment':
      return re(`environments/${esc(key)}\\.yaml`);
    default:
      throw new TypeError(`unknown object kind ${kind}`);
  }
}

/** What is hashed of a file's text: LF line endings (in a csv file only between records), no leading BOM, NFC. Identical content then hashes identically however the file was saved. */
const normalise = (text: string, csv: boolean): string => (csv ? lineEndingsOutsideQuotes(text.replace(/^\ufeff/, '')) : text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n')).normalize('NFC');

/** CRLF and CR to LF between csv records; inside a quoted cell a line break is content and stays as written. */
function lineEndingsOutsideQuotes(text: string): string {
  let out = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '\r') {
      out += '\n';
      if (text[i + 1] === '\n') i++;
    } else out += ch;
  }
  return out;
}

/** Each part is written as its byte length, a colon, then the bytes: no part can run into the next. */
function digest(files: PackageFiles, include: (path: string) => boolean): { hex: string; count: number } {
  const h = createHash('sha256');
  const part = (text: string): void => {
    h.update(`${Buffer.byteLength(text)}:`);
    h.update(text);
  };
  const paths = [...files.keys()].filter(include).sort(cmp);
  for (const path of paths) {
    part(path);
    part(normalise(files.get(path)!, path.endsWith('.csv')));
  }
  return { hex: h.digest('hex'), count: paths.length };
}

/** sha256 (hex) over the (normalised) text of the files of one object, path-sorted. Throws a `TypeError` when no file holds the object. */
export function objectHash(files: PackageFiles, id: string): string {
  const { hex, count } = digest(files, objectFiles(id));
  if (count === 0) throw new TypeError(`no files hold ${id}`);
  return hex;
}

/** sha256 (hex) over every managed file, path-sorted. `environments/` is not managed config: it differs per environment. */
export function hashModel(files: PackageFiles): string {
  return digest(files, (path) => !path.startsWith('environments/')).hex;
}
