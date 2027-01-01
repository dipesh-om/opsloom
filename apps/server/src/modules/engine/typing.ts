import { isAssignable, type JsonType, type TypeIssue, type TypeSchema } from '@wb/types';
import { PlatformError } from '../../common/errors';

// Static typing of value mappings (R26): the TypeSchema a mapping renders to, given the schema of its root, so
// publish can check it against the target's schema at design time.

const EXACT_TOKEN = /^\{\{\s*([A-Za-z0-9_.$]+)\s*\}\}$/; // renderInputs' exact-token rule (keeps the value's type)
const ARRAY_INDEX = /^ *[+-]?[0-9]+$/; // resolvePath's index rule (jsonb `#>`)

const TEXT: TypeSchema = { type: 'string', 'x-wb-type': 'text' };

const types = (s: TypeSchema): JsonType[] => (Array.isArray(s.type) ? s.type : [s.type]);

function nullable(s: TypeSchema): TypeSchema {
  const t = types(s);
  return t.includes('null') ? s : { ...s, type: [...t, 'null'] };
}

class UnknownPath extends Error {}

/**
 * The sub-schema at a `resolvePath` path (dot segments; array indexes into `items`). A segment the schema does not
 * declare throws. A value that may be missing at run time (a nullable parent, an array index) makes the result
 * nullable, since the render gives null there.
 */
function schemaAt(source: TypeSchema, path: string): TypeSchema {
  const trimmed = path.trim();
  if (trimmed === '' || trimmed === '$') return source;
  let cur = source;
  let mayMiss = false;
  for (const seg of trimmed.replace(/^\$\./, '').split('.')) {
    const t = types(cur);
    if (t.includes('null')) mayMiss = true;
    if (t.includes('array') && cur.items && ARRAY_INDEX.test(seg)) {
      cur = cur.items;
      mayMiss = true;
    } else if (t.includes('object') && cur.properties && Object.prototype.hasOwnProperty.call(cur.properties, seg)) {
      cur = cur.properties[seg];
    } else {
      throw new UnknownPath();
    }
  }
  return mayMiss ? nullable(cur) : cur;
}

function literalSchema(v: unknown): TypeSchema {
  if (v === null || v === undefined) return { type: 'null', 'x-wb-type': 'text' };
  if (typeof v === 'string') return TEXT;
  if (typeof v === 'number') return { type: 'number', 'x-wb-type': 'number' };
  if (typeof v === 'boolean') return { type: 'boolean', 'x-wb-type': 'boolean' };
  return { type: 'object', 'x-wb-type': 'object' };
}

function infer(tpl: unknown, source: TypeSchema, at: string, issues: TypeIssue[]): TypeSchema {
  if (typeof tpl === 'string') {
    const path = tpl.startsWith('$.') ? tpl : EXACT_TOKEN.exec(tpl)?.[1];
    if (path !== undefined) {
      try {
        return schemaAt(source, path);
      } catch (e) {
        if (!(e instanceof UnknownPath)) throw e;
        issues.push({ path: at, expected: 'a path of the source', message: `Unknown source path ${tpl}` });
        return { type: 'null', 'x-wb-type': 'text' };
      }
    }
    return TEXT; // literal text, or text with {{…}} tokens (always a string once rendered)
  }
  if (Array.isArray(tpl)) {
    const items = tpl.map((t, i) => infer(t, source, `${at}.${i}`, issues));
    const first = items[0];
    const same = first !== undefined && items.every((s) => JSON.stringify(s) === JSON.stringify(first));
    return same ? { type: 'array', 'x-wb-type': 'list', items: first } : { type: 'array', 'x-wb-type': 'list' };
  }
  if (tpl !== null && typeof tpl === 'object') return objectSchema(tpl as Record<string, unknown>, source, at, issues);
  return literalSchema(tpl);
}

function objectSchema(tpl: Record<string, unknown>, source: TypeSchema, at: string, issues: TypeIssue[]): TypeSchema {
  const properties: Record<string, TypeSchema> = {};
  for (const [k, v] of Object.entries(tpl)) {
    Object.defineProperty(properties, k, {
      value: infer(v, source, at === '' ? k : `${at}.${k}`, issues),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  // Every key of a mapping is always rendered (a miss renders null, which the sub-schema's nullability carries).
  return { type: 'object', 'x-wb-type': 'object', properties, required: Object.keys(properties) };
}

/**
 * The schema `renderMapping(mapping, root)` produces when `root` matches `source`: `$.path` (or an exact `{{path}}`)
 * → the sub-schema at that path, other text → `text`, literals → the literal's schema, objects/arrays recurse; an
 * empty mapping `{}` → `source` (the emitter "pass the context" rule). A path the source does not declare throws
 * `PlatformError('type_mismatch', …, {boundary, issues})`; `boundary` (default 'mapping') prefixes the issue paths.
 */
export function inferMappingSchema(mapping: Record<string, unknown>, source: TypeSchema, boundary?: string): TypeSchema {
  if (Object.keys(mapping).length === 0) return source;
  const issues: TypeIssue[] = [];
  const schema = objectSchema(mapping, source, boundary ?? '', issues);
  if (issues.length > 0) {
    throw new PlatformError('type_mismatch', issues[0].message, { boundary: boundary ?? 'mapping', issues });
  }
  return schema;
}

/**
 * `isAssignable(inferMappingSchema(mapping, source, boundary), target).issues` with `boundary` prefixed to the issue
 * paths (`emitter:e1.name`; an issue at the root is the boundary itself). An unknown source path throws
 * `type_mismatch` like `inferMappingSchema`; `[]` means every mapped value fits `target`.
 */
export function checkMapping(boundary: string, mapping: Record<string, unknown>, source: TypeSchema, target: TypeSchema): TypeIssue[] {
  const inferred = inferMappingSchema(mapping, source, boundary);
  return isAssignable(inferred, target).issues.map((i) => ({
    ...i,
    path: i.path === '' ? boundary : i.path.startsWith('[') ? `${boundary}${i.path}` : `${boundary}.${i.path}`,
  }));
}
