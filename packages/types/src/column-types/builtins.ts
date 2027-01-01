import { isCode } from '../code-sequence.ts';
import type { CellValue, FileRef, LinkRef } from '../cells.ts';
import type { ColumnDTO, ColumnType } from '../columns.ts';
import { checklistSummary, PhotoChecklistOptionsSchema, validatePhotoChecklist, type PhotoChecklistValue } from '../photo-checklist.ts';
import { MASK_PLACEHOLDER, parseSensitiveCell, renderSensitiveMask, validateSensitive } from '../sensitive.ts';
import { locationSummary, validateLocation, type LocationValue } from '../location.ts';
import { LIST_OPS, RANGE_OPS, TEXT_OPS, type FilterOp } from '../query/filter-ops.ts';
import type { JsonType, TypeSchema, WbType } from '../schema/model.ts';
import { DATETIME_RE, FILE_REF_SCHEMA, isIsoDateTime, PHONE_RE, validate } from '../schema/validate.ts';
import type { ColumnTypeDescriptor, FormatContext } from './descriptor.ts';

// (Rev 7 H10) The built-in column type descriptors, in ColumnType order. The type mapping (schema) and the cell
// validator (validate) are the Wave 0 columnTypeSchema / validateCell bodies moved here unchanged (cases.json pins
// them); the generic parts (nullability, text and number rules, trim / empty / required handling, the final
// validate(schema) check) live once in the helpers below and each descriptor supplies only its own piece.
// Pure: no Node-only APIs, no I/O (this module ships to the browser and the QuickJS sandbox).

type Descriptor = ColumnTypeDescriptor & { type: ColumnType };
type Storage = ColumnTypeDescriptor['storage'];
type Facet = ColumnTypeDescriptor['facet'];
type CellResult = ReturnType<ColumnTypeDescriptor['validate']>;

// ---------------------------------------------------------------------------------------------------------------
// Type mapping (was schema/from-columns.ts columnTypeSchema).

/** Currency is numeric(18,2): two decimal places unless the column says otherwise. */
const CURRENCY_DEFAULT_PRECISION = 2;

/** The base schema of a column's value: nullable unless required. */
function base(column: ColumnDTO, type: JsonType, wb: WbType, format?: TypeSchema['format']): TypeSchema {
  const s: TypeSchema = { type: column.required ? type : [type, 'null'], 'x-wb-type': wb };
  if (format) s.format = format;
  return s;
}

/** minLength / maxLength / pattern rules (text, long_text, email, url, phone). */
function textSchema(wb: WbType, format?: TypeSchema['format']) {
  return (column: ColumnDTO): TypeSchema => {
    const s = base(column, 'string', wb, format);
    const rules = column.rules ?? {};
    if (rules.minLength !== undefined) s.minLength = rules.minLength;
    if (rules.maxLength !== undefined) s.maxLength = rules.maxLength;
    if (rules.pattern !== undefined) s.pattern = rules.pattern;
    return s;
  };
}

/** min / max / integer / precision rules (number, currency). */
function numberSchema(wb: WbType, defaultPrecision?: number) {
  return (column: ColumnDTO): TypeSchema => {
    const s = base(column, 'number', wb);
    const rules = column.rules ?? {};
    if (rules.min !== undefined) s.minimum = rules.min;
    if (rules.max !== undefined) s.maximum = rules.max;
    const precision = rules.precision ?? column.options?.precision ?? defaultPrecision;
    if (rules.integer || precision === 0) s.multipleOf = 1;
    else if (precision !== undefined) s.multipleOf = 10 ** -precision;
    return s;
  };
}

/** A schema with no column rules. */
function plainSchema(type: JsonType, wb: WbType, format?: TypeSchema['format']) {
  return (column: ColumnDTO): TypeSchema => base(column, type, wb, format);
}

const choicesOf = (column: ColumnDTO): string[] => (column.options?.choices ?? []).map((c) => c.value);

// ---------------------------------------------------------------------------------------------------------------
// Cell validation (was schema/validate-cell.ts validateCell / coerce).

