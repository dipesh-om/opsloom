import { columnTypeSchema, isAssignable, isWriteTarget, type ColumnDTO, type InflowSyncInput, type TypeIssue, type TypeSchema } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { parsePath } from '../runtime/json-path';

const CANONICAL_INDEX = /^(0|[1-9][0-9]*)$/;

const isNullable = (s: TypeSchema): boolean => Array.isArray(s.type) && s.type.includes('null');
const withNull = (s: TypeSchema): TypeSchema => (isNullable(s) ? s : { ...s, type: [...(Array.isArray(s.type) ? s.type : [s.type]), 'null'] });

/**
 * The schema of the value at the parsed path in the record schema, or undefined when it cannot be known (then nothing
 * is checked). A value that may be absent (a property not in the parent's `required`, or an array index) is returned
 * nullable, so a required target reports "May be missing".
 */
function sourceSchemaAt(root: TypeSchema, segments: readonly string[]): TypeSchema | undefined {
  let cur: TypeSchema = root;
  let optional = false;
  for (const seg of segments) {
    if (cur.properties && Object.hasOwn(cur.properties, seg)) {
      if (!cur.required?.includes(seg)) optional = true;
      cur = cur.properties[seg]!;
    } else if (cur.items && CANONICAL_INDEX.test(seg)) {
      optional = true;
      cur = cur.items;
    } else return undefined;
  }
  return optional ? withNull(cur) : cur;
}

/**
 * Design-time check of a sync's mapping (track E Task 4): each mapping's value schema must be assignable to its
 * column's `columnTypeSchema`. The value schema is the transform's output schema (`fnOutputs`, keyed by the pinned
 * `versionId`) when there is a transform, else the source schema at `source` in `recordSchema`. Unknown sources
 * (`recordSchema` null, path not described, transform output not supplied) are not checked. Status and system
 * columns are never mapping targets. Issue paths are `mapping[i]`.
 */
export function checkSyncTypes(
  sync: Pick<InflowSyncInput, 'mapping'>,
  columns: ColumnDTO[],
  recordSchema: TypeSchema | null,
  fnOutputs: Map<string, TypeSchema>,
): TypeIssue[] {
  const byId = new Map(columns.filter((c) => c.deletedAt === null).map((c) => [c.id, c]));
  const issues: TypeIssue[] = [];
  sync.mapping.forEach((mapping, i) => {
    const path = `mapping[${i}]`;
    const column = byId.get(mapping.columnId);
    if (!column) {
      issues.push({ path, expected: 'column', message: 'Unknown column' });
      return;
    }
    // The same test as fromColumns({forWrite}): system and engine (status) columns are never written by a sync.
    if (!isWriteTarget(column)) {
      const why = column.type === 'status' ? 'written only by the workflow' : column.type === 'code_sequence' ? 'its code is assigned by the database' : 'system column';
      issues.push({ path, expected: column.type, message: `Column "${column.key}" cannot be a mapping target (${why})` });
      return;
    }
    let segments: readonly string[];
    try {
      segments = parsePath(mapping.source);
    } catch (e) {
      issues.push({ path, expected: 'path', message: e instanceof PlatformError ? e.message : `Invalid source path ${JSON.stringify(mapping.source)}` });
      return;
    }
    // a rule or expression transform is checked by the sync save (it reads the rule); only a Function's output schema is known here
    let from = mapping.transform
      ? 'functionId' in mapping.transform && mapping.transform.versionId !== null
        ? fnOutputs.get(mapping.transform.versionId)
        : undefined
      : recordSchema ? sourceSchemaAt(recordSchema, segments) : undefined;
    if (!from) return;
    // a link column matched by a reference takes any text or number: the reference is looked up, it is not a row id
    if (column.type === 'link' && mapping.matchBy && [from.type].flat().some((t) => t === 'string' || t === 'number')) return;
    const to = columnTypeSchema(column);
    // M's isAssignable(number, text) is false, but mapRecord stringifies a finite number for a text/long_text column at
    // runtime (coerceSource: external numeric ids), so a number source is checked as text; nullability is preserved.
    if ((column.type === 'text' || column.type === 'long_text') && from['x-wb-type'] === 'number') {
      from = { type: isNullable(from) ? ['string', 'null'] : 'string', 'x-wb-type': to['x-wb-type'] };
    }
    const res = isAssignable(from, to);
    if (!res.ok) {
      for (const it of res.issues) issues.push({ ...it, path: it.path === '' ? path : it.path.startsWith('[') ? path + it.path : `${path}.${it.path}` });
    }
  });
  return issues;
}

/** `checkSyncTypes`, throwing `type_mismatch` (details `{boundary: 'inflow.mapping', issues}`) when there are issues. */
export function assertSyncTypes(sync: Pick<InflowSyncInput, 'mapping'>, columns: ColumnDTO[], recordSchema: TypeSchema | null, fnOutputs: Map<string, TypeSchema>): void {
  const issues = checkSyncTypes(sync, columns, recordSchema, fnOutputs);
  if (issues.length === 0) return;
  throw new PlatformError('type_mismatch', `Sync mapping does not match the column types: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`, { boundary: 'inflow.mapping', issues });
}
