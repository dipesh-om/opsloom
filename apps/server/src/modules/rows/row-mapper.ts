import { COLUMN_TYPES, maskValue, renderSensitiveMask, type CellValue, type ColumnDTO, type EffectiveAccess, type FileRef, type LinkRef, type MaskSpec, type RowDTO, type RuleIssue, RuleIssueSchema, type TableMeta } from '@wb/types';
import { canRenderMask, isVisible } from '../../common/access/column-levels';

/**
 * The one row mapper (02 §3): a raw record of a generated table → `RowDTO`. Used by `RowWriter` (its return value),
 * `RowsService.get` and B's list (which passes `linkTitles` from `hydrateLinkTitles`). Pure: no I/O.
 */

/**
 * `<prefix>-<row_no>` with row_no left-padded to 4 digits and never truncated (Review Focus 3: Postgres
 * `lpad('12345', 4, '0')` gives `1234`, so display ids are computed here, not in SQL).
 */
export function displayId(prefix: string, rowNo: number): string {
  return `${prefix}-${String(rowNo).padStart(4, '0')}`;
}

/**
 * `rec` is a row of the generated table: user columns under their physical names (`c_<hex>`) plus the system
 * columns `id, row_no, created_at, created_by, updated_at, updated_by, version, archived_at`.
 *
 * `values` holds, keyed by column key, every column of `meta.columnsByKey` that is not a system column, not deleted and
 * whose level in `access.columns` is `read` or `edit`. A column without an entry in `access.columns` is left out
 * (fail closed: access resolved before the column existed must not reveal it). `ColumnDTO.hidden` is a grid
 * display flag, not an access level, and does not strip the value.
 *
 * Link titles: `title` is `linkTitles.get(linkTitleKey(linkTableId, id))` — the caller hydrates (B's list via `hydrateLinkTitles`, A's writer /
 * `RowsService.get` via the same hydrator), including the fallback "target's title column, else its display id".
 * Without a map, or when the map lacks the id, `title` is `null`.
 *
 * `masks` (CE-A3, only from a path that opted in through `masksForRows`, already lowered by the row's state locks) renders a
 * column the reader cannot read as its `maskValue` string and lists its key in `RowDTO.masked`. Without it a masked column
 * is simply absent. A mask is rendered only for a maskable type and a column that is not visible, so a reader who also
 * reads the column (highest level wins) gets the value and no mask.
 *
 * `locked` (from `lockedForRows`, list and detail reads only) lists the columns the row's state locks for this reader.
 */
export function toRowDTO(
  meta: TableMeta,
  rec: Record<string, unknown>,
  access: EffectiveAccess,
  linkTitles?: Map<string, string | null>,
  masks?: Record<string, MaskSpec>,
  locked?: readonly string[],
): RowDTO {
  const values: Record<string, CellValue> = {};
  const masked: string[] = [];
  for (const col of meta.columnsByKey.values()) {
    if (col.isSystem || col.deletedAt !== null) continue;
    if (!isVisible(access.columns, col.key)) {
      if (masks && Object.hasOwn(masks, col.key) && canRenderMask(col)) {
        const text = col.type === 'sensitive' ? null : maskedText(toCell(col, rec[col.physicalName]));
        const shown = col.type === 'sensitive' ? renderSensitiveMask(masks[col.key]!, rec[col.physicalName]) : text === null ? null : maskValue(masks[col.key]!, text);
        values[col.key] = shown;
        if (shown !== null) masked.push(col.key);
      }
      continue;
    }
    // SP-CB-01: a sensitive cell holds a vault token; a reader who sees the column gets the mask string, never the token or the value
    if (col.type === 'sensitive') {
      const shown = renderSensitiveMask(col.mask ?? { kind: 'last', n: 4 }, rec[col.physicalName]);
      values[col.key] = shown;
      if (shown !== null) masked.push(col.key);
      continue;
    }
    values[col.key] = toCell(col, rec[col.physicalName], linkTitles);
  }
  const rowNo = toNumber(rec.row_no, 'row_no');
  return {
    id: String(rec.id),
    rowNo,
    displayId: displayId(meta.table.recordPrefix, rowNo),
    version: toNumber(rec.version, 'version'),
    createdAt: toIso(rec.created_at, 'created_at'),
    createdBy: rec.created_by == null ? null : String(rec.created_by),
    updatedAt: toIso(rec.updated_at, 'updated_at'),
    updatedBy: rec.updated_by == null ? null : String(rec.updated_by),
    archivedAt: rec.archived_at == null ? null : toIso(rec.archived_at, 'archived_at'),
    values,
    ...(masked.length > 0 ? { masked } : {}),
    ...(locked && locked.length > 0 ? { locked: [...locked] } : {}),
    ruleIssues: [...readRuleIssues(rec).filter((i) => issueVisible(meta, access, i)), ...computingIssues(meta, rec, access)],
  };
}