/** ASCII decimal numbers only (no locale digits, separators, hex or Infinity). */
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** A coercion: the stored value, a specific message, or `undefined` for the generic `Expected <x-wb-type>`. */
type Coerce = (value: unknown) => { value: CellValue } | { message: string } | undefined;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toFileRefs(value: unknown): FileRef[] | null {
  if (!Array.isArray(value)) return null;
  const out: FileRef[] = [];
  for (const f of value) {
    if (!isPlainObject(f)) return null;
    const { path, name, size, mime } = f;
    if (typeof path !== 'string' || path === '' || typeof name !== 'string' || typeof mime !== 'string') return null;
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return null;
    out.push({ path, name, size, mime });
  }
  return out;
}

/**
 * The validator of a user-writable column: system columns (isSystem) are read-only; strings are trimmed unless `trim`
 * is false (text, long_text); null, undefined, '' and [] are empty (→ null, or 'Required'); then the type's coercion
 * to the stored shape, then validate(schema(column)) so the rules live in one place (a pattern failure uses the
 * column's patternMessage when it has one).
 */
function writable(schema: (column: ColumnDTO) => TypeSchema, coerce: Coerce, opts: { trim: boolean } = { trim: true }) {
  return (column: ColumnDTO, value: unknown): CellResult => {
    if (column.isSystem) return { ok: false, message: 'Read-only column' };
    let v = value;
    if (opts.trim && typeof v === 'string') v = v.trim();
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) {
      return column.required ? { ok: false, message: 'Required' } : { ok: true, value: null };
    }
    const s = schema(column);
    const c = coerce(v) ?? { message: `Expected ${s['x-wb-type']}` };
    if ('message' in c) return { ok: false, message: c.message };
    const r = validate(s, c.value);
    if (!r.ok) {
      const message = r.issues[0]!.message;
      return { ok: false, message: message === 'Invalid format' && column.rules?.patternMessage ? column.rules.patternMessage : message };
    }
    return { ok: true, value: c.value };
  };
}

function validateSensitiveCell(column: ColumnDTO, value: unknown): CellResult {
  if (column.isSystem) return { ok: false, message: 'Read-only column' };
  if (value === undefined || value === null || value === '') return column.required ? { ok: false, message: 'Required' } : { ok: true, value: null };
  // a stored cell (a token) or a rendered mask is never accepted from a writer (a form posting the record back must not overwrite the value): only a plain value is sealed
  if (typeof value === 'string' && (value.includes(MASK_PLACEHOLDER) || parseSensitiveCell(value) !== null)) return { ok: false, message: 'Invalid value' };
  const r = validateSensitive(column.options?.validator ?? 'none', value);
  return r.ok ? { ok: true, value: r.value } : r;
}

const refuse = (message: string) => (): CellResult => ({ ok: false, message });

const asString: Coerce = (v) => (typeof v === 'string' ? { value: v } : undefined);
const asBoolean: Coerce = (v) => (typeof v === 'boolean' ? { value: v } : undefined);
const asUuid: Coerce = (v) => (typeof v === 'string' ? { value: v.toLowerCase() } : undefined);
const asNumber: Coerce = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? { value: v } : undefined;
  if (typeof v === 'string' && NUMBER_RE.test(v)) {
    const n = Number(v);
    return Number.isFinite(n) ? { value: n } : undefined;
  }
  return undefined;
};
const asCode: Coerce = (v) => (isCode(v) ? { value: v } : { message: 'Expected a code like AAAA0001' });
const asPhone: Coerce = (v) => {
  if (typeof v !== 'string') return undefined;
  if (!PHONE_RE.test(v)) return { message: 'Invalid phone number' };
  return { value: (v.startsWith('+') ? '+' : '') + v.replace(/[^0-9]/g, '') };
};
const asDateTime: Coerce = (v) => {
  if (typeof v !== 'string' || !isIsoDateTime(v)) return { message: 'Invalid date and time' };
  const t = Date.parse(DATETIME_RE.exec(v)![7] ? v : `${v}Z`); // no zone means UTC
  return Number.isNaN(t) ? { message: 'Invalid date and time' } : { value: new Date(t).toISOString() };
};
const asOption: Coerce = (v) => (typeof v === 'string' ? { value: v } : { message: 'Pick one of the options' });
const asOptions: Coerce = (v) => {
  if (!Array.isArray(v)) return undefined;
  if (!v.every((x): x is string => typeof x === 'string')) return { message: 'Pick one of the options' };
  return { value: [...new Set(v)] };
};
const asFiles: Coerce = (v) => {
  const refs = toFileRefs(v);
  return refs ? { value: refs } : undefined;
};

