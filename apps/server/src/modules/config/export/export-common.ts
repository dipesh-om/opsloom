import { FIELD_ORDER, FILE_SCHEMAS, NAME_RE, pathFor, parseYaml, renderYaml, scanSecrets, type FileKind, type PackageFiles } from '@wb/config-format';
import { isFilterGroup, type ConfigOmitted, type FilterItem } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { MASK, MAX_FREE_STRING, maskDeep, maskUrl, sensitiveIn } from '../../engine/engine.service';
import { isNeverInRows } from './export-rows';

export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The live tables and their live columns (an archived table, a deleted column: absent), by id. Exporters drop what points at anything missing here. */
export interface Live {
  tables: ReadonlyMap<string, string>;
  columns: ReadonlyMap<string, LiveColumn>;
}
/**
 * The table of a function binding is stored as a KEY (the runtime resolves `lookup`, `query` and `schema` by key); a graph that an older import wrote may
 * hold an id instead. `bindingTableKey` writes a live key as it is, a live id as its key and anything else (a gone table, an unknown id) as `''`;
 * `bindingTableGone` is true for a value that is neither a live key nor a live id.
 */
export function bindingTableKey(live: Live): (v: string) => string {
  const keys = new Set(live.tables.values());
  return (v) => (keys.has(v) ? v : (live.tables.get(v) ?? ''));
}
export function bindingTableGone(live: Live): (v: string) => boolean {
  const key = bindingTableKey(live);
  return (v) => v !== '' && key(v) === '';
}

/** `never`: the rows export drops the column's values (a mask, a masked or hidden level for any role, a personal type), so no filter on it may be written either. */
export interface LiveColumn {
  table: string;
  key: string;
  type: string;
  never: boolean;
}

/** An object the export leaves out of the model: what it is, its key and why. The model holds the exportable state; this holds the rest. */
export type Omitted = ConfigOmitted;

export async function loadLive(tx: Transaction<DB>, ws: string): Promise<Live> {
  const tables = new Map(
    (await sql<{ id: string; key: string }>`select id, key from public.data_tables where workspace_id = ${ws}::uuid and archived_at is null`.execute(tx)).rows.map((t) => [t.id, t.key]),
  );
  const restricted = new Set(
    (await sql<{ column_id: string }>`select distinct column_id from public.column_access where workspace_id = ${ws}::uuid and level in ('masked', 'hidden')`.execute(tx)).rows.map((r) => r.column_id),
  );
  const columns = new Map<string, LiveColumn>();
  for (const c of (await sql<{ id: string; key: string; table_id: string; type: string; mask: unknown }>`select id, key, table_id, type, mask from public.data_columns where workspace_id = ${ws}::uuid and deleted_at is null`.execute(tx)).rows) {
    const table = tables.get(c.table_id);
    if (table !== undefined) columns.set(c.id, { table, key: c.key, type: c.type, never: isNeverInRows({ type: c.type, mask: c.mask, restricted: restricted.has(c.id) }) });
  }
  return { tables, columns };
}

const IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAILS = /[^\s"'<>,;()[\]{}/\\]+@[^\s"'<>,;()[\]{}/\\]+/g;
/** A path or message with ids and email addresses masked: an error never carries a value, and a map key can be either. */
const masked = (p: string): string => p.replace(IDS, '<id>').replace(EMAILS, '<email>');

/**
 * Runs a value through the zod schema of its file kind: defaults are applied and an unknown field is refused, so the model holds exactly
 * what `parsePackage(renderPackage(model))` gives back. The error names the object and the field paths, never a value or an id.
 */
export function fit<T>(kind: FileKind, value: unknown, what: string): T {
  const r = FILE_SCHEMAS[kind].safeParse(value);
  if (r.success) return r.data as T;
  const paths = [...new Set(r.error.issues.map((i) => i.path.map(String).join('.')))].slice(0, 5).join(', ');
  throw new PlatformError('internal', `export: ${what} does not fit the ${kind} file format (${paths.replace(IDS, '<id>')})`);
}

/** `Some name-1` becomes `SOME_NAME_1`: an UPPER_SNAKE environment or secret name of at most 64 characters. */
export function upperName(raw: string): string {
  const s = raw.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const named = /^[A-Z]/.test(s) ? s : `V_${s}`;
  return named.slice(0, 64).replace(/_+$/, '') || 'VALUE';
}

/** Only references: `${NAME}` and `{{path}}` (a dotted path of identifiers, nothing else) and blanks between them. Such a string is kept as it is. */
const IDENT = '[A-Za-z_][A-Za-z0-9_-]*';
const PURE_REF = new RegExp(`^\\s*(?:(?:Bearer|Basic|Token)\\s+)?(?:(?:\\$\\{[A-Z][A-Z0-9_]{0,63}\\}|\\{\\{\\s?${IDENT}(?:\\.${IDENT}|\\[\\d+\\])*\\s?\\}\\})\\s*)+$`, 'i');
export const isRefString = (s: string): boolean => PURE_REF.test(s);

/** A `${NAME}` reference named after where the value sat. */
export const placeholder = (base: string, ...path: (string | number)[]): string => `\${${upperName([base, ...path.map(String)].join('_'))}}`;

/** `{secret: NAME}` with a name the format accepts: the one way a secret is written. Anything else under `secret` is a literal. */
const isSecretRef = (v: Record<string, unknown>): boolean => Object.keys(v).length === 1 && typeof v.secret === 'string' && NAME_RE.test(v.secret);

export interface ScrubOptions {
  /** the bag is a header map: values of credential-named headers go */
  headers?: boolean;
}

/**
 * A free-form bag as it may leave the workspace. Anything `maskDeep` would mask becomes a `${NAME}` placeholder derived from where it sat
 * (`CRM_AUTHCONFIG_CLIENTID`): the value is a per-environment setting, not part of the package. A value that already is a reference stays;
 * a `{secret: X}` stays only when X is a name the format accepts. `cleanse` then asks the format's own secret scan about what is left.
 * Never throws on content.
 */
export function scrub<T>(value: T, base: string, opts: ScrubOptions = {}): T {
  const masked = maskDeep(value, true, 0, opts.headers === true);
  const walk = (orig: unknown, m: unknown, path: (string | number)[]): unknown => {
    if (typeof orig === 'string') {
      if (isRefString(orig)) return orig;
      return m !== orig || maskUrl(orig) !== orig ? placeholder(base, ...path) : orig;
    }
    if (Array.isArray(orig)) return orig.map((x, i) => walk(x, Array.isArray(m) ? m[i] : undefined, [...path, i]));
    if (orig !== null && typeof orig === 'object') {
      const o = orig as Record<string, unknown>;
      if (typeof m === 'string') return isSecretRef(o) ? orig : placeholder(base, ...path);
      if (isSecretRef(o)) return orig;
      const mo = (m ?? {}) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, walk(v, mo[k], [...path, k])]));
    }
    return m === orig ? orig : placeholder(base, ...path);
  };
  return walk(value, masked, []) as T;
}

/**
 * Text that may carry a credential (a base url, a path, a query string): the pieces `maskUrl` would mask (a token-like path segment, a
 * credential query parameter, user info) become placeholders, the rest stays. A bare path or query is judged as if it followed a host.
 */
