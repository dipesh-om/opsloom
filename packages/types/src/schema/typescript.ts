import { typeLabel } from './assignable.ts';
import type { TypeSchema, WbType } from './model.ts';

// toTypeScript (02-interfaces.md §5, spec §2.9): the TypeScript declaration a typed contract's Types panel shows.
// Output must always be valid TypeScript whatever the schema carries (Review Focus 1–2): keys and literals that
// are not plain identifiers are JSON-quoted, and comment text can never close its JSDoc block early.

const TYPE_NAME_RE = /^[A-Z][A-Za-z0-9_]*$/;
const BARE_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const INDENT = '  ';
/** Globals the output refers to: a declaration named after one would shadow it (`export type Array = Array<number>`). */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['Array', 'Record']);

/** Kinds whose TypeScript type drops information, so a property of this kind documents its wb type in JSDoc. */
const INFO_LOSING: ReadonlySet<WbType> = new Set<WbType>([
  'long_text', 'email', 'url', 'phone', 'date', 'datetime', 'member', 'link', 'status', 'currency', 'file',
]);

const STRING_KINDS: ReadonlySet<WbType> = new Set<WbType>([
  'text', 'long_text', 'email', 'url', 'phone', 'date', 'datetime', 'member', 'link',
]);

const FILE_TYPE = 'Array<{ path: string; name: string; size: number; mime: string }>';

/** Render `schema` as `export interface <name>` (a non-nullable root object with properties) or `export type <name>`. */
export function toTypeScript(schema: TypeSchema, name: string): string {
  if (!TYPE_NAME_RE.test(name) || RESERVED_NAMES.has(name)) throw new Error('invalid_type_name');
  if (schema['x-wb-type'] === 'object' && schema.properties && !isNullable(schema)) {
    return `export interface ${name} ${objectBlock(schema, 0)}\n`;
  }
  return `export type ${name} = ${render(schema, 0)};\n`;
}

function isNullable(schema: TypeSchema): boolean {
  return Array.isArray(schema.type) && schema.type.includes('null');
}

/** The TS type of `schema`; `depth` is the indentation level of the line the type starts on. */
function render(schema: TypeSchema, depth: number): string {
  const base = renderBase(schema, depth);
  return isNullable(schema) ? `${base} | null` : base;
}

function renderBase(schema: TypeSchema, depth: number): string {
  const kind = schema['x-wb-type'];
  // A link's read shape (LinkRef {id, title}, human decision 2026-09-28) renders as the object; the write/id shape
  // (no properties) stays `string`, like the other STRING_KINDS.
  if (kind === 'link' && schema.properties) return objectBlock(schema, depth);
  if (STRING_KINDS.has(kind)) return 'string';
  switch (kind) {
    case 'number':
    case 'currency':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'select':
    case 'status':
      return literalUnion(schema.enum, schema['x-wb-options']);
    case 'multi_select': {
      const items = schema.items;
      return `Array<${literalUnion(items?.enum, items?.['x-wb-options'] ?? schema['x-wb-options'])}>`;
    }
    case 'file':
      return FILE_TYPE;
    case 'list':
      return schema.items ? `Array<${render(schema.items, depth)}>` : 'Array<unknown>';
    case 'object':
      return schema.properties ? objectBlock(schema, depth) : 'Record<string, unknown>';
    default:
      return 'unknown';
  }
}

/**
 * Union of JSON-quoted literals: the non-null primitive members of `enumValues` when there are any (with declared
 * options too, only the members that are also options, as validate checks both), else the declared options (an
 * empty option list admits nothing: `never`), else `string`.
 */
function literalUnion(enumValues: unknown[] | undefined, options: string[] | undefined): string {
  const members = (enumValues ?? []).filter(
    (v) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)),
  );
  const literals = members.length === 0 ? options : options === undefined ? members : members.filter((v) => options.includes(v as string));
  if (literals === undefined) return 'string';
  if (literals.length === 0) return 'never';
  return literals.map(quote).join(' | ');
}

/** `{ … }` block of an object's properties in schema order; members at `depth + 1`, closing brace at `depth`. */
function objectBlock(schema: TypeSchema, depth: number): string {
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const pad = INDENT.repeat(depth + 1);
  const lines: string[] = [];
  for (const [key, prop] of Object.entries(properties)) {
    const doc = jsDoc(prop);
    if (doc !== undefined) lines.push(`${pad}${doc}`);
    const optional = required.has(key) ? '' : '?';
    lines.push(`${pad}${formatKey(key)}${optional}: ${render(prop, depth + 1)};`);
  }
  return lines.length === 0 ? `{\n${INDENT.repeat(depth)}}` : `{\n${lines.join('\n')}\n${INDENT.repeat(depth)}}`;
}

function formatKey(key: string): string {
  return BARE_KEY_RE.test(key) ? key : quote(key);
}

/**
 * JSON-quoted literal. JSON.stringify leaves U+2028/U+2029 raw; they are legal in TS string literals (ES2019) but
 * are line terminators to many editors and line-based tools, so they are escaped to keep one member per line.
 */
function quote(value: unknown): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Single-line JSDoc: `<description ?? title> @wbType <label>`, each part omitted when absent; undefined when both are. */
function jsDoc(schema: TypeSchema): string | undefined {
  const text = oneLine(schema.description) || oneLine(schema.title);
  const label = INFO_LOSING.has(schema['x-wb-type']) ? `@wbType ${oneLine(typeLabel(schema))}` : '';
  const body = [text, label].filter((part) => part !== '').join(' ');
  if (body === '') return undefined;
  return `/** ${body.replaceAll('*/', '*\\/')} */`;
}

/** Newlines (any line terminator) become spaces; surrounding whitespace trimmed. */
function oneLine(text: string | undefined): string {
  return (text ?? '').replace(/\r\n|[\r\n\u2028\u2029]/g, ' ').trim();
}