// ---------------------------------------------------------------------------------------------------------------
// Display text and CSV. format and csv.encode are the same text for every built-in: null → '', numbers String(n),
// checkbox 'true'/'false', dates and datetimes as stored (ISO), multi_select 'a; b', file names joined '; ',
// link title ?? id, member ctx.members.get(id) ?? id.
//
// csv.decode runs BEFORE validate on CSV import: it turns the raw cell text into validate's input, so it may be looser
// than validateCell (e.g. checkbox 'yes' is importable, while validateCell itself rejects the string 'true').

function cellText(v: CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : (x as FileRef).name)).join('; ');
  if (isPlainObject(v) && 'shots' in v) return ''; // the photo_checklist descriptor formats its own value
  if (isPlainObject(v) && 'lat' in v) return locationSummary(v as unknown as LocationValue);
  const link = v as LinkRef;
  return link.title ?? link.id;
}

function memberText(_column: ColumnDTO, v: CellValue, ctx?: FormatContext): string {
  return typeof v === 'string' ? (ctx?.members?.get(v) ?? v) : cellText(v);
}

type Decode = ColumnTypeDescriptor['csv']['decode'];
const decodeText: Decode = (_column, text) => text;
const decodeList: Decode = (_column, text) =>
  text
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s !== '');
const decodeBoolean: Decode = (_column, text) => {
  const t = text.trim().toLowerCase();
  if (t === 'true' || t === 'yes' || t === '1') return true;
  if (t === 'false' || t === 'no' || t === '0') return false;
  return text; // not a boolean: validate rejects it (or treats '' as empty)
};
const decodeNone: Decode = () => undefined; // not importable

function textCodec(format: ColumnTypeDescriptor['format'] = (_c, v) => cellText(v), decode: Decode = decodeText) {
  return { format, csv: { encode: format, decode } };
}

// ---------------------------------------------------------------------------------------------------------------
// Storage and facets.

const TEXT_STORAGE: Storage = { pgType: 'text', shape: 'scalar', compare: 'text_ci', indexes: ['btree', 'trgm'], searchable: true, unique: 'ci_trim', sortable: true };
const scalar = (pgType: string, compare: Storage['compare'], extra: Partial<Storage> = {}): Storage => ({
  pgType, shape: 'scalar', compare, indexes: ['btree'], searchable: false, unique: 'exact', sortable: true, ...extra,
});
const facet = (label: Facet['label'], unnest = false): Facet => ({ supported: true, unnest, label });
const NO_FACET: Facet = { supported: false, unnest: false, label: 'raw' };

const HAS_OPS: readonly FilterOp[] = ['has_any', 'has_all', 'has_none', 'is_empty', 'is_not_empty'];
const BOOLEAN_OPS: readonly FilterOp[] = ['is_true', 'is_false'];
const EMPTY_OPS: readonly FilterOp[] = ['is_empty', 'is_not_empty'];

// ---------------------------------------------------------------------------------------------------------------
// The built-ins.

function textType(type: ColumnType, label: string, wb: WbType, coerce: Coerce, format?: TypeSchema['format'], extra: Partial<Storage> = {}): Descriptor {
  const schema = textSchema(wb, format);
  const trim = type !== 'text' && type !== 'long_text';
  return {
    type, label, kind: 'user', storage: { ...TEXT_STORAGE, ...extra }, schema, filterOps: TEXT_OPS,
    validate: writable(schema, coerce, { trim }), ...textCodec(), facet: facet('raw'),
  };
}

function rangeType(type: ColumnType, label: string, schema: (c: ColumnDTO) => TypeSchema, coerce: Coerce, storage: Storage): Descriptor {
  return { type, label, kind: 'user', storage, schema, filterOps: RANGE_OPS, validate: writable(schema, coerce), ...textCodec(), facet: NO_FACET };
}

function systemType(type: ColumnType, label: string, schema: (c: ColumnDTO) => TypeSchema, storage: Storage, ops: readonly FilterOp[], f: Facet, format?: ColumnTypeDescriptor['format']): Descriptor {
  return { type, label, kind: 'system', storage, schema, filterOps: ops, validate: refuse('Read-only column'), ...textCodec(format), facet: f };
}

