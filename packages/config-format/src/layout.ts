import type { FileKind } from './model.ts';

/** What a path in the package holds: the file kind (`function-code` is `index.js`, `rows-csv` is `rows.csv`) and the object keys the path names, outermost first. */
export interface Located {
  kind: FileKind | 'function-code' | 'rows-csv';
  keys: string[];
}

const K = '([A-Za-z0-9][A-Za-z0-9_-]{0,199})';

const ENTRIES: { kind: Located['kind']; re: RegExp; build: (...keys: string[]) => string }[] = [
  { kind: 'manifest', re: /^wb\.yaml$/, build: () => 'wb.yaml' },
  { kind: 'environment', re: new RegExp(`^environments/${K}\\.yaml$`), build: (e) => `environments/${e}.yaml` },
  { kind: 'settings', re: /^workspace\/settings\.yaml$/, build: () => 'workspace/settings.yaml' },
  { kind: 'attributes', re: /^workspace\/attributes\.yaml$/, build: () => 'workspace/attributes.yaml' },
  { kind: 'renames', re: /^workspace\/renames\.yaml$/, build: () => 'workspace/renames.yaml' },
  { kind: 'role', re: new RegExp(`^workspace/roles/${K}\\.yaml$`), build: (r) => `workspace/roles/${r}.yaml` },
  { kind: 'table', re: new RegExp(`^tables/${K}/table\\.yaml$`), build: (t) => `tables/${t}/table.yaml` },
  { kind: 'table-access', re: new RegExp(`^tables/${K}/access\\.yaml$`), build: (t) => `tables/${t}/access.yaml` },
  { kind: 'view', re: new RegExp(`^tables/${K}/views/${K}\\.yaml$`), build: (t, v) => `tables/${t}/views/${v}.yaml` },
  { kind: 'rows', re: new RegExp(`^tables/${K}/rows\\.yaml$`), build: (t) => `tables/${t}/rows.yaml` },
  { kind: 'rows-csv', re: new RegExp(`^tables/${K}/rows\\.csv$`), build: (t) => `tables/${t}/rows.csv` },
  { kind: 'workflow', re: new RegExp(`^workflows/${K}/workflow\\.yaml$`), build: (w) => `workflows/${w}/workflow.yaml` },
  { kind: 'transition', re: new RegExp(`^workflows/${K}/transitions/${K}\\.yaml$`), build: (w, t) => `workflows/${w}/transitions/${t}.yaml` },
  { kind: 'sample', re: new RegExp(`^workflows/${K}/samples/${K}\\.yaml$`), build: (w, s) => `workflows/${w}/samples/${s}.yaml` },
  { kind: 'form', re: new RegExp(`^forms/${K}\\.yaml$`), build: (f) => `forms/${f}.yaml` },
  { kind: 'function', re: new RegExp(`^functions/${K}/function\\.yaml$`), build: (f) => `functions/${f}/function.yaml` },
  { kind: 'function-code', re: new RegExp(`^functions/${K}/index\\.js$`), build: (f) => `functions/${f}/index.js` },
  { kind: 'function-tests', re: new RegExp(`^functions/${K}/tests\\.yaml$`), build: (f) => `functions/${f}/tests.yaml` },
  { kind: 'rule', re: new RegExp(`^rules/${K}/rule\\.yaml$`), build: (r) => `rules/${r}/rule.yaml` },
  { kind: 'rule-tests', re: new RegExp(`^rules/${K}/tests\\.yaml$`), build: (r) => `rules/${r}/tests.yaml` },
  { kind: 'report', re: new RegExp(`^reports/${K}\\.yaml$`), build: (r) => `reports/${r}.yaml` },
  { kind: 'connector', re: new RegExp(`^connectors/${K}/connector\\.yaml$`), build: (c) => `connectors/${c}/connector.yaml` },
  { kind: 'operation', re: new RegExp(`^connectors/${K}/operations/${K}\\.yaml$`), build: (c, o) => `connectors/${c}/operations/${o}.yaml` },
  { kind: 'inflow-connection', re: new RegExp(`^inflows/${K}/connection\\.yaml$`), build: (s) => `inflows/${s}/connection.yaml` },
  { kind: 'inflow-sync', re: new RegExp(`^inflows/${K}/sync\\.yaml$`), build: (s) => `inflows/${s}/sync.yaml` },
  { kind: 'inflow-mapping', re: new RegExp(`^inflows/${K}/mapping\\.yaml$`), build: (s) => `inflows/${s}/mapping.yaml` },
  { kind: 'access-test', re: new RegExp(`^tests/access/${K}\\.yaml$`), build: (e) => `tests/access/${e}.yaml` },
];

/** Names Windows cannot use for a file or folder, whatever the case. */
const RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** The kind and keys a path names, or `null` for a path outside the layout (a key that is a Windows reserved name is outside it too). */
export function locateFile(path: string): Located | null {
  for (const e of ENTRIES) {
    const m = e.re.exec(path);
    if (m) {
      const keys = m.slice(1);
      return keys.some((k) => RESERVED_RE.test(k)) ? null : { kind: e.kind, keys };
    }
  }
  return null;
}

/**
 * Groups of paths prefixes (folders or files) that differ only in case, such as `forms/Receive_Form.yaml` and `forms/receive_form.yaml`:
 * on a case-insensitive disk they are one file. Only the outermost collision of a group is returned, each group sorted.
 */
export function caseCollisions(paths: Iterable<string>): string[][] {
  const variants = new Map<string, Set<string>>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const low = prefix.toLowerCase();
      (variants.get(low) ?? variants.set(low, new Set()).get(low)!).add(prefix);
    }
  }
  const hits = [...variants].filter(([, v]) => v.size > 1).sort(([a], [b]) => (a < b ? -1 : 1));
  const outer = hits.filter(([low]) => !hits.some(([o]) => o !== low && low.startsWith(`${o}/`)));
  return outer.map(([, v]) => [...v].sort());
}

/** The path of a file kind for the given keys (inverse of `locateFile`). */
export function pathFor(kind: Located['kind'], ...keys: string[]): string {
  const e = ENTRIES.find((x) => x.kind === kind);
  if (!e) throw new TypeError(`unknown file kind ${kind}`);
  return e.build(...keys);
}

/** `rows.csv` instead of `rows.yaml` at these sizes. */
export const CSV_MIN_COLUMNS = 31;
export const CSV_MIN_ROWS = 201;

/** The file a table's config rows are written to. */
export function rowsPathFor(table: string, columnCount: number, rowCount: number): string {
  return columnCount >= CSV_MIN_COLUMNS || rowCount >= CSV_MIN_ROWS ? `tables/${table}/rows.csv` : `tables/${table}/rows.yaml`;
}
