// Values a trigger of the target may write in another form than the file holds: they are compared in one form on both sides (the expected
// checksum of the loaded rows and the read-back of the verify).
import { parseJsonText, writeJsonText } from './checksum';

/** `track_rule_editors` rewrites `editors` as a distinct sorted set; an id mapped to another id can change the order, so it is compared as a set. */
const SET_COLUMNS: Record<string, string[]> = { 'public.rule_versions': ['editors'] };

/** True when the table's rows are compared in a changed form, so their checksum is not the manifest's. */
export const isNormalized = (table: string): boolean => table in SET_COLUMNS;

export function normalizedRow(table: string, text: string): string {
  const cols = SET_COLUMNS[table];
  if (!cols) return text;
  const root = parseJsonText(text);
  if (root.k !== 'obj') return text;
  for (const e of root.entries) {
    if (cols.includes(e.key) && e.value.k === 'arr') e.value.items = [...new Set(e.value.items.map((i) => writeJsonText(i)))].sort().map((t) => ({ k: 'raw' as const, text: t }));
  }
  return writeJsonText(root);
}

/**
 * Values the import sets on a row as it loads, whatever the file holds: whatever talks to the outside world arrives switched off (its secrets are
 * not exported, so it could not work), and the operator turns it on after setting the secret up. The checksum is made over the row as written.
 */
export const FORCED: Record<string, Record<string, string>> = {
  'public.connectors': { enabled: 'false' },
  'public.inflow_syncs': { enabled: 'false' },
  'public.invokers': { enabled: 'false' },
  'public.inflow_connections': { status: 'null' },
};

export function forcedRow(table: string, text: string): { text: string; changed: boolean } {
  const f = FORCED[table];
  if (!f) return { text, changed: false };
  const root = parseJsonText(text);
  if (root.k !== 'obj') return { text, changed: false };
  let changed = false;
  for (const e of root.entries) {
    const want = f[e.key];
    if (want !== undefined && e.value.k === 'raw' && e.value.text !== want) {
      e.value.text = want;
      changed = true;
    }
  }
  return changed ? { text: writeJsonText(root), changed } : { text, changed };
}