const selectSchema = (column: ColumnDTO): TypeSchema => {
  const s = base(column, 'string', 'select');
  const choices = choicesOf(column);
  s['x-wb-options'] = choices;
  s.enum = column.required ? [...choices] : [...choices, null];
  return s;
};
const multiSelectSchema = (column: ColumnDTO): TypeSchema => {
  const s = base(column, 'array', 'multi_select');
  const choices = choicesOf(column);
  s['x-wb-options'] = choices;
  s.items = { type: 'string', 'x-wb-type': 'select', 'x-wb-options': choices, enum: [...choices] };
  return s;
};
const memberSchema = plainSchema('string', 'member', 'uuid');
const linkSchema = (column: ColumnDTO): TypeSchema => {
  const s = base(column, 'string', 'link', 'uuid');
  if (column.linkTableId) s['x-wb-table'] = column.linkTableId;
  return s;
};
const fileSchema = (column: ColumnDTO): TypeSchema => {
  const s = base(column, 'array', 'file');
  s.items = FILE_REF_SCHEMA;
  return s;
};
const photoChecklistSchema = (column: ColumnDTO): TypeSchema => {
  const s = base(column, 'object', 'object');
  s.properties = { shots: { type: 'object', 'x-wb-type': 'object' }, groups: { type: 'object', 'x-wb-type': 'object' } };
  return s;
};
const locationSchema = (column: ColumnDTO): TypeSchema => {
  const s = base(column, 'object', 'object');
  s.properties = { lat: { type: 'number', 'x-wb-type': 'number' }, lng: { type: 'number', 'x-wb-type': 'number' }, accuracy: { type: ['number', 'null'], 'x-wb-type': 'number' }, captured_at: { type: 'string', 'x-wb-type': 'datetime', format: 'date-time' } };
  return s;
};
const validateLocationCell = (column: ColumnDTO, value: unknown): CellResult => {
  const r = validateLocation(value, column.required);
  return r.ok ? { ok: true, value: r.value } : { ok: false, message: r.message };
};
const parsedChecklist = (column: ColumnDTO) => {
  const r = PhotoChecklistOptionsSchema.safeParse(column.options?.checklist);
  return r.success ? r.data : undefined;
};
const validatePhotoChecklistCell = (column: ColumnDTO, value: unknown): CellResult => {
  const r = validatePhotoChecklist(parsedChecklist(column), value, column.required);
  return r.ok ? { ok: true, value: r.value } : { ok: false, message: r.message };
};
const statusSchema = (column: ColumnDTO): TypeSchema => {
  const s = base(column, 'string', 'status');
  if (column.statusWorkflowId) s['x-wb-workflow'] = column.statusWorkflowId;
  return s;
};
const checkboxSchema = plainSchema('boolean', 'boolean');
const dateSchema = plainSchema('string', 'date', 'date');
const datetimeSchema = plainSchema('string', 'datetime', 'date-time');