export function scrubText(value: string, base: string): string {
  if (isRefString(value)) return value;
  const whole = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  const probe = whole ? value : `https://h.invalid${/^[/?#]/.test(value) ? '' : '/'}${value}`;
  const masked = maskUrl(probe);
  if (masked === probe) return value;
  const cut = /([/?&#=@])/;
  const a = probe.split(cut);
  const b = masked.split(cut);
  if (a.length !== b.length) return placeholder(base);
  let n = 0;
  let param = '';
  const out = a.map((part, i) => {
    if (a[i - 1] === '?' || a[i - 1] === '&') param = part;
    if (b[i] === part || !b[i]!.includes(MASK)) return part;
    n++;
    return placeholder(base, a[i - 1] === '=' && param !== '' ? param : `part_${n}`);
  });
  const text = out.join('');
  return whole ? text : text.slice('https://h.invalid'.length + (/^[/?#]/.test(value) ? 0 : 1));
}

/** Every string that holds the mask (`•••`) becomes a `${NAME}` reference named after where it sat: a masked value is never written. */
export function unmask<T>(value: T, base: string, path: (string | number)[] = []): T {
  if (typeof value === 'string') return (value.includes(MASK) ? placeholder(base, ...path) : value) as unknown as T;
  if (Array.isArray(value)) return value.map((x, i) => unmask(x, base, [...path, i])) as unknown as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unmask(v, base, [...path, k])])) as T;
  return value;
}

/** An error that names the object and the field paths, never a value or an id. */
export function refusal(what: string, at: string, paths: readonly string[]): PlatformError {
  const shown = [...new Set(paths)].slice(0, 8).map(masked);
  const list = shown.join(', ');
  return new PlatformError('validation_failed', masked(`export refused: ${what} in ${at}${list === '' ? '' : ` at ${list}`}`), { paths: shown });
}

const isScalar = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** The value at `path` (segments from a scan issue; a key that holds a dot is found by joining segments). */
function replaceAt(root: unknown, segs: string[], to: string): boolean {
  const go = (node: unknown, i: number): true | undefined => {
    if (i === segs.length) return undefined;
    if (Array.isArray(node)) {
      const idx = Number(segs[i]);
      if (!Number.isInteger(idx) || idx < 0 || idx >= node.length) return undefined;
      if (i === segs.length - 1) {
        if (!isScalar(node[idx])) return undefined;
        node[idx] = to;
        return true;
      }
      return go(node[idx], i + 1);
    }
    if (node !== null && typeof node === 'object') {
      const o = node as Record<string, unknown>;
      for (let j = i + 1; j <= segs.length; j++) {
        const k = segs.slice(i, j).join('.');
        if (!(k in o)) continue;
        if (j === segs.length) {
          if (!isScalar(o[k])) return undefined;
          o[k] = to;
          return true;
        }
        const r = go(o[k], j);
        if (r === true) return true;
      }
    }
    return undefined;
  };
  return go(root, 0) === true;
}

/**
 * Asks the format's own secret scan about one file and replaces each flagged string with a `${NAME}` reference, until the scan is quiet.
 * What cannot be replaced (a secret-like mapping key, a finding that is not at a string) is refused with paths only.
 */
export function cleanse<T>(kind: FileKind, keys: string[], doc: T, base: string, what: string): T {
  const cur = JSON.parse(JSON.stringify(doc)) as T;
  const file = pathFor(kind as never, ...keys);
  for (let round = 0; round < 4; round++) {
    const issues = scanSecrets(new Map([[file, renderYaml(cur, FIELD_ORDER[kind])]]));
    if (issues.length === 0) return cur;
    const stuck: string[] = [];
    for (const i of issues) {
      const at = i.path.startsWith(`${file}#`) ? i.path.slice(file.length + 1) : '';
      const segs = at === '' ? [] : at.split('.');
      if (segs.length === 0 || segs.includes('<key>') || !replaceAt(cur, segs, placeholder(base, ...segs))) stuck.push(at === '' ? file : at);
    }
    if (stuck.length > 0) throw refusal('a secret-like value that cannot be replaced by a reference', what, stuck);
  }
  throw refusal('a secret-like value that stays after it was replaced', what, []);
}

/** Column types whose filter values are people or row ids: never written to a file (the views export drops them the same way). */
const PERSONAL_FILTER_TYPES: ReadonlySet<string> = new Set(['member', 'created_by', 'updated_by', 'link']);

/**
 * Filters as they may leave: a filter on a person or link column, on a column that is gone, or whose value is an id, an email address or a phone
 * number is dropped (a filter only narrows a list, and the builder prunes the same at read time); a group `any` goes whole if one member goes.
 * `infoOf` says the type of a column and whether the rows export drops it (`undefined`: no such column), `isSystem` whether a key is a system column.
 */
export function keepFilters(items: readonly FilterItem[] | undefined, infoOf: (column: string) => { type: string; never: boolean } | undefined, isSystem: (column: string) => boolean): FilterItem[] {
  const ok = (c: { column: string }): boolean => {
    const info = infoOf(c.column);
    if (info === undefined ? !isSystem(c.column) : false) return false;
    if (info?.never === true || PERSONAL_FILTER_TYPES.has(info?.type ?? c.column)) return false;
    const { column: _c, ...rest } = c;
    return sensitiveIn(rest, { personal: true }).length === 0;
  };
  return (items ?? []).filter((f) => (isFilterGroup(f) ? f.any.every(ok) : ok(f)));
}

/** Files the personal-data scan reads: what exporter B writes. (Table rows, views and code are the data of the workspace itself.) */
const PERSONAL_SCAN = /^(workflows|forms|rules|reports|connectors|inflows)\/|^functions\/[^/]+\/(function|tests)\.yaml$/;

/**
 * The last gate over rendered files: nothing may leave that holds a secret-like value (the format's scan), a mask, an id, or an email address
 * or phone number in what exporter B wrote. Refuses with file and field paths only, never a value.
 */
export function gateFiles(files: PackageFiles): void {
  const found: string[] = [];
  for (const issue of scanSecrets(files)) found.push(`${issue.path} (${issue.code})`);
  for (const [path, text] of files) {
    // function code: the same scan of ids, email addresses and phone numbers (a hard-coded one is a value of the workspace)
    if (/^functions\/[^/]+\/index\.js$/.test(path)) {
      // its length is its own check (code has no other size limit): a long function is not an id or a personal value
      if (text.length > MAX_FREE_STRING) found.push(`${path} (function code is ${text.length} characters; the limit is ${MAX_FREE_STRING.toLocaleString('en-US')})`);
      else if (sensitiveIn(text, { personal: true }).length > 0) found.push(`${path} (id or personal value)`);
      continue;
    }
    if (!path.endsWith('.yaml')) continue;
    if (text.includes(MASK)) found.push(`${path} (masked value)`);
    const parsed = parseYaml(text, path);
    if (parsed.issues.length > 0) continue;
    for (const p of sensitiveIn(parsed.value, { personal: PERSONAL_SCAN.test(path) })) found.push(`${path}#${p.join('.')} (id or personal value)`);
  }
  if (found.length > 0) throw refusal('the package would carry a secret, a mask, an id or personal data', 'the workspace', found);
}