/** The canonical string of a maskable cell (text-likes as stored, numbers as their canonical string); anything else fully masks. */
function maskedText(cell: CellValue): string | null {
  if (cell === null) return null;
  return typeof cell === 'string' ? cell : typeof cell === 'number' ? String(cell) : 'x';
}

/**
 * (Track R Task 49, Open point 22) A calculated column whose first fill has not finished: an empty cell of it is not an answer
 * yet. The cell reads `null` with a `computing` issue; a filled cell is shown as stored. Only for a column the reader sees.
 */
function computingIssues(meta: TableMeta, rec: Record<string, unknown>, access: EffectiveAccess): RuleIssue[] {
  const out: RuleIssue[] = [];
  for (const col of meta.columnsByKey.values()) {
    if (col.calc === null || col.calcStatus !== 'computing' || col.deletedAt !== null || col.isSystem) continue;
    if (!isVisible(access.columns, col.key) || rec[col.physicalName] != null) continue;
    out.push({ kind: 'calc', key: col.key, code: 'computing', message: 'This calculated column is still being filled in', at: new Date().toISOString() });
  }
  return out;
}

/**
 * Does the reader see every column an issue stands for? A calc issue: its column, the columns its mapping reads and its date
 * column. A check issue: the columns the check lists; a check that is no longer defined cannot be verified, so it is left out.
 * (The messages of calc issues are generic, so a column read only through a same-name auto-map leaks nothing.)
 */
function issueVisible(meta: TableMeta, access: EffectiveAccess, issue: RuleIssue): boolean {
  const seen = (key: string): boolean => isVisible(access.columns, key);
  if (issue.kind === 'check') {
    const check = meta.table.checks.find((c) => c.key === issue.key);
    // the columns it names, and (stored with the issue) every column it read: a failure says something about each of them
    return check !== undefined && check.columns.every(seen) && (issue.columns ?? []).every(seen);
  }
  if (!seen(issue.key)) return false;
  const calc = meta.columnsByKey.get(issue.key)?.calc;
  if (!calc) return true;
  const mapped = Object.values(calc.inputs ?? {}).flatMap((src) => ('column' in src ? [src.column] : []));
  return [...mapped, ...(calc.asOf ? [calc.asOf.column] : [])].every(seen);
}

/**
 * The issues stored in a raw record's `_rule_issues` (Track R Task 47): `[]` for a table without the column, a null or
 * anything that does not parse (an element that is not a `RuleIssue` is dropped, never an error: a read must not fail on it).
 */