export const BUILTIN_COLUMN_TYPES: readonly Descriptor[] = Object.freeze([
  textType('text', 'Text', 'text', asString),
  textType('long_text', 'Long text', 'long_text', asString, undefined, { indexes: ['trgm'], sortable: false }),
  textType('email', 'Email', 'email', asString, 'email'),
  textType('url', 'URL', 'url', asString, 'uri'),
  textType('phone', 'Phone', 'phone', asPhone),
  rangeType('number', 'Number', numberSchema('number'), asNumber, scalar('numeric', 'numeric')),
  rangeType('currency', 'Currency', numberSchema('currency', CURRENCY_DEFAULT_PRECISION), asNumber, scalar('numeric(18,2)', 'numeric')),
  rangeType('date', 'Date', dateSchema, asString, scalar('date', 'date')),
  rangeType('datetime', 'Date and time', datetimeSchema, asDateTime, scalar('timestamptz', 'timestamptz')),
  {
    type: 'checkbox', label: 'Checkbox', kind: 'user', storage: scalar('boolean', 'boolean', { unique: null }),
    schema: checkboxSchema, filterOps: BOOLEAN_OPS, validate: writable(checkboxSchema, asBoolean),
    ...textCodec(undefined, decodeBoolean), facet: facet('boolean'),
  },
  {
    type: 'single_select', label: 'Single select', kind: 'user', storage: scalar('text', 'text_ci', { searchable: true }),
    schema: selectSchema, filterOps: LIST_OPS, validate: writable(selectSchema, asOption), ...textCodec(), facet: facet('option'),
  },
  {
    type: 'multi_select', label: 'Multi select', kind: 'user',
    storage: { pgType: 'text[]', shape: 'array', compare: 'text_array', indexes: ['gin'], searchable: true, unique: null, sortable: false },
    schema: multiSelectSchema, filterOps: HAS_OPS, validate: writable(multiSelectSchema, asOptions),
    ...textCodec(undefined, decodeList), facet: facet('option', true),
  },
  {
    type: 'member', label: 'Member', kind: 'user', storage: scalar('uuid', 'uuid'),
    schema: memberSchema, filterOps: LIST_OPS, validate: writable(memberSchema, asUuid), ...textCodec(memberText), facet: facet('member'),
  },
  {
    type: 'link', label: 'Link', kind: 'user', storage: scalar('uuid', 'uuid'),
    schema: linkSchema, filterOps: LIST_OPS, validate: writable(linkSchema, asUuid), ...textCodec(), facet: facet('link'),
  },
  {
    type: 'file', label: 'File', kind: 'user',
    storage: { pgType: 'jsonb', shape: 'json', compare: 'none', indexes: [], searchable: false, unique: null, sortable: false },
    schema: fileSchema, filterOps: EMPTY_OPS, validate: writable(fileSchema, asFiles), ...textCodec(undefined, decodeNone), facet: NO_FACET,
  },
  {
    type: 'photo_checklist', label: 'Photo checklist', kind: 'user',
    storage: { pgType: 'jsonb', shape: 'json', compare: 'none', indexes: [], searchable: false, unique: null, sortable: false },
    schema: photoChecklistSchema, filterOps: EMPTY_OPS, validate: validatePhotoChecklistCell,
    ...textCodec((column, v) => checklistSummary(parsedChecklist(column), v as PhotoChecklistValue | null), decodeNone), facet: NO_FACET,
  },
  {
    type: 'location', label: 'Location', kind: 'user',
    storage: { pgType: 'jsonb', shape: 'json', compare: 'none', indexes: [], searchable: false, unique: null, sortable: false },
    schema: locationSchema, filterOps: EMPTY_OPS, validate: validateLocationCell, ...textCodec(undefined, decodeNone), facet: NO_FACET,
  },
  {
    // SP-CB-01: the cell holds a vault token (`<token>[.<tail>]`), never the value. A write carries the plain value, which this
    // validates (the column's validator) and the server seals; nothing can filter, sort, group, search or index it.
    type: 'sensitive', label: 'Sensitive', kind: 'user',
    storage: { pgType: 'text', shape: 'scalar', compare: 'none', indexes: [], searchable: false, unique: null, sortable: false },
    schema: plainSchema('string', 'text'), filterOps: [], validate: validateSensitiveCell, // fail closed: no filter at all, not even is_empty (presence of a sensitive value is not revealed either)
    ...textCodec((column, v) => renderSensitiveMask(column.mask ?? { kind: 'last', n: 4 }, v) ?? '', decodeNone), facet: NO_FACET,
  },
  {
    // MIG1-T6: generated by the database on insert (private.code_seq_next); a supplied value is accepted from an import only (RowWriter).
    type: 'code_sequence', label: 'Code sequence', kind: 'user', storage: { ...TEXT_STORAGE, unique: 'exact' },
    schema: plainSchema('string', 'text'), filterOps: TEXT_OPS, validate: writable(plainSchema('string', 'text'), asCode, { trim: true }),
    ...textCodec(), facet: facet('raw'),
  },
  {
    type: 'status', label: 'Status', kind: 'engine', storage: scalar('text', 'text_ci', { unique: null }),
    schema: statusSchema, filterOps: LIST_OPS, validate: refuse('Written only by the workflow'), ...textCodec(), facet: facet('option'),
  },
  systemType('auto_number', 'Auto number', plainSchema('number', 'number'), scalar('bigint', 'numeric'), RANGE_OPS, NO_FACET),
  systemType('created_at', 'Created at', datetimeSchema, scalar('timestamptz', 'timestamptz'), RANGE_OPS, NO_FACET),
  systemType('updated_at', 'Updated at', datetimeSchema, scalar('timestamptz', 'timestamptz'), RANGE_OPS, NO_FACET),
  systemType('created_by', 'Created by', memberSchema, scalar('uuid', 'uuid'), LIST_OPS, facet('member'), memberText),
  systemType('updated_by', 'Updated by', memberSchema, scalar('uuid', 'uuid'), LIST_OPS, facet('member'), memberText),
]);
