// The user map: source user id -> target user id, applied to a row's text as it loads. Only the listed user columns and json paths are
// read; every other byte of the row is kept, so the mapped checksum equals the source's when the map is the identity.
import { parseJsonText, writeJsonText, type JsonNode } from './checksum';
import { INCLUDED } from './table-lists';
import { JSON_PATHS } from './user-columns';
import { MoveError } from './errors';

export type UserMap = Map<string, string>;

/** Source -> target pairs (an identity pair for a person created with the source id). Refuses two sources on one target, and one source on two. */
export function buildUserMap(pairs: [string, string][]): UserMap {
  const map: UserMap = new Map();
  const byTarget = new Map<string, string>();
  for (const [rawSource, rawTarget] of pairs) {
    const source = rawSource.toLowerCase();
    const target = rawTarget.toLowerCase();
    const was = map.get(source);
    if (was !== undefined && was !== target) throw new MoveError('user_map_one_to_many', 'one source user is mapped to two targets');
    const other = byTarget.get(target);
    if (other !== undefined && other !== source) throw new MoveError('user_map_many_to_one', 'two source users map to one target user');
    map.set(source, target);
    byTarget.set(target, source);
  }
  return map;
}

/** The user columns and json paths of one table (or of one data table: its member columns and created_by / updated_by). */
export interface MapSpec {
  userColumns: string[];
  jsonPaths: { column: string; path: string[] }[];
}

/** The spec of an included table of the platform schemas. */
export function specOf(table: string): MapSpec {
  const t = INCLUDED[table];
  if (!t) throw new MoveError('table_not_included', `table ${table} is not an included table`);
  return { userColumns: t.user ?? [], jsonPaths: JSON_PATHS.filter((p) => p.table === table).map((p) => ({ column: p.column, path: p.path })) };
}

export interface MappedRow {
  text: string;
  /** ids rewritten to a different id */
  mapped: number;
  /** ids found at a user place that are not in the map (kept as they are) */
  kept: number;
}

const UUID = /^"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"$/i;

/** Calls `visit` on every raw node at a user place of a parsed row: a user column (each item of an array column) or the end of a json path. */
function forEachUserNode(root: JsonNode & { k: 'obj' }, spec: MapSpec, visit: (n: JsonNode & { k: 'raw' }) => void): void {
  const swap = (n: JsonNode): void => {
    if (n.k === 'arr') return n.items.forEach(swap);
    if (n.k === 'raw' && UUID.test(n.text)) visit(n);
  };
  const walk = (n: JsonNode, path: string[]): void => {
    const [head, ...rest] = path;
    if (head === undefined) return swap(n);
    if (n.k !== 'obj') return;
    for (const e of n.entries) if (head === '*' || e.key === head) walk(e.value, rest);
  };
  for (const e of root.entries) {
    if (spec.userColumns.includes(e.key)) swap(e.value);
    for (const p of spec.jsonPaths) if (p.column === e.key) walk(e.value, p.path);
  }
}

/** The user ids (lower case) a row refers to, at its user places. */
export function userIdsOf(text: string, spec: MapSpec): string[] {
  const root = parseJsonText(text);
  if (root.k !== 'obj') throw new MoveError('row_not_object', 'row is not a json object');
  const ids: string[] = [];
  forEachUserNode(root, spec, (n) => ids.push(n.text.slice(1, -1).toLowerCase()));
  return ids;
}

/** Rewrites the uuid texts at the user places of one row (given as the text of to_jsonb) through the map. */
export function mapRowText(text: string, spec: MapSpec, map: UserMap): MappedRow {
  const root = parseJsonText(text);
  if (root.k !== 'obj') throw new MoveError('row_not_object', 'row is not a json object');
  const res = { mapped: 0, kept: 0 };
  forEachUserNode(root, spec, (n) => {
    const id = n.text.slice(1, -1).toLowerCase();
    const target = map.get(id);
    if (target === undefined) res.kept++;
    else if (target !== id) {
      n.text = `"${target}"`;
      res.mapped++;
    }
  });
  return { text: writeJsonText(root), mapped: res.mapped, kept: res.kept };
}