export function readRuleIssues(rec: Record<string, unknown>): RuleIssue[] {
  const raw = rec._rule_issues;
  const list: unknown = typeof raw === 'string' ? safeJson(raw) : raw;
  if (!Array.isArray(list)) return [];
  const out: RuleIssue[] = [];
  for (const x of list) {
    const p = RuleIssueSchema.safeParse(x);
    if (p.success) out.push(p.data);
  }
  return out;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** Does the generated table have `_rule_issues`? It is added with the first calculated column or row check (Task 46). */
export function tableHasRuleIssues(meta: TableMeta): boolean {
  return meta.table.checks.length > 0 || [...meta.columnsByKey.values()].some((c) => c.calc !== null && c.deletedAt === null);
}

/** The key of the link-title maps (`hydrateLinkColumns`, `toCell`): a row id can repeat across tables, so the target table is part of it. */
export const linkTitleKey = (linkTableId: string | null, id: string): string => `${linkTableId ?? ''}:${id}`;

/**
 * A raw record cell → its `CellValue`, chosen by the descriptor's storage family (Rev 7 H10, OCP), so a registered
 * column type is read with no change here: `compare` numeric → number (pg returns numeric as a string), date →
 * `YYYY-MM-DD`, timestamptz → ISO, boolean; `shape` array → string[], json → the parsed array; a `link` facet → a
 * `LinkRef`; anything else (text, uuid, status state key) → string.
 */
export function toCell(col: ColumnDTO, v: unknown, linkTitles?: Map<string, string | null>): CellValue {
  if (v === null || v === undefined) return null;
  if (!COLUMN_TYPES.has(col.type)) return String(v); // a type unregistered since the column was created
  const d = COLUMN_TYPES.get(col.type);
  if (d.facet.label === 'link') {
    const id = String(v);
    const ref: LinkRef = { id, title: linkTitles?.get(linkTitleKey(col.linkTableId, id)) ?? null };
    return ref;
  }
  if (d.storage.shape === 'array') {
    if (!Array.isArray(v)) throw bad(col.key, v);
    return v.map(String);
  }
  if (d.storage.shape === 'json') {
    const parsed: unknown = typeof v === 'string' ? JSON.parse(v) : v;
    // a photo checklist (CE-O3) and a location (CE-O4) are one JSON object; every other json-shaped type is a list
    if ((col.type === 'photo_checklist' || col.type === 'location') && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as CellValue;
    if (col.type === 'photo_checklist' || col.type === 'location' || !Array.isArray(parsed)) throw bad(col.key, v);
    return parsed as FileRef[];
  }
  switch (d.storage.compare) {
    case 'numeric':
      return toNumber(v, col.key);
    case 'date':
      return toDateOnly(v, col.key);
    case 'timestamptz':
      return toIso(v, col.key);
    case 'boolean':
      return v === true || v === 't' || v === 'true';
    default:
      // text_ci (text-likes, single_select, status state key), uuid (member)
      return String(v);
  }
}

function toNumber(v: unknown, key: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' || typeof v === 'bigint' ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) throw bad(key, v);
  return n;
}

const DATE_RE = /^(\d{4}-\d{2}-\d{2})/;
const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * `date` → `YYYY-MM-DD` (Review Focus 4). The DB layer registers a type parser for OID 1082 that returns the raw
 * text, so the normal input is a string and is passed through. A `Date` is accepted defensively: `pg`'s default
 * parser for `date` builds it at LOCAL midnight (`new Date(y, m, d)`), so it is formatted with local components —
 * formatting with UTC components would shift the day under any timezone east of UTC (e.g. TZ=Asia/Kolkata gives
 * `2026-09-26T18:30Z` for `2026-09-27`). A Date made from a UTC instant is not an expected input.
 */
function toDateOnly(v: unknown, key: string): string {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw bad(key, v);
    return `${String(v.getFullYear()).padStart(4, '0')}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  }
  const m = typeof v === 'string' ? DATE_RE.exec(v) : null;
  if (!m) throw bad(key, v);
  return m[1]!;
}

/**
 * timestamptz → ISO 8601 with milliseconds and `Z`. Accepts a `Date` (an instant; TZ-independent) or text, including
 * Postgres output format (`2026-09-27 06:00:00.123456+05:30`, `…+00`), which is normalized before parsing.
 */
function toIso(v: unknown, key: string): string {
  const d = v instanceof Date ? v : typeof v === 'string' ? new Date(normalizePgTimestamp(v)) : null;
  if (!d || Number.isNaN(d.getTime())) throw bad(key, v);
  return d.toISOString();
}

function normalizePgTimestamp(s: string): string {
  return s
    .trim()
    .replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/([+-]\d{2})$/, '$1:00');
}

function bad(key: string, v: unknown): Error {
  return new Error(`row mapper: unexpected value for ${key}: ${typeof v === 'bigint' ? String(v) : JSON.stringify(v)}`);
}
