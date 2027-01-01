import type { JsonType, TypeIssue, TypeSchema, ValidationResult } from './model.ts';

// Typed contracts (D13): a small recursive checker over the TypeSchema subset. No JSON Schema library, so the browser,
// the server and Functions share exactly this code. It never coerces (validateCell does that for column writes); an ok
// result returns the input value unchanged.

// Format checks, shared with validate-cell.ts (not re-exported from the package index).
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
/** Spec §2.13.3: the accepted phone input; stored as digits with a leading `+` if given. */
export const PHONE_RE = /^\+?[0-9 ()-]{7,20}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/;

function isCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
  return d <= days;
}

function isIsoDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  return !!m && isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** ISO 8601 date and time (zone optional); the calendar date, hours, minutes and seconds must be real. */
export function isIsoDateTime(s: string): boolean {
  const m = DATETIME_RE.exec(s);
  if (!m || !isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59) return false;
  const zone = m[7];
  if (zone && zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return false;
  return true;
}

export function isHttpUrl(s: string): boolean {
  if (!/^https?:\/\//i.test(s)) return false;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
  } catch {
    return false;
  }
}

/** Decimal places of a finite number's shortest representation (handles exponent notation). */
function decimals(n: number): number {
  const [mantissa, exp] = String(Math.abs(n)).split('e');
  const frac = mantissa!.split('.')[1]?.length ?? 0;
  return Math.max(0, frac - Number(exp ?? 0));
}

/** For multipleOf 10^-p returns p, else null. */
function decimalPlacesOf(multipleOf: number): number | null {
  if (multipleOf >= 1) return null;
  const p = Math.round(-Math.log10(multipleOf));
  return 10 ** -p === multipleOf ? p : null;
}

function jsonTypeOf(v: unknown): JsonType | null {
  if (v === null) return 'null';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return Number.isFinite(v) ? 'number' : null;
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'object') {
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null ? 'object' : null;
  }
  return null;
}

/**
 * The value check an x-wb-type implies when its schema has no `format` (one type system, D13; decision M-3). Exported
 * for schema/assignable.ts (not from the package index).
 */
export const IMPLIED_FORMAT: Partial<Record<TypeSchema['x-wb-type'], NonNullable<TypeSchema['format']>>> = {
  date: 'date', datetime: 'date-time', email: 'email', url: 'uri', member: 'uuid', link: 'uuid',
};

/** A file value: a FileRef (spec §2.13.3 `[{path, name, size, mime}]`). Shared with column-types/builtins.ts. */
export const FILE_REF_SCHEMA: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: {
    path: { type: 'string', 'x-wb-type': 'text', minLength: 1 },
    name: { type: 'string', 'x-wb-type': 'text' },
    size: { type: 'number', 'x-wb-type': 'number', minimum: 0 },
    mime: { type: 'string', 'x-wb-type': 'text' },
  },
  required: ['path', 'name', 'size', 'mime'],
};

/**
 * The item schema a list kind implies when it declares no `items` (one type system, D13): multi_select items are
 * selects, file items are FileRefs (as toTypeScript declares them). Exported for schema/assignable.ts.
 */
export function impliedItems(schema: TypeSchema): TypeSchema | undefined {
  if (schema.items) return schema.items;
  if (schema['x-wb-type'] === 'multi_select') return { type: 'string', 'x-wb-type': 'select' };
  if (schema['x-wb-type'] === 'file') return FILE_REF_SCHEMA;
  return undefined;
}

function types(schema: TypeSchema): JsonType[] {
  return Array.isArray(schema.type) ? schema.type : [schema.type];
}

function join(path: string, key: string | number): string {
  return path === '' ? String(key) : `${path}.${key}`;
}

function check(schema: TypeSchema, value: unknown, path: string, issues: TypeIssue[]): void {
  const expected = schema['x-wb-type'];
  const issue = (message: string) => issues.push({ path, expected, message });
  const allowed = types(schema);
  const actual = value === undefined ? 'null' : jsonTypeOf(value);

  if (actual === 'null') {
    // Missing (undefined) is 'Required'; an explicit null where null is not allowed is a type error (M's case file).
    if (!allowed.includes('null')) issue(value === undefined ? 'Required' : `Expected ${expected}`);
    return;
  }
  if (actual === null || !allowed.includes(actual)) {
    issue(`Expected ${expected}`);
    return;
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    issue('Pick one of the options');
    return;
  }
  // select<options> / status<options>: the options constrain the value even without `enum` (an empty list accepts
  // nothing), as toTypeScript declares them.
  const options = schema['x-wb-options'];
  if ((expected === 'select' || expected === 'status') && options && actual === 'string' && !options.includes(value as string)) {
    issue('Pick one of the options');
    return;
  }

  if (actual === 'string') {
    const s = value as string;
    const len = [...s].length; // code points, as JSON Schema counts them
    if (schema.minLength !== undefined && len < schema.minLength) return void issue(`Must be at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && len > schema.maxLength) return void issue(`Must be at most ${schema.maxLength} characters`);
    if (schema.pattern !== undefined) {
      let ok = false;
      try {
        ok = new RegExp(schema.pattern).test(s);
      } catch {
        ok = false; // an invalid pattern fails closed
      }
      if (!ok) return void issue('Invalid format');
    }
    switch (schema.format ?? IMPLIED_FORMAT[expected]) {
      case 'date': if (!isIsoDate(s)) issue('Invalid date'); break;
      case 'date-time': if (!isIsoDateTime(s)) issue('Invalid date and time'); break;
      case 'email': if (!EMAIL_RE.test(s)) issue('Invalid email'); break;
      case 'uri': if (!isHttpUrl(s)) issue('Invalid URL'); break;
      case 'uuid': if (!UUID_RE.test(s)) issue('Invalid UUID'); break;
      default:
        if (expected === 'phone' && !PHONE_RE.test(s)) issue('Invalid phone number');
    }
    return;
  }

  if (actual === 'number') {
    const n = value as number;
    if (schema.minimum !== undefined && n < schema.minimum) return void issue(`Must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && n > schema.maximum) return void issue(`Must be at most ${schema.maximum}`);
    const m = schema.multipleOf;
    if (m !== undefined) {
      const places = decimalPlacesOf(m);
      if (m === 1) {
        if (!Number.isInteger(n)) issue('Must be a whole number');
      } else if (places !== null) {
        if (decimals(n) > places) issue(`Must have at most ${places} decimal places`);
      } else {
        const q = n / m;
        if (Math.abs(q - Math.round(q)) > 1e-9) issue(`Must be a multiple of ${m}`);
      }
    }
    return;
  }

  if (actual === 'array') {
    let items = impliedItems(schema);
    if (expected === 'multi_select' && items) {
      // multi_select<options>: each item is a select of the list's options unless `items` says otherwise.
      if (options && items.enum === undefined && items['x-wb-options'] === undefined) items = { ...items, 'x-wb-options': options };
    }
    if (items) (value as unknown[]).forEach((item, i) => check(items, item, join(path, i), issues));
    return;
  }

  if (actual === 'object') {
    const obj = value as Record<string, unknown>;
    const props = schema.properties ?? {};
    // Own keys only: an inherited name (`toString`, `constructor`) is an ordinary key, never Object.prototype's.
    const own = (o: object, key: string) => Object.hasOwn(o, key);
    for (const key of schema.required ?? []) {
      if (!own(obj, key) || obj[key] === undefined) {
        issues.push({ path: join(path, key), expected: (own(props, key) ? props[key]!['x-wb-type'] : undefined) ?? 'unknown', message: 'Required' });
      }
    }
    for (const [key, v] of Object.entries(obj)) {
      const p = own(props, key) ? props[key] : undefined;
      if (p) {
        if (v !== undefined) check(p, v, join(path, key), issues);
      } else if (schema.additionalProperties === false) {
        issues.push({ path: join(path, key), expected: 'never', message: 'Unknown field' });
      }
    }
  }
}

/**
 * Validates `value` against `schema`. Issues carry a dotted path (`lines.0.qty`, '' for the root), the expected
 * x-wb-type and a message. `opts.boundary` names the boundary for the caller's `type_mismatch` details
 * ({boundary, issues}); it does not change the result.
 */
export function validate(schema: TypeSchema, value: unknown, opts?: { boundary?: string }): ValidationResult {
  void opts;
  const issues: TypeIssue[] = [];
  check(schema, value, '', issues);
  return issues.length === 0 ? { ok: true, value } : { ok: false, issues };
}
